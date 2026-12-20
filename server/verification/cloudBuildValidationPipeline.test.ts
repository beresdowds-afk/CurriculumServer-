import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  CANONICAL_PROJECT_ID,
  CANONICAL_PROJECT_NUMBER,
  CANONICAL_REGION,
  CANONICAL_REPOSITORY,
  FORBIDDEN_VALIDATION_SA_PREFIXES,
  REQUIRED_POSTGRES_RUNTIME_SCHEMAS,
  assertValidationIdentityBoundary,
  buildEphemeralRuntimeRoleSql,
  buildValidationReport
} from '../../scripts/cloudbuild/validationHelpers.js';

const REPO_ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

test('Cloud Build validation pipeline enforces strict validation-only security boundaries and zero deployment authority', () => {
  const yaml = readRepoFile('deploy/cloud-build/validation.cloudbuild.yaml');
  const nonCommentYaml = yaml
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');

  // Reproducible dependency installation (never loose npm install)
  assert.match(nonCommentYaml, /test -f package-lock\.json/);
  assert.match(nonCommentYaml, /\bnpm ci\b/);
  assert.doesNotMatch(nonCommentYaml, /\bnpm install\b/);

  // Must never deploy, push images, use mutable :latest tags, mount Secret Manager secrets, depend on WIF, or provision standalone school infrastructure
  assert.doesNotMatch(nonCommentYaml, /\bgcloud run deploy\b/);
  assert.doesNotMatch(nonCommentYaml, /\bgcloud projects create\b/);
  assert.doesNotMatch(nonCommentYaml, /\bgcloud sql instances create\b/);
  assert.doesNotMatch(nonCommentYaml, /\bgcloud billing projects link\b/);
  assert.doesNotMatch(nonCommentYaml, /\bgcloud iam service-accounts create\b/);
  assert.doesNotMatch(nonCommentYaml, /governed-worker\.mjs/);
  assert.doesNotMatch(nonCommentYaml, /\bdocker push\b/);
  assert.doesNotMatch(nonCommentYaml, /:latest\b/);
  assert.doesNotMatch(nonCommentYaml, /\bavailableSecrets\b/);
  assert.doesNotMatch(nonCommentYaml, /\bsecretEnv\b/);
  assert.doesNotMatch(nonCommentYaml, /\bsecretmanager\b/i);
  assert.doesNotMatch(nonCommentYaml, /workloadIdentityPools/i);

  // Required Cloud Build substitutions & logging posture
  assert.match(yaml, /_PROJECT_ID:\s*curious-subject-477114-e4/);
  assert.match(yaml, /_REGION:\s*europe-west1/);
  assert.match(yaml, /_TRIGGER_CONTEXT:\s*pull_request/);
  assert.match(yaml, /_VALIDATION_SCOPE:\s*full/);
  assert.match(yaml, /_COMMIT_SHA_OVERRIDE:\s*''/);
  assert.match(yaml, /_PR_NUMBER:\s*''/);
  assert.match(yaml, /logging:\s*CLOUD_LOGGING_ONLY/);

  // Step 1 & Step 2 fail-closed identity guards
  assert.match(yaml, /curriculum-ci-deployer@/);
  assert.match(yaml, /vertex-express@/);
  assert.match(yaml, /cs-frontend-runtime@/);
  assert.match(yaml, /cf-frontend-runtime@/);
  assert.match(yaml, /backend-runtime@/);
  assert.match(yaml, /scme-runtime@/);
  assert.match(yaml, /-compute@developer\.gserviceaccount\.com/);
  assert.match(yaml, /@cloudbuild\.gserviceaccount\.com/);
  assert.match(yaml, /scripts\/cloudbuild\/validationHelpers\.ts assert-identity/);

  // Complete software, security, governance, PostgreSQL 17, build, and Docker dry-run coverage
  assert.match(yaml, /npm run typecheck/);
  assert.match(yaml, /npm run lint:eslint/);
  assert.match(yaml, /npm run test:migrations:static/);
  assert.match(yaml, /shell-script-governance\.sh check/);
  assert.match(yaml, /bash -n deploy\/provision-postgresql-databases\.sh/);
  assert.match(yaml, /bash -n deploy\/deploy-central-curriculum-textbook-databases\.sh/);
  assert.match(yaml, /verify-p3-production-readiness\.ts/);
  assert.match(yaml, /scripts\/piam-governance\/\*\.test\.mjs/);
  assert.match(yaml, /npm run test:separation/);
  assert.match(yaml, /LandingPageFooterAndGenerator\.test\.tsx/);
  assert.match(yaml, /centralFirebaseArchitecture\.test\.ts/);
  assert.match(yaml, /postgres:17-alpine/);
  assert.match(yaml, /--network cloudbuild/);
  assert.match(yaml, /POSTGRES_ACCEPTANCE_ALLOW_REMOTE=1/);
  assert.match(yaml, /170000/);
  assert.match(yaml, /pgcrypto_hmac_available\(\)/);
  assert.match(yaml, /npm run db:migrate/);
  assert.match(yaml, /npm run db:migrate:status/);
  assert.match(yaml, /scripts\/cloudbuild\/validationHelpers\.ts setup-ephemeral-pg-role/);
  assert.match(yaml, /npm run test:postgres:acceptance/);
  assert.match(yaml, /npm run test:scme/);
  assert.match(yaml, /npm run build:all/);
  assert.match(yaml, /apps\/curriculum-server\/Dockerfile/);
  assert.match(yaml, /apps\/curriculum-flow\/Dockerfile/);
  assert.match(yaml, /apps\/unified-backend\/Dockerfile/);
  assert.match(yaml, /apps\/scme\/Dockerfile/);
  assert.match(yaml, /scripts\/cloudbuild\/validationHelpers\.ts emit-report/);
});

