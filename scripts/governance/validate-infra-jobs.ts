/**
 * Independent Infrastructure Cloud Run Jobs — Build, Isolation & Readiness Validator
 *
 * Validates all three independent infrastructure Cloud Run Jobs:
 *   1. curriculum-domain-manager
 *   2. curriculum-infrastructure-deployer
 *   3. curriculum-project-factory
 *
 * Verifies:
 *   - Independent Dockerfiles (multi-stage, explicit node:22-alpine, non-root USER node,
 *     zero baked-in secrets, zero frontend assets, exact esbuild dependency COPY coverage).
 *   - Independent Cloud Run Job manifests (canonical jobName, canonical runtime SA,
 *     canonical deployer SA, immutable @sha256: digest requirement, zero :latest, zero
 *     forbidden SAs such as curriculum-ci-deployer / vertex-express / default Compute SA).
 *   - Independent Cloud Build image pipelines (dedicated deployer SA, CLOUD_LOGGING_ONLY,
 *     immutable commit SHA tagging, digest resolution, zero live job deployment/execution).
 *   - Compiled CJS bundle presence and fail-closed startup behavior (spawning compiled bundle
 *     without required env vars must exit non-zero with structured secret-free JSON error).
 *
 * Usage:
 *   npx tsx scripts/governance/validate-infra-jobs.ts
 *   npx tsx scripts/governance/validate-infra-jobs.ts --job=curriculum-domain-manager
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import {
  SPECIALIST_JOB_CONTRACTS,
  type SpecialistJobKind
} from '../../server/csiime/specialistJobContracts';

export interface InfraJobValidationReport {
  readonly jobKind: SpecialistJobKind;
  readonly jobName: string;
  readonly passed: boolean;
  readonly checks: readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly detail: string;
  }[];
  readonly esbuildInputCount: number;
  readonly missingDockerfileCopies: readonly string[];
  readonly failClosedExitCode: number | null;
}

export interface AllInfraJobsValidationSummary {
  readonly passed: boolean;
  readonly reports: readonly InfraJobValidationReport[];
}

const FORBIDDEN_SA_PATTERNS = [
  'compute@developer.gserviceaccount.com',
  '@appspot.gserviceaccount.com',
  '@cloudbuild.gserviceaccount.com',
  'curriculum-ci-deployer@',
  'vertex-express@'
] as const;

const FORBIDDEN_SECRET_LITERALS_RE =
  /(?:sk_live_|pk_live_|-----BEGIN [A-Z ]+PRIVATE KEY-----|AIza[0-9A-Za-z_-]{20,}|postgres(?:ql)?:\/\/[^/\s]+:[^@\s]+@)/;

function stripComments(content: string): string {
  return content
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

function extractDockerfileBuilderCopies(dockerfileContent: string): string[] {
  const copies: string[] = [];
  const lines = dockerfileContent.split('\n');
  let inBuilderStage = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^FROM\s+.*\s+AS\s+builder$/i.test(line)) {
      inBuilderStage = true;
      continue;
    }
    if (/^FROM\s+/i.test(line)) {
      inBuilderStage = false;
      continue;
    }
    if (!inBuilderStage) continue;
    const match = /^COPY\s+(?:--[^\s]+\s+)*(.+?)\s+\S+$/.exec(line);
    if (!match) continue;
    const sources = match[1].trim().split(/\s+/);
    for (const src of sources) {
      copies.push(src.replace(/^\.\//, '').replace(/\/$/, ''));
    }
  }
  return copies;
}

function isFileCoveredByCopies(relPath: string, copies: readonly string[]): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return copies.some((copySrc) => normalized === copySrc || normalized.startsWith(`${copySrc}/`));
}

export async function validateSingleInfraJob(
  jobKind: SpecialistJobKind,
  repoRoot = process.cwd()
): Promise<InfraJobValidationReport> {
  const contract = SPECIALIST_JOB_CONTRACTS[jobKind];
  const checks: { name: string; passed: boolean; detail: string }[] = [];

  const dockerfileAbs = path.join(repoRoot, contract.dockerfile);
  const manifestAbs = path.join(repoRoot, contract.manifest);
  const cloudBuildAbs = path.join(repoRoot, contract.cloudBuildConfig);
  const entrypointAbs = path.join(repoRoot, contract.entrypoint);
  const bundleAbs = path.join(repoRoot, contract.bundlePath);

  const dockerfileContent = fs.existsSync(dockerfileAbs) ? fs.readFileSync(dockerfileAbs, 'utf8') : '';
  const manifestContent = fs.existsSync(manifestAbs) ? fs.readFileSync(manifestAbs, 'utf8') : '';
  const cloudBuildContent = fs.existsSync(cloudBuildAbs) ? fs.readFileSync(cloudBuildAbs, 'utf8') : '';

  // 1. Artifact existence
  const missingFiles = [
    contract.entrypoint,
    contract.dockerfile,
    contract.manifest,
    contract.cloudBuildConfig
  ].filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
  checks.push({
    name: 'artifacts_present',
    passed: missingFiles.length === 0,
    detail: missingFiles.length === 0 ? 'All required artifacts present.' : `Missing: ${missingFiles.join(', ')}`
  });

  // 2. Dockerfile production hygiene & isolation
  const dockerfileActive = stripComments(dockerfileContent);
  const hasMultiStage =
    /FROM\s+node:22-alpine\s+AS\s+builder/.test(dockerfileActive) &&
    /FROM\s+node:22-alpine\s+AS\s+runner/.test(dockerfileActive);
  const hasNonRootUser = /^\s*USER\s+node\s*$/m.test(dockerfileActive);
  const hasProdNodeEnv = /NODE_ENV=production/.test(dockerfileActive);
  const hasEntrypointCmd =
    dockerfileActive.includes(`dist/jobs/${contract.jobName}.cjs`) &&
    /CMD\s+\["dist\/jobs\/curriculum-/.test(dockerfileActive);
  const noFrontendLeak =
    !dockerfileActive.includes('dist/server-app') &&
    !dockerfileActive.includes('dist/flow-app') &&
    !dockerfileActive.includes('src/components');
  const noSecretsInDockerfile = !FORBIDDEN_SECRET_LITERALS_RE.test(dockerfileContent);

  checks.push({
    name: 'dockerfile_production_hygiene',
    passed:
      hasMultiStage &&
      hasNonRootUser &&
      hasProdNodeEnv &&
      hasEntrypointCmd &&
      noFrontendLeak &&
      noSecretsInDockerfile,
    detail: [
      `multiStage=${hasMultiStage}`,
      `nonRoot=${hasNonRootUser}`,
      `prodEnv=${hasProdNodeEnv}`,
      `cmd=${hasEntrypointCmd}`,
      `noFrontendLeak=${noFrontendLeak}`,
      `noSecrets=${noSecretsInDockerfile}`
    ].join(', ')
  });

  // 3. Mathematical esbuild dependency coverage against Dockerfile COPY allowlist
  let esbuildInputCount = 0;
  let missingDockerfileCopies: string[] = [];
  if (fs.existsSync(entrypointAbs)) {
    const buildRes = await esbuild.build({
      entryPoints: [entrypointAbs],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      sourcemap: true,
      metafile: true,
      write: false,
      outfile: bundleAbs
    });
    const inputs = Object.keys(buildRes.metafile.inputs).sort();
    esbuildInputCount = inputs.length;
    const copies = extractDockerfileBuilderCopies(dockerfileContent);
    missingDockerfileCopies = inputs.filter((filePath) => !isFileCoveredByCopies(filePath, copies));

    // Also verify zero cross-workload leakage in bundle graph
    const forbiddenImports = inputs.filter((f) => {
      if (f.includes('server/schoolPayment') || f.includes('billingPayments')) return true;
      if (jobKind === 'domain-manager' && (f.includes('projectProvisioningWorkflow') || f.includes('gcpInfrastructureExecutionService'))) {
        return true;
      }
      if (jobKind === 'project-factory' && f.startsWith('server/domains/')) return true;
      return false;
    });

    checks.push({
      name: 'dockerfile_copy_coverage_and_isolation',
      passed: missingDockerfileCopies.length === 0 && forbiddenImports.length === 0,
      detail:
        missingDockerfileCopies.length === 0 && forbiddenImports.length === 0
          ? `All ${esbuildInputCount} bundled source files covered by Dockerfile COPY allowlist with zero cross-workload leakage.`
          : `Missing COPY: [${missingDockerfileCopies.join(', ')}]; Forbidden imports: [${forbiddenImports.join(', ')}]`
    });
  }

  // 4. Cloud Run Job manifest verification
  const manifestActive = stripComments(manifestContent);
  const manifestHasName = manifestActive.includes(`name: ${contract.jobName}`);
  const manifestHasRuntimeSa = manifestActive.includes(`serviceAccountName: ${contract.serviceAccount}`);
  const manifestHasDeployerNote = manifestContent.includes(contract.deployerServiceAccount);
  const manifestHasImageRepo = manifestActive.includes(`${contract.imageRepository}@sha256:`);
  const manifestNoLatest = !/:latest\b/.test(manifestActive);
  const manifestNoForbiddenSa = !FORBIDDEN_SA_PATTERNS.some((sa) => manifestActive.includes(sa));
  const manifestNoPlaintextSecrets = !FORBIDDEN_SECRET_LITERALS_RE.test(manifestContent);
  checks.push({
    name: 'cloud_run_manifest_contract',
    passed:
      manifestHasName &&
      manifestHasRuntimeSa &&
      manifestHasDeployerNote &&
      manifestHasImageRepo &&
      manifestNoLatest &&
      manifestNoForbiddenSa &&
      manifestNoPlaintextSecrets,
    detail: [
      `name=${manifestHasName}`,
      `runtimeSa=${manifestHasRuntimeSa}`,
      `deployerSa=${manifestHasDeployerNote}`,
      `immutableDigestRef=${manifestHasImageRepo}`,
      `noLatest=${manifestNoLatest}`,
      `noForbiddenSa=${manifestNoForbiddenSa}`
    ].join(', ')
  });

  // 5. Cloud Build pipeline verification
  const cbActive = stripComments(cloudBuildContent);
  const cbHasDeployerSa = cbActive.includes(
    `serviceAccount: 'projects/curious-subject-477114-e4/serviceAccounts/${contract.deployerServiceAccount}'`
  );
  const cbHasLogging = cbActive.includes('logging: CLOUD_LOGGING_ONLY');
  const cbHasDockerfile = cbActive.includes(`--file ${contract.dockerfile}`);
  const cbHasImageName = cbActive.includes(`_IMAGE_NAME: ${contract.jobName}`);
  const cbHasDigestCapture = cbActive.includes('image_summary.digest') && cbActive.includes('sha256:');
  const cbNoLiveRunJobsMutation =
    !cbActive.includes('gcloud run jobs deploy') &&
    !cbActive.includes('gcloud run jobs execute') &&
    !cbActive.includes('gcloud run jobs replace');
  const cbNoForbiddenSa = !FORBIDDEN_SA_PATTERNS.some((sa) => cbActive.includes(sa));
  checks.push({
    name: 'cloud_build_pipeline_contract',
    passed:
      cbHasDeployerSa &&
      cbHasLogging &&
      cbHasDockerfile &&
      cbHasImageName &&
      cbHasDigestCapture &&
      cbNoLiveRunJobsMutation &&
      cbNoForbiddenSa,
    detail: [
      `deployerSa=${cbHasDeployerSa}`,
      `logging=${cbHasLogging}`,
      `dockerfile=${cbHasDockerfile}`,
      `imageName=${cbHasImageName}`,
      `digestCapture=${cbHasDigestCapture}`,
      `noLiveJobDeployOrExec=${cbNoLiveRunJobsMutation}`,
      `noForbiddenSa=${cbNoForbiddenSa}`
    ].join(', ')
  });

  // 6. Compiled bundle existence & fail-closed startup test (no required env vars -> non-zero exit + JSON error)
  let failClosedExitCode: number | null = null;
  if (!fs.existsSync(bundleAbs)) {
    checks.push({
      name: 'compiled_bundle_fail_closed_smoke',
      passed: false,
      detail: `Compiled bundle missing at ${contract.bundlePath}. Run npm run build:job:${jobKind} first.`
    });
  } else {
    const proc = spawnSync(process.execPath, [bundleAbs], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH || '',
        NODE_ENV: 'production'
      },
      encoding: 'utf8',
      timeout: 10_000
    });
    failClosedExitCode = proc.status;
    const combinedOutput = `${proc.stdout || ''}\n${proc.stderr || ''}`;
    const hasExpectedErrorCode = combinedOutput.includes('JOB_CONFIG_MISSING');
    const exitedNonZero = typeof proc.status === 'number' && proc.status !== 0;
    const leakedSecret = FORBIDDEN_SECRET_LITERALS_RE.test(combinedOutput);
    checks.push({
      name: 'compiled_bundle_fail_closed_smoke',
      passed: exitedNonZero && hasExpectedErrorCode && !leakedSecret,
      detail: `exitCode=${String(proc.status)}, hasJobConfigMissing=${hasExpectedErrorCode}, leakedSecret=${leakedSecret}`
    });
  }

  return {
    jobKind,
    jobName: contract.jobName,
    passed: checks.every((c) => c.passed),
    checks,
    esbuildInputCount,
    missingDockerfileCopies,
    failClosedExitCode
  };
}

export async function validateAllInfraJobs(
  filterJobName?: string,
  repoRoot = process.cwd()
): Promise<AllInfraJobsValidationSummary> {
  const allKinds: SpecialistJobKind[] = [
    'domain-manager',
    'infrastructure-deployer',
    'project-factory'
  ];

  const selected = filterJobName && filterJobName !== 'all'
    ? allKinds.filter(
        (k) => k === filterJobName || SPECIALIST_JOB_CONTRACTS[k].jobName === filterJobName
      )
    : allKinds;

  if (selected.length === 0) {
    throw new Error(
      `Unknown --job target '${filterJobName}'. Expected one of: curriculum-domain-manager, curriculum-infrastructure-deployer, curriculum-project-factory, or all.`
    );
  }

  const reports: InfraJobValidationReport[] = [];
  for (const kind of selected) {
    reports.push(await validateSingleInfraJob(kind, repoRoot));
  }

  return {
    passed: reports.every((r) => r.passed),
    reports
  };
}

const currentFilePath = fileURLToPath(import.meta.url);
const isDirectExecution =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(currentFilePath);

if (isDirectExecution) {
  const jobArg = process.argv.find((a) => a.startsWith('--job='))?.slice('--job='.length);
  validateAllInfraJobs(jobArg)
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      if (!summary.passed) {
        console.error('FATAL: One or more infrastructure Cloud Run Job readiness checks failed.');
        process.exit(1);
      }
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
