#!/usr/bin/env npx tsx
/**
 * Static Governance Validator for the Three Independent Infrastructure Cloud Run Jobs:
 *  1. curriculum-domain-manager
 *  2. curriculum-infrastructure-deployer
 *  3. curriculum-project-factory
 *
 * Distinguishes two explicit readiness levels:
 *  - Template mode (default): validates pre-build repository templates, allowing
 *    `@sha256:REPLACE_WITH_IMMUTABLE_DIGEST` while explicitly reporting `deploymentReady: false`.
 *  - Deployment-readiness mode (`--require-immutable-digests` or
 *    `VALIDATE_REQUIRE_IMMUTABLE_DIGESTS=true`): requires real immutable `@sha256:[0-9a-f]{64}`
 *    digests pinned to the exact expected Artifact Registry repository and workload image.
 *
 * Non-mutating: reads repository files only; performs zero GCP API or Docker calls.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  IAM_GRANT_SPECIFICATIONS,
  SECRET_MANAGER_IAM_SPECIFICATIONS,
  extractSecretNamesFromResourceScope,
  validateSecretManagerIamConsistency
} from '../../server/csiime/iamSpecificationRegistry';

export const PROJECT_ID = 'curious-subject-477114-e4';
export const REGION = 'europe-west1';
export const AR_REPOSITORY = 'curriculum-registry';
export const DEPLOYER_SA = `curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_DB_SECRET = 'curriculum-postgres-runtime-url';
export const FORBIDDEN_LEGACY_DB_SECRET = 'curriculum-control-plane-database-url';

export interface InfraJobSpec {
  readonly workloadName: string;
  readonly entrypoint: string;
  readonly bundleOutput: string;
  readonly buildScript: string;
  readonly startScript: string;
  readonly dockerfile: string;
  readonly manifest: string;
  readonly cloudBuildFile: string;
  readonly runtimeServiceAccount: string;
  readonly requiredRequestEnv: string;
  readonly requiresControlPlaneDbSecret: boolean;
}

export const INFRA_JOB_SPECS: readonly InfraJobSpec[] = [
  {
    workloadName: 'curriculum-domain-manager',
    entrypoint: 'apps/jobs/domain-manager/index.ts',
    bundleOutput: 'dist/jobs/curriculum-domain-manager.cjs',
    buildScript: 'build:job:domain-manager',
    startScript: 'start:job:domain-manager',
    dockerfile: 'apps/jobs/domain-manager/Dockerfile',
    manifest: 'deploy/cloud-run/job-domain-manager.yaml',
    cloudBuildFile: 'deploy/cloud-build/build-curriculum-domain-manager.cloudbuild.yaml',
    runtimeServiceAccount: `domain-manager@${PROJECT_ID}.iam.gserviceaccount.com`,
    requiredRequestEnv: 'DOMAIN_MANAGER_REQUEST_JSON',
    requiresControlPlaneDbSecret: true
  },
  {
    workloadName: 'curriculum-infrastructure-deployer',
    entrypoint: 'apps/jobs/infrastructure-deployer/index.ts',
    bundleOutput: 'dist/jobs/curriculum-infrastructure-deployer.cjs',
    buildScript: 'build:job:infrastructure-deployer',
    startScript: 'start:job:infrastructure-deployer',
    dockerfile: 'apps/jobs/infrastructure-deployer/Dockerfile',
    manifest: 'deploy/cloud-run/job-infrastructure-deployer.yaml',
    cloudBuildFile: 'deploy/cloud-build/build-curriculum-infrastructure-deployer.cloudbuild.yaml',
    runtimeServiceAccount: `infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    requiredRequestEnv: 'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON',
    requiresControlPlaneDbSecret: true
  },
  {
    workloadName: 'curriculum-project-factory',
    entrypoint: 'apps/jobs/project-factory/index.ts',
    bundleOutput: 'dist/jobs/curriculum-project-factory.cjs',
    buildScript: 'build:job:project-factory',
    startScript: 'start:job:project-factory',
    dockerfile: 'apps/jobs/project-factory/Dockerfile',
    manifest: 'deploy/cloud-run/job-project-factory.yaml',
    cloudBuildFile: 'deploy/cloud-build/build-curriculum-project-factory.cloudbuild.yaml',
    runtimeServiceAccount: `project-factory@${PROJECT_ID}.iam.gserviceaccount.com`,
    requiredRequestEnv: 'PROJECT_FACTORY_REQUEST_JSON',
    requiresControlPlaneDbSecret: true
  }
];

export interface ImageDigestValidationResult {
  readonly imageRef: string | null;
  readonly templateValid: boolean;
  readonly deploymentReady: boolean;
  readonly isPlaceholderDigest: boolean;
  readonly errors: readonly string[];
}

export interface InfraJobValidationSummary {
  readonly mode: 'template' | 'deployment_readiness';
  readonly ok: boolean;
  readonly templateValid: boolean;
  readonly deploymentReady: boolean;
  readonly checkedWorkloads: readonly string[];
  readonly workloadImageStatus: Record<
    string,
    {
      readonly imageRef: string | null;
      readonly templateValid: boolean;
      readonly deploymentReady: boolean;
      readonly isPlaceholderDigest: boolean;
    }
  >;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

function stripYamlComments(content: string): string {
  return content
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

function extractImageRefFromManifest(manifestContent: string): string | null {
  const active = stripYamlComments(manifestContent);
  const match = active.match(/^\s*(?:-\s+)?image:\s*['"]?([^\s'"]+)['"]?\s*$/m);
  return match ? match[1] : null;
}

/**
 * Validates a Cloud Run Job manifest image reference against the exact expected
 * Artifact Registry repository and workload name.
 *
 * - In `template` mode, `@sha256:REPLACE_WITH_IMMUTABLE_DIGEST` is accepted as
 *   a valid pre-build template, with `deploymentReady: false`.
 * - In `deployment_readiness` mode, ONLY an exact `@sha256:[0-9a-f]{64}` digest
 *   pinned to the exact expected repository and workload image passes.
 */
