/**
 * Curriculum Server — Sole CI/CD Execution Authority & GitHub Actions Retirement Gate
 *
 * Executed by Google Cloud Build (`deploy/cloud-build/validation.cloudbuild.yaml`)
 * and automated governance tests to enforce all 14 WP9 invariants:
 *  1. Zero executable GitHub Actions workflow files remain under `.github/workflows/`.
 *  2. Zero reusable GitHub workflows remain under `.github/`.
 *  3. Zero composite GitHub Actions (`action.yml`/`action.yaml`) remain under `.github/`.
 *  4. Zero `server/csiime/githubActionsAdapter.ts` and zero active `GitHubActionsExecutionAdapter` /
 *     `FetchGitHubApiClient` / `api.github.com/.../actions/workflows/.../dispatches` in `server/` or `scripts/`.
 *  5. Zero active `/github/dispatch` or `/github/runs/:id/(claim|reconcile|environment-approval)`
 *     execution handlers in `server/csiime/routes.ts` (must return HTTP 410 `GITHUB_ACTIONS_EXECUTION_RETIRED`,
 *     and worker token authentication must only permit `/cloud-build/runs/*`).
 *  6. Zero `GITHUB_ACTIONS_DISPATCH_TOKEN` in `.env.example` or runtime code, and zero active
 *     `workflow_dispatch` execution in `scripts/piam-governance/` or `scripts/csiime-worker/`.
 *  7. Zero active GitHub Actions WIF execution dependency in Cloud Build pipelines or active
 *     `IAM_GRANT_SPECIFICATIONS` (retired `github-actions-pool` binding must be
 *     `RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP` + `temporary`).
 *  8. Authoritative `server/csiime/cloudBuildExecutionAdapter.ts`, root `cloudbuild.yaml`, and
 *     all 11 `deploy/cloud-build/*.cloudbuild.yaml` configurations exist.
 *  9. All 4 canonical application triggers declared in `deploy/cloud-build/deployment-triggers.yaml`.
 * 10. All privileged triggers in `deploy/cloud-build/privileged-execution-triggers.yaml` plus
 *     controlled shell-script execution trigger in `deploy/cloud-build/shell-script-governance-triggers.yaml`
 *     enforce `approvalRequired: true`.
 * 11. Canonical Cloud Build service accounts (`curriculum-ci-deployer`, `scme-build-validator`)
 *     are properly assigned; runtime SAs, `vertex-express`, and default Cloud Build/Compute SAs excluded.
 * 12. Infrastructure execution enforces Shell Governance + PIAM + CS-IIME authorization.
 * 13. SCME production commissioning readiness gates enforced in
 *     `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` (`scme-runtime`, `--ingress=internal`,
 *     `--no-allow-unauthenticated`, `_SCME_COMMISSIONING_APPROVED`, immutable `@sha256:` digest).
 * 14. Zero competing CI/CD execution definitions exist (`.gitlab-ci.yml`, `.circleci/config.yml`,
 *     `Jenkinsfile`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.travis.yml`,
 *     `.drone.yml`, `buildspec.yml`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CicdAuthorityAuditResult {
  readonly passed: boolean;
  readonly repositoryRoot: string;
  readonly githubRole: 'SOURCE_CODE_AND_VERSION_HISTORY_ONLY';
  readonly soleCiCdAuthority: 'GOOGLE_CLOUD_BUILD';
  readonly githubWorkflowFilesFound: readonly string[];
  readonly githubActionFilesFound: readonly string[];
  readonly competingCiCdFilesFound: readonly string[];
  readonly missingCloudBuildPipelines: readonly string[];
  readonly cloudBuildInvariantViolations: readonly string[];
  readonly legacyExecutionViolations: readonly string[];
  readonly checkedCloudBuildPipelines: readonly string[];
  readonly enforcedInvariantsCount: number;
}

export const REQUIRED_CLOUD_BUILD_PIPELINES: readonly string[] = [
  'cloudbuild.yaml',
  'deploy/cloud-build/validation.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
  'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
  'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
  'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml',
  'deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml',
  'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml',
  'deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml',
  'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml'
];

export const REQUIRED_CLOUD_BUILD_TRIGGER_SPECS: readonly string[] = [
  'deploy/cloud-build/validation-triggers.yaml',
  'deploy/cloud-build/deployment-triggers.yaml',
  'deploy/cloud-build/privileged-execution-triggers.yaml',
  'deploy/cloud-build/shell-script-governance-triggers.yaml'
];

export const COMPETING_CICD_PATHS: readonly string[] = [
  '.gitlab-ci.yml',
  '.circleci/config.yml',
  'Jenkinsfile',
  'azure-pipelines.yml',
  'bitbucket-pipelines.yml',
  '.travis.yml',
  '.drone.yml',
  'buildspec.yml'
];

const CANONICAL_DEPLOYER_SA =
  'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com';
const CANONICAL_VALIDATOR_SA =
  'scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com';

const FORBIDDEN_BUILD_EXECUTION_SAS = [
  'vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com',
  '797788066041@cloudbuild.gserviceaccount.com',
  '797788066041-compute@developer.gserviceaccount.com'
];

function stripYamlComments(content: string): string {
  return content
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

function walkFiles(dirPath: string, root: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, root));
    } else if (entry.isFile()) {
      results.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  }
  return results.sort();
}

export function auditCicdAuthority(repoRoot = process.cwd()): CicdAuthorityAuditResult {
  // Invariants 1, 2, 3: Zero GitHub Actions workflows, reusable workflows, or composite actions
  const githubWorkflowFilesFound = walkFiles(path.join(repoRoot, '.github', 'workflows'), repoRoot).filter(
    (f) => /\.(?:ya?ml)$/i.test(f)
  );

  const allGithubFiles = walkFiles(path.join(repoRoot, '.github'), repoRoot);
  const githubActionFilesFound = allGithubFiles.filter(
    (f) =>
      /(?:^|\/)action\.ya?ml$/i.test(f) ||
      f.startsWith('.github/actions/') ||
      (f.startsWith('.github/workflows/') && /\.(?:ya?ml)$/i.test(f)) ||
      (f.startsWith('.github/') &&
        /\.(?:ya?ml)$/i.test(f) &&
        /\bworkflow_call\b|\bworkflow_dispatch\b/.test(
          fs.readFileSync(path.join(repoRoot, f), 'utf8')
        ))
  );

  // Invariant 14: Zero competing CI/CD execution configs
  const competingCiCdFilesFound = COMPETING_CICD_PATHS.filter((rel) =>
    fs.existsSync(path.join(repoRoot, rel))
  );

  const missingCloudBuildPipelines: string[] = [];
  const cloudBuildInvariantViolations: string[] = [];
  const legacyExecutionViolations: string[] = [];
  const checkedCloudBuildPipelines: string[] = [];

  // Invariants 4, 5, 6, 7: Legacy GitHub Actions execution elimination in runtime code
  const legacyAdapterPath = path.join(repoRoot, 'server', 'csiime', 'githubActionsAdapter.ts');
  if (fs.existsSync(legacyAdapterPath)) {
    legacyExecutionViolations.push(
      'server/csiime/githubActionsAdapter.ts: retired legacy GitHub Actions execution adapter must not exist'
    );
  }

  const authoritativeAdapterPath = path.join(repoRoot, 'server', 'csiime', 'cloudBuildExecutionAdapter.ts');
  if (!fs.existsSync(authoritativeAdapterPath)) {
    cloudBuildInvariantViolations.push(
      'server/csiime/cloudBuildExecutionAdapter.ts: authoritative Google Cloud Build execution adapter is missing'
    );
  } else {
    const adapterSrc = fs.readFileSync(authoritativeAdapterPath, 'utf8');
    if (!adapterSrc.includes('https://cloudbuild.googleapis.com/v1/projects/')) {
      cloudBuildInvariantViolations.push(
        'server/csiime/cloudBuildExecutionAdapter.ts: must dispatch exclusively to Google Cloud Build API'
      );
    }
    if (adapterSrc.includes('api.github.com')) {
      legacyExecutionViolations.push(
        'server/csiime/cloudBuildExecutionAdapter.ts: must never reference api.github.com'
      );
    }
  }

  // Scan runtime server/ and scripts/ (excluding test files and this governance audit script itself)
  const runtimeDirs = [path.join(repoRoot, 'server'), path.join(repoRoot, 'scripts')];
  for (const dir of runtimeDirs) {
    for (const rel of walkFiles(dir, repoRoot)) {
      if (!/\.(?:ts|mjs|js|sh)$/.test(rel)) continue;
      if (/\.test\.(?:ts|mjs|js)$/.test(rel)) continue;
      if (rel === 'scripts/governance/verify-cicd-authority.ts') continue;
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');

      if (/\bclass\s+GitHubActionsExecutionAdapter\b|\bclass\s+FetchGitHubApiClient\b/.test(content)) {
        legacyExecutionViolations.push(
          `${rel}: defines retired GitHub Actions execution adapter class`
        );
      }
      if (/actions\/workflows\/[^'"\s]+\/dispatches/.test(content)) {
        legacyExecutionViolations.push(
          `${rel}: contains active GitHub Actions workflow dispatch API call`
        );
      }
      if (/\bGITHUB_ACTIONS_DISPATCH_TOKEN\b/.test(content)) {
        legacyExecutionViolations.push(
          `${rel}: references retired GITHUB_ACTIONS_DISPATCH_TOKEN`
        );
      }
    }
  }

  // Check .env.example for retired GITHUB_ACTIONS_DISPATCH_TOKEN
  const envExamplePath = path.join(repoRoot, '.env.example');
  if (fs.existsSync(envExamplePath)) {
    const envContent = fs.readFileSync(envExamplePath, 'utf8');
    if (/^\s*GITHUB_ACTIONS_DISPATCH_TOKEN\s*=/m.test(envContent)) {
      legacyExecutionViolations.push(
        '.env.example: must not declare retired GITHUB_ACTIONS_DISPATCH_TOKEN'
      );
    }
  }

  // Invariant 5: server/csiime/routes.ts must retire /github/* with HTTP 410 and restrict worker endpoints to /cloud-build/runs/*
  const routesPath = path.join(repoRoot, 'server', 'csiime', 'routes.ts');
  if (fs.existsSync(routesPath)) {
    const routesSrc = fs.readFileSync(routesPath, 'utf8');
    if (!routesSrc.includes('GITHUB_ACTIONS_EXECUTION_RETIRED')) {
      legacyExecutionViolations.push(
        'server/csiime/routes.ts: retired /github/* routes must return GITHUB_ACTIONS_EXECUTION_RETIRED (HTTP 410)'
      );
    }
    if (!routesSrc.includes("'/cloud-build/dispatch'") || !routesSrc.includes("'/cloud-build/runs/:dispatchId/claim'")) {
      cloudBuildInvariantViolations.push(
        'server/csiime/routes.ts: must expose canonical /cloud-build/* governed execution routes'
      );
    }
    const workerFnMatch = routesSrc.match(/function\s+isWorkerEndpoint[\s\S]*?\n\}/);
    if (workerFnMatch && workerFnMatch[0].includes('/github/runs/')) {
      legacyExecutionViolations.push(
        'server/csiime/routes.ts: isWorkerEndpoint must never permit retired /github/runs/* paths'
      );
    }
  }

  // Invariant 6: scripts/piam-governance/ and scripts/csiime-worker/ must reject legacy github_actions execution
  const workerPath = path.join(repoRoot, 'scripts', 'csiime-worker', 'governed-worker.mjs');
  if (fs.existsSync(workerPath)) {
    const workerSrc = fs.readFileSync(workerPath, 'utf8');
    if (!workerSrc.includes('GITHUB_ACTIONS_EXECUTION_RETIRED')) {
      legacyExecutionViolations.push(
        'scripts/csiime-worker/governed-worker.mjs: must reject retired github_actions execution platform'
      );
    }
    if (workerSrc.includes('/api/v1/csiime/github/runs/')) {
      legacyExecutionViolations.push(
        'scripts/csiime-worker/governed-worker.mjs: must not call retired /api/v1/csiime/github/runs/* endpoints'
      );
    }
  }

  const piamGovPath = path.join(repoRoot, 'scripts', 'piam-governance', 'governance.mjs');
  if (fs.existsSync(piamGovPath)) {
    const piamGovSrc = fs.readFileSync(piamGovPath, 'utf8');
    if (!piamGovSrc.includes('GITHUB_ACTIONS_EXECUTION_RETIRED')) {
      legacyExecutionViolations.push(
        'scripts/piam-governance/governance.mjs: must reject retired GitHub Actions preflight/environment execution'
      );
    }
  }

  // Invariant 7: IAM specification registry must not have active GitHub Actions WIF binding
  const iamRegPath = path.join(repoRoot, 'server', 'csiime', 'iamSpecificationRegistry.ts');
  if (fs.existsSync(iamRegPath)) {
    const iamSrc = fs.readFileSync(iamRegPath, 'utf8');
    if (!iamSrc.includes('RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP')) {
      legacyExecutionViolations.push(
        'server/csiime/iamSpecificationRegistry.ts: legacy github-actions-pool WIF binding must be classified RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP'
      );
    }
  }

  // Invariants 8, 11, 12, 13: All 12 Cloud Build pipelines (root cloudbuild.yaml + 11 deploy/cloud-build/*.cloudbuild.yaml)
  for (const rel of REQUIRED_CLOUD_BUILD_PIPELINES) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) {
      missingCloudBuildPipelines.push(rel);
      continue;
    }
    checkedCloudBuildPipelines.push(rel);
    const content = fs.readFileSync(full, 'utf8');
    const active = stripYamlComments(content);

    // Zero GitHub Actions OIDC/WIF execution dependencies
    if (/\bACTIONS_ID_TOKEN_REQUEST_URL\b|\bworkloadIdentityPools\/github-actions-pool\b/.test(active)) {
      cloudBuildInvariantViolations.push(
        `${rel}: references retired GitHub Actions OIDC/WIF execution pool`
      );
    }

    // Check forbidden build SAs are not assigned as active serviceAccount: lines
    for (const forbiddenSa of FORBIDDEN_BUILD_EXECUTION_SAS) {
      if (new RegExp(`^\\s*serviceAccount:\\s*.*${forbiddenSa.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm').test(active)) {
        cloudBuildInvariantViolations.push(
          `${rel}: assigns forbidden service account '${forbiddenSa}'`
        );
      }
    }

    if (rel === 'deploy/cloud-build/validation.cloudbuild.yaml') {
      if (!active.includes('verify-cicd-authority.ts')) {
        cloudBuildInvariantViolations.push(
          `${rel}: must invoke scripts/governance/verify-cicd-authority.ts to reject GitHub Actions reintroduction`
        );
      }
      if (!active.includes('postgres:17')) {
        cloudBuildInvariantViolations.push(
          `${rel}: must validate against PostgreSQL 17 (postgres:17)`
        );
      }
    }

    if (rel.startsWith('deploy/cloud-build/deploy-')) {
      if (!active.includes('@sha256:') && !active.includes('IMAGE_DIGEST')) {
        cloudBuildInvariantViolations.push(
          `${rel}: must deploy strictly by immutable @sha256: digest`
        );
      }
      if (/--image\s+\S+:latest\b/.test(active)) {
        cloudBuildInvariantViolations.push(
          `${rel}: deploys mutable :latest tag (prohibited)`
        );
      }
      if (!active.includes(CANONICAL_DEPLOYER_SA)) {
        cloudBuildInvariantViolations.push(
          `${rel}: must designate canonical deployer SA ${CANONICAL_DEPLOYER_SA}`
        );
      }
    }

    // Invariant 13: SCME commissioning readiness gates
    if (rel === 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml') {
      if (
        !active.includes('scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com') ||
        !active.includes('_SCME_COMMISSIONING_APPROVED') ||
        !active.includes('--ingress=internal') ||
        !active.includes('--no-allow-unauthenticated')
      ) {
        cloudBuildInvariantViolations.push(
          `${rel}: missing mandatory SCME commissioning gate controls (scme-runtime, _SCME_COMMISSIONING_APPROVED, --ingress=internal, --no-allow-unauthenticated)`
        );
      }
    }

    // Invariant 12: Infrastructure execution enforces Shell Governance / PIAM / CS-IIME
    if (rel === 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml') {
      if (!active.includes('governed-worker.mjs') || !active.includes("_HUMAN_APPROVAL_REQUIRED: 'true'")) {
        cloudBuildInvariantViolations.push(
          `${rel}: must enforce governed-worker.mjs and _HUMAN_APPROVAL_REQUIRED='true'`
        );
      }
    }
    if (rel === 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml') {
      if (!active.includes('shell-script-governance.sh') || !active.includes('_CSIIME_DECISION_ID')) {
        cloudBuildInvariantViolations.push(
          `${rel}: must enforce shell-script-governance.sh and _CSIIME_DECISION_ID`
        );
      }
    }
  }

  // Invariants 9, 10 & 11: Validate trigger specification files when present in repo
  const valTriggersPath = path.join(repoRoot, 'deploy/cloud-build/validation-triggers.yaml');
  if (fs.existsSync(valTriggersPath)) {
    const active = stripYamlComments(fs.readFileSync(valTriggersPath, 'utf8'));
    if (!active.includes(CANONICAL_VALIDATOR_SA)) {
      cloudBuildInvariantViolations.push(
        `deploy/cloud-build/validation-triggers.yaml: must designate canonical validation SA ${CANONICAL_VALIDATOR_SA}`
      );
    }
    if (new RegExp(`^\\s*serviceAccount:\\s*.*${CANONICAL_DEPLOYER_SA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm').test(active)) {
      cloudBuildInvariantViolations.push(
        `deploy/cloud-build/validation-triggers.yaml: must never assign deployer SA ${CANONICAL_DEPLOYER_SA} to validation triggers`
      );
    }
  }

  const deployTriggersPath = path.join(repoRoot, 'deploy/cloud-build/deployment-triggers.yaml');
  if (fs.existsSync(deployTriggersPath)) {
    const active = stripYamlComments(fs.readFileSync(deployTriggersPath, 'utf8'));
    for (const trig of [
      'curriculum-server-deploy',
      'curriculum-flow-deploy',
      'unified-backend-deploy',
      'curriculum-scme-deploy'
    ]) {
      if (!active.includes(`name: ${trig}`)) {
        cloudBuildInvariantViolations.push(
          `deploy/cloud-build/deployment-triggers.yaml: missing canonical application trigger '${trig}'`
        );
      }
    }
  }

  const privTriggersPath = path.join(repoRoot, 'deploy/cloud-build/privileged-execution-triggers.yaml');
  if (fs.existsSync(privTriggersPath)) {
    const active = stripYamlComments(fs.readFileSync(privTriggersPath, 'utf8'));
    const approvalCount = (active.match(/^\s+approvalRequired:\s*true$/gm) ?? []).length;
    if (approvalCount < 4) {
      cloudBuildInvariantViolations.push(
        `deploy/cloud-build/privileged-execution-triggers.yaml: expected >= 4 approvalRequired: true declarations, found ${approvalCount}`
      );
    }
  }

  const shellTriggersPath = path.join(repoRoot, 'deploy/cloud-build/shell-script-governance-triggers.yaml');
  if (fs.existsSync(shellTriggersPath)) {
    const active = stripYamlComments(fs.readFileSync(shellTriggersPath, 'utf8'));
    if (!active.includes('name: shell-script-controlled-execution') || !active.includes('approvalRequired: true')) {
      cloudBuildInvariantViolations.push(
        'deploy/cloud-build/shell-script-governance-triggers.yaml: shell-script-controlled-execution must enforce approvalRequired: true'
      );
    }
  }

  const passed =
    githubWorkflowFilesFound.length === 0 &&
    githubActionFilesFound.length === 0 &&
    competingCiCdFilesFound.length === 0 &&
    missingCloudBuildPipelines.length === 0 &&
    cloudBuildInvariantViolations.length === 0 &&
    legacyExecutionViolations.length === 0;

  return {
    passed,
    repositoryRoot: repoRoot,
    githubRole: 'SOURCE_CODE_AND_VERSION_HISTORY_ONLY',
    soleCiCdAuthority: 'GOOGLE_CLOUD_BUILD',
    githubWorkflowFilesFound,
    githubActionFilesFound,
    competingCiCdFilesFound,
    missingCloudBuildPipelines,
    cloudBuildInvariantViolations,
    legacyExecutionViolations,
    checkedCloudBuildPipelines,
    enforcedInvariantsCount: 14
  };
}

const currentFilePath = fileURLToPath(import.meta.url);
const isDirectExecution =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(currentFilePath);

if (isDirectExecution) {
  const result = auditCicdAuthority(process.cwd());
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) {
    console.error(
      'FATAL: CI/CD authority governance check failed. GitHub Actions is permanently retired; Google Cloud Build is the sole authorized CI/CD engine.'
    );
    process.exit(1);
  }
}