test('Cloud Build validation trigger specification enforces canonical repo, non-overlap, and zero-deploy least-privilege SA policy', () => {
  const triggersYaml = readRepoFile('deploy/cloud-build/validation-triggers.yaml');

  assert.match(triggersYaml, new RegExp(`projectId:\\s*${CANONICAL_PROJECT_ID}`));
  assert.match(triggersYaml, new RegExp(`projectNumber:\\s*"${CANONICAL_PROJECT_NUMBER}"`));
  assert.match(triggersYaml, new RegExp(`region:\\s*${CANONICAL_REGION}`));
  assert.match(triggersYaml, /owner:\s*beresdowds-afk/);
  assert.match(triggersYaml, /repository:\s*CurriculumServer-/);
  assert.match(triggersYaml, /connectionMode:\s*REUSE_EXISTING_GITHUB_CONNECTION/);
  assert.match(triggersYaml, /productionDeploymentAuthority:\s*false/);
  assert.match(triggersYaml, /createNewServiceAccountWithoutHumanApproval:\s*false/);

  // Required 3 triggers pointing exclusively to validation.cloudbuild.yaml
  assert.match(triggersYaml, /name:\s*curriculum-pr-validation/);
  assert.match(triggersYaml, /name:\s*curriculum-main-validation/);
  assert.match(triggersYaml, /name:\s*curriculum-manual-validation/);
  assert.match(triggersYaml, /commentControl:\s*COMMENTS_ENABLED_FOR_EXTERNAL_CONTRIBUTORS_ONLY/);

  const filenameMatches = triggersYaml.match(/filename:\s*deploy\/cloud-build\/validation\.cloudbuild\.yaml/g) ?? [];
  assert.equal(filenameMatches.length, 3, 'All three validation triggers must reference validation.cloudbuild.yaml');

  const saBindings = triggersYaml.match(/^\s*serviceAccount:\s*(.+)$/gm) ?? [];
  assert.equal(saBindings.length, 3, 'All three validation triggers must explicitly declare a least-privilege serviceAccount');
  for (const line of saBindings) {
    assert.match(line, /scme-build-validator@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
    assert.doesNotMatch(line, /curriculum-ci-deployer/);
    assert.doesNotMatch(line, /vertex-express/);
    assert.doesNotMatch(line, /-runtime@/);
  }
});

test('All eight retired GitHub Actions workflows are deleted and Cloud Build enforces anti-reintroduction checks', () => {
  const retiredWorkflows = [
    '.github/workflows/ci.yml',
    '.github/workflows/deploy-curriculum-server.yml',
    '.github/workflows/deploy-curriculum-flow.yml',
    '.github/workflows/deploy-unified-backend.yml',
    '.github/workflows/deploy-curriculum-scme.yml',
    '.github/workflows/provision-postgresql-databases.yml',
    '.github/workflows/piam-human-in-the-loop.yml',
    '.github/workflows/csiime-governed-execution.yml'
  ];

  for (const workflowPath of retiredWorkflows) {
    const fullPath = path.join(REPO_ROOT, workflowPath);
    assert.equal(fs.existsSync(fullPath), false, `Retired GitHub Actions workflow must be deleted: ${workflowPath}`);
  }

  const validationYaml = readRepoFile('deploy/cloud-build/validation.cloudbuild.yaml');
  assert.match(validationYaml, /scripts\/governance\/verify-cicd-authority\.ts/);
});

test('assertValidationIdentityBoundary rejects all privileged/runtime/default SAs and accepts least-privilege validation SA', () => {
  for (const prefix of FORBIDDEN_VALIDATION_SA_PREFIXES) {
    const principal = `${prefix}${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`;
    const prResult = assertValidationIdentityBoundary(principal, 'pull_request');
    assert.equal(prResult.allowed, false, `Forbidden prefix ${prefix} must be rejected on pull_request`);
    const mainResult = assertValidationIdentityBoundary(principal, 'main_branch');
    assert.equal(mainResult.allowed, false, `Forbidden prefix ${prefix} must be rejected on main_branch`);
  }

  assert.equal(
    assertValidationIdentityBoundary('', 'pull_request').allowed,
    false,
    'Empty execution identity must fail closed'
  );
  assert.equal(
    assertValidationIdentityBoundary(`${CANONICAL_PROJECT_NUMBER}-compute@developer.gserviceaccount.com`, 'main_branch')
      .allowed,
    false,
    'Default Compute SA must be rejected'
  );
  for (const ctx of ['pull_request', 'main_branch', 'manual'] as const) {
    assert.equal(
      assertValidationIdentityBoundary(`${CANONICAL_PROJECT_NUMBER}@cloudbuild.gserviceaccount.com`, ctx)
        .allowed,
      false,
      `Legacy default Cloud Build SA must be rejected on ${ctx}`
    );
  }

  const allowed = assertValidationIdentityBoundary(
    `scme-build-validator@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    'pull_request'
  );
  assert.equal(allowed.allowed, true);
});

test('buildEphemeralRuntimeRoleSql enforces non-owner NOBYPASSRLS role across all 10 schemas and revokes authorization_context_keys', () => {
  assert.equal(REQUIRED_POSTGRES_RUNTIME_SCHEMAS.length, 10);

  const statements = buildEphemeralRuntimeRoleSql('curriculum_runtime', "p'w");
  const joined = statements.join('\n');

  assert.match(joined, /NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS/);
  assert.match(joined, /PASSWORD 'p''w'/);
  for (const schema of REQUIRED_POSTGRES_RUNTIME_SCHEMAS) {
    assert.ok(joined.includes(schema), `SQL grants must include schema '${schema}'`);
  }
  assert.match(joined, /REVOKE ALL ON control_plane\.authorization_context_keys FROM PUBLIC;/);
  assert.match(joined, /REVOKE ALL ON control_plane\.authorization_context_keys FROM curriculum_runtime;/);

  assert.throws(() => buildEphemeralRuntimeRoleSql('bad; DROP TABLE users;--', 'x'), /Invalid PostgreSQL role identifier/);
});

test('buildValidationReport and CLI emit-report produce structured authoritative Cloud Build JSON evidence', () => {
  const passReport = buildValidationReport({
    commitSha: 'c0a036f9c56de8212db8597034e7a601cc25d0ab',
    cloudBuildId: 'test-build-001',
    branch: 'feat/cloud-build-validation-migration',
    pullRequestNumber: '42',
    triggerContext: 'pull_request',
    validationScope: 'full',
    executionIdentity: `scme-build-validator@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    suites: [
      { name: 'typescript-strict-null-typecheck', status: 'PASS' },
      { name: 'eslint-zero-warnings', status: 'PASS' }
    ],
    artifactsVerified: ['dist/server.cjs', 'dist/flow-runtime/index.cjs']
  });

  assert.equal(passReport.event, 'CLOUD_BUILD_VALIDATION_REPORT');
  assert.equal(passReport.authority, 'GOOGLE_CLOUD_BUILD');
  assert.equal(passReport.productionDeploymentAuthority, false);
  assert.equal(passReport.projectId, CANONICAL_PROJECT_ID);
  assert.equal(passReport.projectNumber, CANONICAL_PROJECT_NUMBER);
  assert.equal(passReport.region, CANONICAL_REGION);
  assert.equal(passReport.repository, CANONICAL_REPOSITORY);
  assert.equal(passReport.pullRequestNumber, '42');
  assert.equal(passReport.status, 'PASS');

  const failReport = buildValidationReport({
    commitSha: 'c0a036f9c56de8212db8597034e7a601cc25d0ab',
    cloudBuildId: 'test-build-002',
    triggerContext: 'main_branch',
    validationScope: 'full',
    executionIdentity: `scme-build-validator@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
    suites: [
      { name: 'typescript-strict-null-typecheck', status: 'PASS' },
      { name: 'eslint-zero-warnings', status: 'FAIL' }
    ],
    artifactsVerified: []
  });
  assert.equal(failReport.status, 'FAIL');

  // Exercise CLI end-to-end (ESM-safe execution via tsx)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-validation-report-'));
  const reportPath = path.join(tmpDir, 'report.json');
  try {
    const stdout = execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/cloudbuild/validationHelpers.ts', 'emit-report'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          VALIDATION_REPORT_PATH: reportPath,
          COMMIT_SHA: 'c0a036f9c56de8212db8597034e7a601cc25d0ab',
          BUILD_ID: 'cli-smoke-001',
          BRANCH_NAME: 'main',
          TRIGGER_CONTEXT: 'manual',
          VALIDATION_SCOPE: 'software',
          CB_ACTIVE_IDENTITY: `scme-build-validator@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
          VALIDATION_SUITES_JSON: JSON.stringify([{ name: 'cli-smoke', status: 'PASS' }]),
          VALIDATION_ARTIFACTS_CSV: 'dist/server.cjs,dist/scme/server.cjs'
        }
      }
    );
    const parsedFromFile = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
      status: string;
      cloudBuildId: string;
      productionDeploymentAuthority: boolean;
    };
    const parsedFromStdout = JSON.parse(stdout.trim()) as { status: string; cloudBuildId: string };
    assert.equal(parsedFromFile.status, 'PASS');
    assert.equal(parsedFromFile.cloudBuildId, 'cli-smoke-001');
    assert.equal(parsedFromFile.productionDeploymentAuthority, false);
    assert.equal(parsedFromStdout.cloudBuildId, 'cli-smoke-001');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