export function validateCloudRunJobManifestImage(
  manifestContent: string,
  workloadName: string,
  options?: { requireImmutableDigests?: boolean; projectId?: string; region?: string; repository?: string }
): ImageDigestValidationResult {
  const errors: string[] = [];
  const projectId = options?.projectId ?? PROJECT_ID;
  const region = options?.region ?? REGION;
  const repository = options?.repository ?? AR_REPOSITORY;
  const requireImmutableDigests = Boolean(options?.requireImmutableDigests);
  const expectedPrefix = `${region}-docker.pkg.dev/${projectId}/${repository}/${workloadName}`;

  const imageRef = extractImageRefFromManifest(manifestContent);
  if (!imageRef) {
    return {
      imageRef: null,
      templateValid: false,
      deploymentReady: false,
      isPlaceholderDigest: false,
      errors: [`${workloadName}: manifest is missing an active 'image:' field.`]
    };
  }

  if (!imageRef.startsWith(`${expectedPrefix}@sha256:`)) {
    errors.push(
      `${workloadName}: image '${imageRef}' must reference '${expectedPrefix}@sha256:...' (mutable tags and wrong repositories are forbidden).`
    );
    return {
      imageRef,
      templateValid: false,
      deploymentReady: false,
      isPlaceholderDigest: false,
      errors
    };
  }

  const digestPart = imageRef.slice(`${expectedPrefix}@sha256:`.length);
  const isPlaceholderDigest = digestPart === 'REPLACE_WITH_IMMUTABLE_DIGEST';
  const isValidRealDigest = /^[0-9a-f]{64}$/.test(digestPart);

  if (isValidRealDigest) {
    return {
      imageRef,
      templateValid: true,
      deploymentReady: true,
      isPlaceholderDigest: false,
      errors: []
    };
  }

  if (isPlaceholderDigest) {
    if (requireImmutableDigests) {
      errors.push(
        `${workloadName}: manifest still contains template placeholder 'REPLACE_WITH_IMMUTABLE_DIGEST'; real 64-char sha256 digest is required for deployment readiness.`
      );
    }
    return {
      imageRef,
      templateValid: true,
      deploymentReady: false,
      isPlaceholderDigest: true,
      errors
    };
  }

  errors.push(
    `${workloadName}: malformed sha256 digest '${digestPart}' in '${imageRef}' (must be 64 lowercase hex chars or template placeholder).`
  );
  return {
    imageRef,
    templateValid: false,
    deploymentReady: false,
    isPlaceholderDigest: false,
    errors
  };
}

/**
 * Validates a Cloud Build YAML file for correct Bash CLI invocation, strict
 * 40-char commit SHA validation, source HEAD / COMMIT_SHA matching, non-root
 * container verification, fail-closed startup verification, digest capture,
 * deployer identity isolation, and zero live deployment/execution commands.
 */
export function validateCloudBuildPipelineYaml(
  content: string,
  spec: Pick<InfraJobSpec, 'workloadName' | 'dockerfile' | 'runtimeServiceAccount'>
): readonly string[] {
  const errors: string[] = [];
  const active = stripYamlComments(content);

  // 1. Deployer identity & isolation
  if (!active.includes(`serviceAccount: projects/${PROJECT_ID}/serviceAccounts/${DEPLOYER_SA}`)) {
    errors.push(`${spec.workloadName}: Cloud Build must execute as dedicated deployer SA '${DEPLOYER_SA}'.`);
  }
  if (active.includes(spec.runtimeServiceAccount)) {
    errors.push(`${spec.workloadName}: Cloud Build must NOT reference runtime SA '${spec.runtimeServiceAccount}'.`);
  }

  // 2. Reject invalid bash CLI argument `-euo pipefail` passed before `-c`
  if (/^\s*-\s*['"]?-euo\s+pipefail['"]?\s*$/m.test(active)) {
    errors.push(
      `${spec.workloadName}: Cloud Build passes invalid bash CLI flag '-euo pipefail' as a separate arg instead of 'set -euo pipefail' inside the '-c' script.`
    );
  }
  if (/args:\s*\n(?:\s*-\s*[^\n]*\n){0,2}\s*-\s*['"]?-euo/m.test(active)) {
    errors.push(`${spec.workloadName}: Cloud Build bash step passes invalid '-euo' argument before '-c'.`);
  }

  // 3. Require valid bash `-c` steps with `set -euo pipefail`
  const bashStepMatches = active.match(/entrypoint:\s*bash/g) ?? [];
  if (bashStepMatches.length < 3) {
    errors.push(`${spec.workloadName}: Cloud Build must include at least 3 bash verification steps (found ${bashStepMatches.length}).`);
  }
  const setPipefailMatches = active.match(/^\s*set\s+-euo\s+pipefail\s*$/gm) ?? [];
  if (setPipefailMatches.length < bashStepMatches.length) {
    errors.push(
      `${spec.workloadName}: every bash step in Cloud Build must begin with 'set -euo pipefail' (bash steps=${bashStepMatches.length}, set -euo pipefail=${setPipefailMatches.length}).`
    );
  }

  // 4. Unconditional authoritative source provenance (Remediation F)
  if (active.includes('{7,40}')) {
    errors.push(`${spec.workloadName}: Cloud Build must NOT allow abbreviated commit SHAs ({7,40}); require full 40-char SHA.`);
  }
  if (!active.includes('^[0-9a-f]{40}$')) {
    errors.push(`${spec.workloadName}: Cloud Build must enforce exact 40-char lowercase hex SHA regex '^[0-9a-f]{40}$'.`);
  }
  if (/if\s+\[\[\s+-n\s+["']?\$\{COMMIT_SHA:-?\}["']?/.test(active)) {
    errors.push(
      `${spec.workloadName}: Cloud Build must NOT guard COMMIT_SHA validation with 'if [[ -n "\${COMMIT_SHA:-}" ... ]]'; authoritative COMMIT_SHA is unconditionally required.`
    );
  }
  if (!active.includes('AUTH_COMMIT_SHA="$COMMIT_SHA"') || !active.includes('AUTH_BUILD_ID="$BUILD_ID"')) {
    errors.push(
      `${spec.workloadName}: Cloud Build must capture authoritative \$COMMIT_SHA and \$BUILD_ID unconditionally.`
    );
  }
  if (!active.includes('git rev-parse HEAD') || !active.includes('git diff --quiet HEAD')) {
    errors.push(`${spec.workloadName}: Cloud Build must verify workspace git HEAD and clean tracked workload inputs when .git exists.`);
  }
  if (!active.includes('AUTH_TRIGGER_NAME') || !active.includes('SOURCE_TREE_SHA') || !active.includes('sha256sum')) {
    errors.push(
      `${spec.workloadName}: Cloud Build must fail closed when .git is absent without trigger/repo source metadata and compute deterministic source-tree SHA-256.`
    );
  }

  // 5. Provenance, Dockerfile, AR repo, digest capture
  if (!active.includes(`--file=${spec.dockerfile}`)) {
    errors.push(`${spec.workloadName}: Cloud Build must build with '--file=${spec.dockerfile}'.`);
  }
  if (!active.includes('--build-arg=BUILD_COMMIT_SHA=$COMMIT_SHA')) {
    errors.push(`${spec.workloadName}: Cloud Build must derive '--build-arg=BUILD_COMMIT_SHA=\$COMMIT_SHA' from authoritative COMMIT_SHA.`);
  }
  if (!active.includes('org.opencontainers.image.revision=$COMMIT_SHA')) {
    errors.push(`${spec.workloadName}: Cloud Build must derive OCI revision label from authoritative '\$COMMIT_SHA'.`);
  }
  if (!active.includes('com.curriculumserver.source.tree.sha256=')) {
    errors.push(`${spec.workloadName}: Cloud Build must bind deterministic source-tree SHA-256 OCI label.`);
  }
  if (!active.includes(`_REPOSITORY: ${AR_REPOSITORY}`) || !active.includes(`_IMAGE_NAME: ${spec.workloadName}`)) {
    errors.push(`${spec.workloadName}: Cloud Build substitutions must target repository '${AR_REPOSITORY}' and image '${spec.workloadName}'.`);
  }
  if (!active.includes('RepoDigests') || !active.includes('@sha256:[0-9a-f]{64}')) {
    errors.push(`${spec.workloadName}: Cloud Build must capture and validate a 64-char immutable sha256 RepoDigest.`);
  }
  if (!active.includes('IMG_USER') || !active.includes('"node"')) {
    errors.push(`${spec.workloadName}: Cloud Build must verify container runs as non-root user 'node'.`);
  }

  // 6. Zero live Cloud Run / IAM / secret mutation inside build pipeline
  if (/\bgcloud\s+run\s+jobs\s+(deploy|replace|update|execute)\b/.test(active)) {
    errors.push(`${spec.workloadName}: build pipeline must NOT execute live Cloud Run Job deploy/execute commands.`);
  }

  return errors;
}

export function validateInfraJobsRepository(options?: {
  repoRoot?: string;
  requireImmutableDigests?: boolean;
}): InfraJobValidationSummary {
  const repoRoot = options?.repoRoot ?? process.cwd();
  const requireImmutableDigests = Boolean(options?.requireImmutableDigests);
  const errors: string[] = [];
  const warnings: string[] = [];
  const workloadImageStatus: Record<
    string,
    {
      imageRef: string | null;
      templateValid: boolean;
      deploymentReady: boolean;
      isPlaceholderDigest: boolean;
    }
  > = {};

  function readFile(relPath: string): string {
    const abs = path.join(repoRoot, relPath);
    if (!fs.existsSync(abs)) {
      errors.push(`Missing required artifact: ${relPath}`);
      return '';
    }
    return fs.readFileSync(abs, 'utf8');
  }

  const pkgRaw = readFile('package.json');
  const pkg = pkgRaw ? (JSON.parse(pkgRaw) as { scripts?: Record<string, string> }) : {};
  const scripts = pkg.scripts ?? {};

  const seenRuntimeSas = new Set<string>();
  let allTemplatesValid = true;
  let allDeploymentReady = true;

  for (const job of INFRA_JOB_SPECS) {
    // 1. Distinct runtime service accounts
    if (seenRuntimeSas.has(job.runtimeServiceAccount)) {
      errors.push(`Duplicate runtime service account detected: ${job.runtimeServiceAccount}`);
    }
    seenRuntimeSas.add(job.runtimeServiceAccount);

    // 2. Entrypoint exists & references required request env
    const entryContent = readFile(job.entrypoint);
    if (entryContent && !entryContent.includes(job.requiredRequestEnv)) {
      errors.push(`${job.entrypoint}: must read ${job.requiredRequestEnv}`);
    }

    // 3. Package.json build & start scripts
    const buildCmd = scripts[job.buildScript];
    if (!buildCmd || !buildCmd.includes(job.entrypoint) || !buildCmd.includes(job.bundleOutput)) {
      errors.push(`package.json: script '${job.buildScript}' must bundle '${job.entrypoint}' to '${job.bundleOutput}'`);
    }
    const startCmd = scripts[job.startScript];
    if (!startCmd || !startCmd.includes(job.bundleOutput)) {
      errors.push(`package.json: script '${job.startScript}' must execute '${job.bundleOutput}'`);
    }

    // 4. Dockerfile checks
    const dockerfileContent = readFile(job.dockerfile);
    if (dockerfileContent) {
      if (!dockerfileContent.includes('node:22-slim')) {
        errors.push(`${job.dockerfile}: must use pinned node:22-slim base image`);
      }
      if (!dockerfileContent.includes('USER node')) {
        errors.push(`${job.dockerfile}: must execute as non-root USER node`);
      }
      if (!dockerfileContent.includes(`npm run ${job.buildScript}`)) {
        errors.push(`${job.dockerfile}: must build via 'npm run ${job.buildScript}'`);
      }
      if (!dockerfileContent.includes(job.bundleOutput)) {
        errors.push(`${job.dockerfile}: must execute '${job.bundleOutput}'`);
      }
      if (/vite\s+build|build:server|build:flow|dist\/server\.cjs/.test(dockerfileContent)) {
        errors.push(`${job.dockerfile}: must NOT bundle Vite frontend or generic server.ts`);
      }
    }

    // 5. Cloud Run Job manifest checks
    const manifestContent = readFile(job.manifest);
    if (manifestContent) {
      const manifestActive = stripYamlComments(manifestContent);
      if (!manifestActive.includes(`name: ${job.workloadName}`)) {
        errors.push(`${job.manifest}: metadata.name must be '${job.workloadName}'`);
      }
      if (!manifestActive.includes(`serviceAccountName: ${job.runtimeServiceAccount}`)) {
        errors.push(`${job.manifest}: serviceAccountName must be '${job.runtimeServiceAccount}'`);
      }
      if (manifestActive.includes(DEPLOYER_SA)) {
        errors.push(`${job.manifest}: must NOT use deployer SA '${DEPLOYER_SA}' as runtime identity`);
      }

      const imgRes = validateCloudRunJobManifestImage(manifestContent, job.workloadName, {
        requireImmutableDigests
      });
      workloadImageStatus[job.workloadName] = {
        imageRef: imgRes.imageRef,
        templateValid: imgRes.templateValid,
        deploymentReady: imgRes.deploymentReady,
        isPlaceholderDigest: imgRes.isPlaceholderDigest
      };
      if (!imgRes.templateValid) allTemplatesValid = false;
      if (!imgRes.deploymentReady) allDeploymentReady = false;
      errors.push(...imgRes.errors);
      if (imgRes.isPlaceholderDigest && !requireImmutableDigests) {
        warnings.push(
          `${job.manifest}: valid pre-build template (REPLACE_WITH_IMMUTABLE_DIGEST); not deployment-ready until real sha256 digest is pinned.`
        );
      }

      // Database secret name consistency
      if (manifestActive.includes(FORBIDDEN_LEGACY_DB_SECRET)) {
        errors.push(
          `${job.manifest}: references non-canonical secret '${FORBIDDEN_LEGACY_DB_SECRET}'; must use '${CANONICAL_DB_SECRET}'.`
        );
      }
      if (job.requiresControlPlaneDbSecret && !manifestActive.includes(`name: ${CANONICAL_DB_SECRET}`)) {
        errors.push(
          `${job.manifest}: must bind DATABASE_URL to canonical central control-plane secret '${CANONICAL_DB_SECRET}'.`
        );
      }

      // Remediation E: Every manifest secretKeyRef.name MUST have a matching resource-scoped IAM specification
      const secretMatches = Array.from(
        manifestActive.matchAll(/secretKeyRef:\s*\n\s*name:\s*['"]?([a-zA-Z0-9_-]+)['"]?/g)
      ).map((m) => m[1]);
      for (const secretName of secretMatches) {
        const secretSpec = SECRET_MANAGER_IAM_SPECIFICATIONS.find((s) => s.secretName === secretName);
        if (!secretSpec) {
          errors.push(
            `${job.manifest}: references secret '${secretName}' with no matching entry in SECRET_MANAGER_IAM_SPECIFICATIONS.`
          );
        } else if (!secretSpec.permittedRuntimeServiceAccounts.includes(job.runtimeServiceAccount)) {
          errors.push(
            `${job.manifest}: runtime SA '${job.runtimeServiceAccount}' references secret '${secretName}' but is not permitted in SECRET_MANAGER_IAM_SPECIFICATIONS.`
          );
        } else if (!secretSpec.resourceScoped) {
          errors.push(`${job.manifest}: secret '${secretName}' specification must require resourceScoped=true.`);
        }
        const matchingGrant = IAM_GRANT_SPECIFICATIONS.find(
          (g) =>
            g.principal === `serviceAccount:${job.runtimeServiceAccount}` &&
            g.exactPermissionsOrRole.includes('roles/secretmanager.secretAccessor') &&
            extractSecretNamesFromResourceScope(g.resourceScope).includes(secretName)
        );
        if (!matchingGrant) {
          errors.push(
            `${job.manifest}: runtime SA '${job.runtimeServiceAccount}' lacks matching resource-scoped IAM_GRANT_SPECIFICATIONS entry for secret '${secretName}'.`
          );
        }
      }
    }

    // 6. Cloud Build pipeline checks
    const cbContent = readFile(job.cloudBuildFile);
    if (cbContent) {
      errors.push(...validateCloudBuildPipelineYaml(cbContent, job));
    }
  }

  // 7. Validate orchestrator contract (async completion polling + canonical workflow SA)
  const orchestratorContent = readFile('deploy/workflows/school-provisioning-orchestrator.yaml');
  if (orchestratorContent) {
    const activeOrch = stripYamlComments(orchestratorContent);
    if (!activeOrch.includes('containerOverrides') || !activeOrch.includes('PROJECT_FACTORY_REQUEST_JSON') || !activeOrch.includes('DOMAIN_MANAGER_REQUEST_JSON')) {
      errors.push(
        'deploy/workflows/school-provisioning-orchestrator.yaml: must pass server-authorized PROJECT_FACTORY_REQUEST_JSON and DOMAIN_MANAGER_REQUEST_JSON via Cloud Run overrides.containerOverrides.'
      );
    }
    if (!activeOrch.includes('googleapis.run.v1.namespaces.executions.get') || !activeOrch.includes('max_poll_attempts')) {
      errors.push(
        'deploy/workflows/school-provisioning-orchestrator.yaml: must poll Cloud Run Job executions via googleapis.run.v1.namespaces.executions.get with bounded max_poll_attempts before recording COMPLETED.'
      );
    }
    if (orchestratorContent.includes('school-provisioning-workflow@')) {
      errors.push(
        'deploy/workflows/school-provisioning-orchestrator.yaml: drifted service account school-provisioning-workflow@ must be reconciled to provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com.'
      );
    }
    if (!activeOrch.includes('provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com')) {
      errors.push(
        'deploy/workflows/school-provisioning-orchestrator.yaml: must bind canonical workflow SA provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com.'
      );
    }
  }

  // 8. Validate Remediation E Secret Manager IAM consistency & documentation agreement
  const iamConsistency = validateSecretManagerIamConsistency();
  if (!iamConsistency.valid) {
    for (const v of iamConsistency.violations) {
      errors.push(`IAM_CONSISTENCY: ${v}`);
    }
  }
  const iamMatrixDoc = readFile('docs/infrastructure/IAM_PERMISSION_MATRIX.md');
  if (iamMatrixDoc) {
    if (/accessible ONLY to `backend-runtime`, `scme-runtime`, and `curriculum-ci-deployer`/i.test(iamMatrixDoc)) {
      errors.push(
        'docs/infrastructure/IAM_PERMISSION_MATRIX.md: contains contradictory top-level claim restricting curriculum-postgres-runtime-url to only 3 identities.'
      );
    }
    for (const requiredRuntimeId of [
      'backend-runtime',
      'scme-runtime',
      'domain-manager',
      'infrastructure-deployer',
      'project-factory',
      'billing-payments-runtime',
      'payment-prov-job-runtime',
      'school-payment-provisioner',
      'provisioning-agent-runtime'
    ]) {
      if (!iamMatrixDoc.includes(requiredRuntimeId)) {
        errors.push(
          `docs/infrastructure/IAM_PERMISSION_MATRIX.md: missing distinct runtime identity '${requiredRuntimeId}'.`
        );
      }
    }
  }

  const ok = errors.length === 0;
  return {
    mode: requireImmutableDigests ? 'deployment_readiness' : 'template',
    ok,
    templateValid: allTemplatesValid && ok,
    deploymentReady: allDeploymentReady && ok,
    checkedWorkloads: INFRA_JOB_SPECS.map((j) => j.workloadName),
    workloadImageStatus,
    errors,
    warnings
  };
}

export const validateAllInfraJobs = validateInfraJobsRepository;

function isCliEntry(): boolean {
  const entry = process.argv[1] || '';
  return entry.endsWith('validate-infra-jobs.ts') || entry.endsWith('validate-infra-jobs.js');
}

if (isCliEntry()) {
  const requireImmutableDigests =
    process.argv.includes('--require-immutable-digests') ||
    process.env.VALIDATE_REQUIRE_IMMUTABLE_DIGESTS === 'true';
  const result = validateInfraJobsRepository({ requireImmutableDigests });
  if (!result.ok) {
    console.error(JSON.stringify(result, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify(result, null, 2));
}
