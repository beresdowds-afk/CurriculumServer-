/**
 * Comprehensive Audit & Verification Test Suite for Shell Script Governance,
 * CS-IIME Execution Eligibility Enforcement, CFIPRE Readiness Integration,
 * Provisioning Orchestrator Integration, and Cloud Build Controlled Execution.
 *
 * Safety Invariant:
 *   Tests use isolated temporary workspace copies and non-mutating Cloud Build
 *   dispatch mocks. Production provisioning scripts are NEVER executed.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { InMemoryCsIimeLedgerStore } from './ledgerRepository';
import { createCsIimeRouter } from './routes';
import {
  DryRunCloudBuildScriptDispatcher,
  ShellScriptGovernanceService
} from './shellScriptGovernanceService';
import {
  FeatureProvisioningOrchestrator,
  ProvisioningOrchestrationError
} from '../features/provisioningOrchestrator';

const REPO_ROOT = process.cwd();
const GOVERNANCE_SCRIPT = path.join(REPO_ROOT, 'scripts/governance/shell-script-governance.sh');
const BASELINE_FILE = path.join(REPO_ROOT, 'scripts/governance/reviewed-script-baseline.json');

const PLATFORM_ADMIN_PRINCIPAL: VerifiedTenantPrincipal = createVerifiedTenantPrincipal({
  valid: true,
  context: {
    tenantId: '00000000-0000-4000-8000-000000000001',
    appId: 'curriculum-server',
    schoolName: 'Platform Control Plane',
    role: 'super_admin',
    userId: 'platform-admin-001',
    email: 'admin@curriculumserver.test',
    sessionId: 'sess-shell-gov-001',
    subscriptionTier: 'enterprise',
    status: 'active',
    provisionedStorageQuotaMb: 10240,
    databaseIsolationTier: 'dedicated_schema',
    allowedOrigins: ['https://curriculumserver.com'],
    issuedAt: Math.floor(Date.now() / 1000),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    featureFlags: {},
    mfaVerified: true
  } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
});

function createIsolatedWorkspaceFixture(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-shell-gov-test-'));
  const manifest = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) as {
    scripts: Array<{ path: string }>;
  };

  for (const entry of manifest.scripts) {
    const src = path.join(REPO_ROOT, entry.path);
    const dst = path.join(tmpDir, entry.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  const baselineDst = path.join(tmpDir, 'scripts/governance/reviewed-script-baseline.json');
  fs.mkdirSync(path.dirname(baselineDst), { recursive: true });
  fs.copyFileSync(BASELINE_FILE, baselineDst);
  return tmpDir;
}

async function startTestServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  };
}

// =============================================================================
// Test 1 & 2: Inventory of all existing scripts + accurate classification/risk
// =============================================================================
test('Test 1 & 2: Governance script inventories all 24 repository .sh scripts with accurate classification, risk, and assessment-only metadata', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-shell-gov-audit-'));
  try {
    execFileSync('bash', ['-n', GOVERNANCE_SCRIPT], { stdio: 'pipe' });

    const listOutput = execFileSync(
      'bash',
      [GOVERNANCE_SCRIPT, 'list', '--repo-root', REPO_ROOT],
      { encoding: 'utf8' }
    );
    const discovered = listOutput.trim().split('\n').filter(Boolean);
    assert.equal(discovered.length, 24, `Expected 24 repository .sh scripts, found ${discovered.length}`);

    execFileSync(
      'bash',
      [
        GOVERNANCE_SCRIPT,
        'audit',
        '--repo-root',
        REPO_ROOT,
        '--baseline',
        BASELINE_FILE,
        '--out-dir',
        outDir
      ],
      { stdio: 'pipe' }
    );

    const jsonRegistry = JSON.parse(
      fs.readFileSync(path.join(outDir, 'shell-script-control-registry.json'), 'utf8')
    ) as {
      isExecutionAllowList: boolean;
      executionAuthority: string;
      readinessAuthority: string;
      executionControlPlane: string;
      summary: Record<string, number>;
      scripts: Array<Record<string, string>>;
    };

    assert.equal(jsonRegistry.isExecutionAllowList, false);
    assert.equal(jsonRegistry.executionAuthority, 'CS-IIME');
    assert.equal(jsonRegistry.readinessAuthority, 'CFIPRE');
    assert.equal(jsonRegistry.executionControlPlane, 'GOOGLE_CLOUD_BUILD');
    assert.equal(jsonRegistry.summary.totalScripts, 24);
    assert.equal(jsonRegistry.summary.classifiedScripts, 24);
    assert.equal(jsonRegistry.summary.unclassifiedBlocked, 0);
    assert.equal(jsonRegistry.summary.driftedOrChanged, 0);
    assert.equal(jsonRegistry.summary.readOnlyAuditEligible, 8);
    assert.equal(jsonRegistry.summary.unresolvedConflicts, 2);

    const byPath = new Map(jsonRegistry.scripts.map((s) => [s.path, s]));

    // Verify source-audited classification accuracy (18 core + 6 .scme-validation scripts)
    assert.equal(byPath.get('scripts/verify-cloud-run-jobs.sh')?.risk, 'LOW');
    assert.equal(byPath.get('scripts/verify-csiime-governed-readiness.sh')?.risk, 'LOW');
    assert.equal(byPath.get('scripts/verify-gcp-domain-separation.sh')?.risk, 'LOW');
    assert.equal(byPath.get('scripts/textbook-db/textbook-db-verify.sh')?.risk, 'LOW');
    for (const checkedPath of [
      '.scme-validation/step-1.checked.sh',
      '.scme-validation/step-2.checked.sh',
      '.scme-validation/step-3.checked.sh'
    ]) {
      assert.equal(byPath.get(checkedPath)?.risk, 'LOW');
      assert.equal(byPath.get(checkedPath)?.autoExecPolicy, 'CLOUD_BUILD_READ_ONLY_AUDIT');
    }
    for (const stepPath of [
      '.scme-validation/step-1.sh',
      '.scme-validation/step-2.sh',
      '.scme-validation/step-3.sh'
    ]) {
      assert.equal(byPath.get(stepPath)?.category, 'CI_SCME_VALIDATION');
      assert.equal(byPath.get(stepPath)?.allowedEnv, 'MANUAL_REVIEW_ONLY');
      assert.equal(byPath.get(stepPath)?.autoExecPolicy, 'CI_EPHEMERAL_VALIDATION_ONLY');
    }
    assert.equal(byPath.get('scripts/provision-tenant-db.sh')?.risk, 'HIGH');
    assert.equal(
      byPath.get('scripts/provision-tenant-db.sh')?.autoExecPolicy,
      'DRY_RUN_ONLY_AUTOMATIC_APPLY_REQUIRES_APPROVAL'
    );
    assert.equal(
      byPath.get('deploy/deploy-central-curriculum-textbook-databases.sh')?.autoExecPolicy,
      'BLOCKED_UNTIL_OVERLAP_RESOLVED'
    );
    assert.equal(
      byPath.get('scripts/textbook-db/textbook-system-install.sh')?.autoExecPolicy,
      'PROHIBITED_BATCH_MANUAL_APPROVAL_ONLY'
    );
    assert.equal(
      byPath.get('deploy/provision-postgresql-databases.sh')?.databaseProviderRule,
      'SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY'
    );
    assert.ok(fs.existsSync(path.join(outDir, 'shell-script-inventory.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'shell-script-control-registry.tsv')));
    assert.ok(fs.existsSync(path.join(outDir, 'shell-script-control-summary.txt')));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

// =============================================================================
// Test 3 & 4: Detection of new script + blocking of unclassified script
// =============================================================================
test('Test 3 & 4: Newly introduced .sh script is detected and blocked by both governance CLI and CS-IIME', async () => {
  const fixtureDir = createIsolatedWorkspaceFixture();
  try {
    const rogueScript = path.join(fixtureDir, 'scripts/unapproved-new-script.sh');
    fs.writeFileSync(rogueScript, '#!/usr/bin/env bash\necho "unclassified"\n', 'utf8');

    const checkProc = spawnSync(
      'bash',
      [
        path.join(fixtureDir, 'scripts/governance/shell-script-governance.sh'),
        'check',
        '--repo-root',
        fixtureDir,
        '--baseline',
        path.join(fixtureDir, 'scripts/governance/reviewed-script-baseline.json')
      ],
      { encoding: 'utf8' }
    );
    assert.equal(checkProc.status, 2, 'Unclassified script must fail governance check with exit code 2');
    assert.match(checkProc.stderr, /unclassified shell script/i);

    const ledger = new InMemoryCsIimeLedgerStore();
    const governance = new ShellScriptGovernanceService({
      workspaceRoot: fixtureDir,
      ledger
    });

    const inv = governance.inspectInventory();
    assert.deepEqual(inv.unclassifiedScripts, ['scripts/unapproved-new-script.sh']);

    const { decision } = await governance.evaluateExecutionEligibility({
      scriptPath: 'scripts/unapproved-new-script.sh',
      operation: 'verify',
      targetEnvironment: 'staging',
      executionIdentity: 'cloudbuild-verification-sa',
      requestedBy: 'admin@curriculumserver.test',
      targetProjectId: 'curious-subject-477114-e4',
      targetResourceScope: 'project:curious-subject-477114-e4'
    });

    assert.equal(decision.eligible, false);
    assert.equal(decision.code, 'SCRIPT_UNCLASSIFIED_BLOCKED');
    assert.match(decision.reasons[0], /BLOCKED — UNCLASSIFIED/);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

// =============================================================================
// Test 5: Detection of modified script content (SHA-256 drift)
// =============================================================================
test('Test 5: Modified script content triggers SHA-256 drift detection in governance CLI and CS-IIME', async () => {
  const fixtureDir = createIsolatedWorkspaceFixture();
  try {
    const target = path.join(fixtureDir, 'scripts/verify-cloud-run-jobs.sh');
    fs.appendFileSync(target, '\n# unauthorized tampering line\n', 'utf8');

    const checkProc = spawnSync(
      'bash',
      [
        path.join(fixtureDir, 'scripts/governance/shell-script-governance.sh'),
        'check',
        '--repo-root',
        fixtureDir,
        '--baseline',
        path.join(fixtureDir, 'scripts/governance/reviewed-script-baseline.json')
      ],
      { encoding: 'utf8' }
    );
    assert.equal(checkProc.status, 2, 'Modified script must fail baseline drift check with exit code 2');
    assert.match(checkProc.stdout, /MODIFIED: scripts\/verify-cloud-run-jobs\.sh/);

    const governance = new ShellScriptGovernanceService({ workspaceRoot: fixtureDir });
    const inv = governance.inspectInventory();
    assert.equal(inv.driftedScripts.length, 1);
    assert.equal(inv.driftedScripts[0].path, 'scripts/verify-cloud-run-jobs.sh');

    const { decision } = await governance.evaluateExecutionEligibility({
      scriptPath: 'scripts/verify-cloud-run-jobs.sh',
      operation: 'verify',
      targetEnvironment: 'staging',
      executionIdentity: 'cloudbuild-verification-sa',
      requestedBy: 'admin@curriculumserver.test',
      targetProjectId: 'curious-subject-477114-e4',
      targetResourceScope: 'project:curious-subject-477114-e4'
    });

    assert.equal(decision.eligible, false);
    assert.equal(decision.code, 'SCRIPT_CONTENT_DRIFT_DETECTED');
    assert.notEqual(decision.liveSha256, decision.baselineSha256);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

// =============================================================================
// Test 6: Rejection of unauthorized execution requests & safeguards
// =============================================================================
test('Test 6: CS-IIME rejects unauthorized identities, batch paths, overlap-blocked scripts, Cloud SQL without approval, missing adopt-before-create, and mutating tenant-db without approval', async () => {
  const governance = new ShellScriptGovernanceService({ workspaceRoot: REPO_ROOT });
  const readyCfipre = {
    assessmentId: 'cfipre_test_ready_01',
    featureId: 'school_administration',
    tenantId: PLATFORM_ADMIN_PRINCIPAL.tenantId,
    ready: true,
    status: 'READY',
    blockingReasons: [],
    evaluatedAt: new Date().toISOString()
  };

  // 6a. Batch/wildcard script path rejected
  const batchRes = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/*.sh',
    operation: 'verify',
    targetEnvironment: 'staging',
    executionIdentity: 'cloudbuild-verification-sa',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'all'
  });
  assert.equal(batchRes.decision.eligible, false);
  assert.equal(batchRes.decision.code, 'INVALID_OR_BATCH_SCRIPT_PATH');

  // 6b. Forbidden legacy runtime SA rejected
  const forbiddenSaRes = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/verify-cloud-run-jobs.sh',
    operation: 'verify',
    targetEnvironment: 'staging',
    executionIdentity: 'vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'cloud-run-jobs'
  });
  assert.equal(forbiddenSaRes.decision.eligible, false);
  assert.equal(forbiddenSaRes.decision.code, 'UNAUTHORIZED_EXECUTION_IDENTITY');

  // 6c. Overlap-blocked script rejected
  const overlapRes = await governance.evaluateExecutionEligibility({
    scriptPath: 'deploy/deploy-central-curriculum-textbook-databases.sh',
    operation: 'dry_run',
    targetEnvironment: 'staging',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'db:central_curriculum',
    databaseProvider: 'supabase_postgres'
  });
  assert.equal(overlapRes.decision.eligible, false);
  assert.equal(overlapRes.decision.code, 'SCRIPT_OVERLAP_CONFLICT_BLOCKED');

  // 6d. Composite batch textbook-system-install.sh prohibited
  const compositeRes = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/textbook-db/textbook-system-install.sh',
    operation: 'apply',
    targetEnvironment: 'staging',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'db:central_textbooks',
    databaseProvider: 'supabase_postgres'
  });
  assert.equal(compositeRes.decision.eligible, false);
  assert.equal(compositeRes.decision.code, 'SCRIPT_COMPOSITE_BATCH_PROHIBITED');

  // 6e. scripts/provision-tenant-db.sh non-dry-run mutating apply rejected without migration approval
  const tenantMutateRes = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/provision-tenant-db.sh',
    operation: 'apply',
    targetEnvironment: 'production',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'tenant:school-123',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    cfipreReadiness: readyCfipre
  });
  assert.equal(tenantMutateRes.decision.eligible, false);
  assert.equal(tenantMutateRes.decision.code, 'TENANT_DB_MUTATING_APPROVAL_REQUIRED');

  // 6f. Cloud SQL dedicated execution blocked when no dedicated approval exists (Supabase default)
  const cloudSqlRes = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/provision-sirat-auth.sh',
    operation: 'dry_run',
    targetEnvironment: 'staging',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'tenant:school-123',
    databaseProvider: 'gcp_cloudsql_dedicated',
    cfipreReadiness: readyCfipre
  });
  assert.equal(cloudSqlRes.decision.eligible, false);
  assert.equal(cloudSqlRes.decision.code, 'APPROVAL_ENFORCEMENT_FAILED');

  // 6g. Mutating DB operation without separate migration credentials rejected
  const noSepCredsRes = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/run-migrations.sh',
    operation: 'migrate',
    targetEnvironment: 'production',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'db:production',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: false,
    adoptBeforeCreateVerified: true
  });
  assert.equal(noSepCredsRes.decision.eligible, false);
  assert.equal(noSepCredsRes.decision.code, 'SEPARATE_MIGRATION_CREDENTIALS_REQUIRED');

  // 6h. provision-central-storage.sh dry_run rejected until script remediation adds --dry-run
  const storageDryRunRes = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/provision-central-storage.sh',
    operation: 'dry_run',
    targetEnvironment: 'staging',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'bucket:curriculum-central-media',
    databaseProvider: 'none',
    cfipreReadiness: readyCfipre
  });
  assert.equal(storageDryRunRes.decision.eligible, false);
  assert.equal(storageDryRunRes.decision.code, 'SCRIPT_DRY_RUN_UNSUPPORTED_REMEDIATION_REQUIRED');
});

// =============================================================================
// Test 7: Approval enforcement for sensitive operations
// =============================================================================
test('Test 7: Approval enforcement validates active status, expiry, exact SHA-256 binding, adopt-before-create, and DB provider', async () => {
  let fakeNow = Date.parse('2026-12-15T00:00:00Z');
  const dispatcher = new DryRunCloudBuildScriptDispatcher();
  const governance = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    dispatcher,
    now: () => fakeNow
  });

  const manifest = governance.loadBaselineManifest();
  const runMigrationsRecord = manifest.scripts.find((s) => s.path === 'scripts/run-migrations.sh');
  assert.ok(runMigrationsRecord);

  // Register a valid content-hash-bound approval
  governance.registerReviewedApproval({
    approvalRef: 'PIAM-MIG-2026-001',
    scriptPath: 'scripts/run-migrations.sh',
    approvedSha256: runMigrationsRecord.sha256,
    approvedCommitSha: 'abcdef0123456789abcdef0123456789abcdef01',
    approvedOperations: ['migrate'],
    allowedEnvironments: ['production'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'db:supabase-shared-prod',
    approvedBy: 'lead-platform-architect@curriculumserver.test',
    expiresAt: '2026-12-15T06:00:00Z',
    piamApprovalId: 'piam-9981',
    adoptBeforeCreateVerified: true
  });

  // 7a. Missing adoptBeforeCreateVerified on request fails even with approval
  const missingAdopt = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/run-migrations.sh',
    operation: 'migrate',
    targetEnvironment: 'production',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'db:supabase-shared-prod',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: false,
    approvalRef: 'PIAM-MIG-2026-001',
    commitSha: 'abcdef0123456789abcdef0123456789abcdef01'
  });
  assert.equal(missingAdopt.decision.eligible, false);
  assert.equal(missingAdopt.decision.code, 'ADOPT_BEFORE_CREATE_VERIFICATION_REQUIRED');

  // 7b. Valid approval + adopt-before-create + separate migration credentials succeeds and dispatches single-script Cloud Build request
  const submitted = await governance.submitControlledCloudBuildExecution({
    scriptPath: 'scripts/run-migrations.sh',
    operation: 'migrate',
    targetEnvironment: 'production',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'db:supabase-shared-prod',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    approvalRef: 'PIAM-MIG-2026-001',
    commitSha: 'abcdef0123456789abcdef0123456789abcdef01'
  });
  assert.equal(submitted.decision.eligible, true);
  assert.equal(submitted.decision.approvalVerified, true);
  assert.equal(submitted.submission.accepted, true);
  assert.equal(submitted.submission.request.scriptPath, 'scripts/run-migrations.sh');
  assert.equal(submitted.submission.request.scriptSha256, runMigrationsRecord.sha256);
  assert.equal(submitted.submission.request.executionControlPlane, 'GOOGLE_CLOUD_BUILD');
  assert.equal(dispatcher.submittedRequests.length, 1);

  // 7c. Expired approval rejected
  fakeNow = Date.parse('2026-12-15T07:00:00Z');
  const expired = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/run-migrations.sh',
    operation: 'migrate',
    targetEnvironment: 'production',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'db:supabase-shared-prod',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    approvalRef: 'PIAM-MIG-2026-001',
    commitSha: 'abcdef0123456789abcdef0123456789abcdef01'
  });
  assert.equal(expired.decision.eligible, false);
  assert.match(expired.decision.reasons[0], /expired/i);

  // 7d. Hash-mismatched approval rejected
  fakeNow = Date.parse('2026-12-15T01:00:00Z');
  governance.registerReviewedApproval({
    approvalRef: 'PIAM-STALE-HASH',
    scriptPath: 'scripts/run-migrations.sh',
    approvedSha256: '0'.repeat(64),
    approvedCommitSha: null,
    approvedOperations: ['migrate'],
    allowedEnvironments: ['production'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'db:supabase-shared-prod',
    approvedBy: 'lead-platform-architect@curriculumserver.test',
    expiresAt: '2026-12-15T06:00:00Z',
    piamApprovalId: 'piam-9982',
    adoptBeforeCreateVerified: true
  });
  const staleHash = await governance.evaluateExecutionEligibility({
    scriptPath: 'scripts/run-migrations.sh',
    operation: 'migrate',
    targetEnvironment: 'production',
    executionIdentity: 'curriculum-migration-worker',
    requestedBy: 'admin@curriculumserver.test',
    targetProjectId: 'curious-subject-477114-e4',
    targetResourceScope: 'db:supabase-shared-prod',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    approvalRef: 'PIAM-STALE-HASH'
  });
  assert.equal(staleHash.decision.eligible, false);
  assert.match(staleHash.decision.reasons[0], /does not match live script SHA-256/i);
});

// =============================================================================
// Test 8: Cloud Build governance & controlled execution configs
// =============================================================================
test('Test 8: Cloud Build configs enforce PR/scheduled audit, fail-closed single-script controlled execution, and exclusive Cloud Build control plane', () => {
  const rootCb = fs.readFileSync(path.join(REPO_ROOT, 'cloudbuild.yaml'), 'utf8');
  const auditCb = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml'),
    'utf8'
  );
  const execCb = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml'),
    'utf8'
  );
  const triggersSpec = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/shell-script-governance-triggers.yaml'),
    'utf8'
  );

  // Main cloudbuild.yaml runs governance baseline gate
  assert.match(rootCb, /scripts\/governance\/shell-script-governance\.sh check/);
  assert.match(rootCb, /reviewed-script-baseline\.json/);
  assert.doesNotMatch(rootCb, /:latest\b/);

  // Audit Cloud Build config runs both audit & check and verifies non-allowlist invariant
  assert.match(auditCb, /SHELL_SCRIPT_GOVERNANCE_AUDIT/);
  assert.match(auditCb, /isExecutionAllowList !== false/);
  assert.match(auditCb, /executionControlPlane:\s*'GOOGLE_CLOUD_BUILD'/);

  // Controlled execution Cloud Build config fails closed with UNSET defaults & SHA-256 verification
  assert.match(execCb, /_SCRIPT_PATH:\s*UNSET/);
  assert.match(execCb, /_SCRIPT_SHA256:\s*UNSET/);
  assert.match(execCb, /_CSIIME_DECISION_ID:\s*UNSET/);
  assert.match(execCb, /_EXECUTE_LIVE:\s*"false"/);
  assert.match(execCb, /_DB_PROVIDER:\s*supabase_postgres/);
  assert.match(execCb, /INVALID_OR_BATCH_SCRIPT_PATH/);
  assert.match(execCb, /SCRIPT_HASH_MISMATCH/);
  assert.match(execCb, /FORBIDDEN_EXECUTION_IDENTITY/);
  assert.match(execCb, /ADOPT_BEFORE_CREATE_REQUIRED/);
  assert.match(execCb, /CLOUDSQL_DEDICATED_APPROVAL_REQUIRED/);
  assert.match(execCb, /SHELL_SCRIPT_EXECUTION_AUDIT_RECORD/);

  // Triggers spec defines PR gate, daily scheduled audit, and approval-gated single-script execution
  assert.match(triggersSpec, /name:\s*shell-script-governance-pr-gate/);
  assert.match(triggersSpec, /name:\s*shell-script-governance-scheduled-audit/);
  assert.match(triggersSpec, /cron:\s*"0 3 \* \* \*"/);
  assert.match(triggersSpec, /name:\s*shell-script-controlled-execution/);
  assert.match(triggersSpec, /approvalRequired:\s*true/);
  assert.match(triggersSpec, /executionControlPlane:\s*GOOGLE_CLOUD_BUILD/);
});

// =============================================================================
// Test 9: CS-IIME REST API route integration & auth enforcement
// =============================================================================
test('Test 9: CS-IIME governance API enforces platform-admin auth, inspects inventory, validates eligibility, and submits Cloud Build requests', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const dispatcher = new DryRunCloudBuildScriptDispatcher();
  const governance = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    ledger,
    dispatcher
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiime',
    createCsIimeRouter({
      shellScriptGovernance: governance,
      resolveCaller: (req) => {
        const role = String(req.headers['x-test-role'] || '');
        if (!role) return { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
        return {
          authenticated: true,
          userId: 'test-user',
          role,
          isPlatformAdmin: role === 'super_admin',
          principal: role === 'super_admin' ? PLATFORM_ADMIN_PRINCIPAL : undefined
        };
      }
    })
  );

  const srv = await startTestServer(app);
  try {
    // Unauthenticated rejected (401)
    const unauth = await fetch(`${srv.baseUrl}/api/v1/csiime/scripts/governance/inventory`);
    assert.equal(unauth.status, 401);

    // Ordinary school user rejected (403)
    const schoolUser = await fetch(`${srv.baseUrl}/api/v1/csiime/scripts/governance/inventory`, {
      headers: { 'x-test-role': 'school_admin' }
    });
    assert.equal(schoolUser.status, 403);

    // Platform admin inventory inspection succeeds
    const invRes = await fetch(`${srv.baseUrl}/api/v1/csiime/scripts/governance/inventory`, {
      headers: { 'x-test-role': 'super_admin' }
    });
    assert.equal(invRes.status, 200);
    const invBody = (await invRes.json()) as {
      success: boolean;
      inventory: { totalScripts: number; unclassifiedScripts: string[]; isExecutionAllowList: boolean };
    };
    assert.equal(invBody.success, true);
    assert.equal(invBody.inventory.totalScripts, 24);
    assert.equal(invBody.inventory.unclassifiedScripts.length, 0);
    assert.equal(invBody.inventory.isExecutionAllowList, false);

    // Read-only verification script controlled Cloud Build submission succeeds (202)
    const cbRes = await fetch(`${srv.baseUrl}/api/v1/csiime/scripts/governance/cloudbuild-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-role': 'super_admin'
      },
      body: JSON.stringify({
        scriptPath: 'scripts/verify-csiime-governed-readiness.sh',
        operation: 'verify',
        targetEnvironment: 'production',
        executionIdentity: 'cloudbuild-verification-sa',
        targetResourceScope: 'project:curious-subject-477114-e4',
        databaseProvider: 'none'
      })
    });
    assert.equal(cbRes.status, 202);
    const cbBody = (await cbRes.json()) as {
      success: boolean;
      decision: { eligible: boolean };
      submission: { accepted: boolean; cloudBuildId: string };
    };
    assert.equal(cbBody.success, true);
    assert.equal(cbBody.decision.eligible, true);
    assert.equal(cbBody.submission.accepted, true);
    assert.equal(dispatcher.submittedRequests.length, 1);

    // Evidence endpoint returns recorded audit trail
    const evRes = await fetch(`${srv.baseUrl}/api/v1/csiime/scripts/governance/evidence`, {
      headers: { 'x-test-role': 'super_admin' }
    });
    assert.equal(evRes.status, 200);
    const evBody = (await evRes.json()) as { success: boolean; evidence: unknown[] };
    assert.ok(evBody.evidence.length >= 2);
  } finally {
    await srv.close();
  }
});

// =============================================================================
// Test 10 & 11: Provisioning Orchestrator + CFIPRE Readiness Integration
// =============================================================================
test('Test 10 & 11: Provisioning Orchestrator enforces CFIPRE readiness, delegates to CS-IIME + Cloud Build, and cannot self-approve', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const dispatcher = new DryRunCloudBuildScriptDispatcher();
  const governance = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    ledger,
    dispatcher
  });

  // 11a. CFIPRE reports NOT READY -> Orchestrator blocks BEFORE reaching Cloud Build
  const notReadyOrchestrator = new FeatureProvisioningOrchestrator(
    {} as DatabasePool,
    process.env,
    {
      shellScriptGovernance: governance,
      cfipreReadinessEvaluator: async ({ descriptor, tenantId }) => ({
        assessmentId: 'cfipre_blocked_001',
        featureId: descriptor.cfipreFeatureId,
        tenantId,
        ready: false,
        status: 'BLOCKED',
        blockingReasons: ['MISSING_MIGRATION: required migration 039 not verified'],
        evaluatedAt: new Date().toISOString()
      })
    }
  );

  await assert.rejects(
    () =>
      notReadyOrchestrator.requestGovernedScriptExecution(PLATFORM_ADMIN_PRINCIPAL, {
        operationKey: 'cf_hr_provisioning',
        operation: 'dry_run',
        targetEnvironment: 'staging',
        targetResourceScope: 'tenant:school-abc'
      }),
    (err: unknown) => {
      assert.ok(err instanceof ProvisioningOrchestrationError);
      assert.equal(err.code, 'BLOCKED');
      assert.equal(err.httpStatus, 422);
      assert.match(err.message, /CFIPRE readiness check blocked/i);
      return true;
    }
  );
  assert.equal(dispatcher.submittedRequests.length, 0, 'Cloud Build must never be invoked when CFIPRE is not ready');

  // 10a. CFIPRE reports READY -> dry_run for SIRAT auth, CF-HR, and tenant DB readiness succeeds via CS-IIME -> Cloud Build
  const readyOrchestrator = new FeatureProvisioningOrchestrator(
    {} as DatabasePool,
    process.env,
    {
      shellScriptGovernance: governance,
      cfipreReadinessEvaluator: async ({ descriptor, tenantId }) => ({
        assessmentId: `cfipre_ready_${descriptor.operationKey}`,
        featureId: descriptor.cfipreFeatureId,
        tenantId,
        ready: true,
        status: 'READY',
        blockingReasons: [],
        evaluatedAt: new Date().toISOString()
      })
    }
  );

  for (const opKey of ['sirat_auth_provisioning', 'cf_hr_provisioning', 'tenant_db_readiness'] as const) {
    const res = await readyOrchestrator.requestGovernedScriptExecution(PLATFORM_ADMIN_PRINCIPAL, {
      operationKey: opKey,
      operation: 'dry_run',
      targetEnvironment: 'staging',
      targetResourceScope: `tenant:${opKey}`,
      databaseProvider: 'supabase_postgres'
    });
    assert.equal(res.cfipreReadiness.ready, true);
    assert.equal(res.decision.eligible, true);
    assert.ok(res.submission?.accepted);
    assert.equal(res.submission?.request.executionControlPlane, 'GOOGLE_CLOUD_BUILD');
  }
  assert.equal(dispatcher.submittedRequests.length, 3);

  // 10b. Orchestrator CANNOT self-approve a mutating textbook DB provisioning or central storage apply!
  await assert.rejects(
    () =>
      readyOrchestrator.requestGovernedScriptExecution(PLATFORM_ADMIN_PRINCIPAL, {
        operationKey: 'textbook_db_provisioning',
        operation: 'apply',
        targetEnvironment: 'production',
        targetResourceScope: 'db:central_textbooks',
        databaseProvider: 'supabase_postgres',
        usesSeparateMigrationCredentials: true,
        adoptBeforeCreateVerified: true
      }),
    (err: unknown) => {
      assert.ok(err instanceof ProvisioningOrchestrationError);
      assert.equal(err.code, 'APPROVAL_REQUIRED');
      assert.equal(err.httpStatus, 403);
      return true;
    }
  );

  // 10c. Once human/CS-IIME approval IS registered for central storage apply, Orchestrator succeeds cleanly
  const manifest = governance.loadBaselineManifest();
  const storageRecord = manifest.scripts.find((s) => s.path === 'scripts/provision-central-storage.sh');
  assert.ok(storageRecord);
  governance.registerReviewedApproval({
    approvalRef: 'PIAM-STORAGE-2026-01',
    scriptPath: 'scripts/provision-central-storage.sh',
    approvedSha256: storageRecord.sha256,
    approvedCommitSha: null,
    approvedOperations: ['apply'],
    allowedEnvironments: ['staging'],
    allowedExecutionIdentity: 'curriculum-infra-provisioner',
    allowedDatabaseProvider: 'none',
    approvedTargetScope: 'bucket:curriculum-central-media-staging',
    approvedBy: 'platform-architect@curriculumserver.test',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    piamApprovalId: 'piam-storage-77',
    adoptBeforeCreateVerified: true
  });

  const storageRes = await readyOrchestrator.requestGovernedScriptExecution(PLATFORM_ADMIN_PRINCIPAL, {
    operationKey: 'central_storage_provisioning',
    operation: 'apply',
    targetEnvironment: 'staging',
    targetResourceScope: 'bucket:curriculum-central-media-staging',
    adoptBeforeCreateVerified: true,
    approvalRef: 'PIAM-STORAGE-2026-01'
  });
  assert.equal(storageRes.decision.eligible, true);
  assert.equal(storageRes.submission?.accepted, true);
  assert.equal(storageRes.submission?.request.scriptPath, 'scripts/provision-central-storage.sh');
});

// =============================================================================
// Test 12: Section 12 Audit & Execution Evidence + Tamper-Evident Ledger Chain
// =============================================================================
test('Test 12: Complete Section 12 execution evidence fields and tamper-evident CS-IIME audit chain are recorded', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const dispatcher = new DryRunCloudBuildScriptDispatcher();
  const governance = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    ledger,
    dispatcher
  });

  const result = await governance.submitControlledCloudBuildExecution(
    {
      scriptPath: 'scripts/verify-gcp-domain-separation.sh',
      operation: 'verify',
      targetEnvironment: 'production',
      executionIdentity: 'cloudbuild-verification-sa',
      requestedBy: 'platform-admin@curriculumserver.test',
      requestingWorkflow: 'scheduled_readiness_audit',
      targetProjectId: 'curious-subject-477114-e4',
      targetRegion: 'europe-west1',
      targetResourceScope: 'domains:curriculumserver.com,curriculumflow.com',
      databaseProvider: 'none',
      commitSha: '1234567890abcdef1234567890abcdef12345678'
    },
    PLATFORM_ADMIN_PRINCIPAL
  );

  const ev = result.evidence;
  assert.ok(ev.evidenceId);
  assert.ok(ev.timestamp);
  assert.equal(ev.scriptPath, 'scripts/verify-gcp-domain-separation.sh');
  assert.match(ev.scriptSha256 ?? '', /^[a-f0-9]{64}$/);
  assert.equal(ev.commitSha, '1234567890abcdef1234567890abcdef12345678');
  assert.equal(ev.classification, 'READ_ONLY_VERIFICATION');
  assert.equal(ev.risk, 'LOW');
  assert.equal(ev.requestingWorkflowOrUser, 'scheduled_readiness_audit:platform-admin@curriculumserver.test');
  assert.equal(ev.approvalReference, null);
  assert.equal(ev.executionIdentity, 'cloudbuild-verification-sa');
  assert.ok(ev.cloudBuildId && ev.cloudBuildId.startsWith('cb_governed_'));
  assert.equal(ev.targetEnvironment, 'production');
  assert.equal(ev.targetResourceScope, 'domains:curriculumserver.com,curriculumflow.com');
  assert.equal(ev.outcome, 'SUBMITTED');
  assert.equal(ev.verificationStatus, 'PENDING_CLOUD_BUILD_EXECUTION');

  // Verify tamper-evident CS-IIME audit chain
  const auditEvents = await ledger.listAuditEvents({});
  assert.ok(auditEvents.length >= 2, 'Expected eligibility and submission audit events in CS-IIME ledger');
  const chain = await ledger.verifyAuditChain();
  assert.equal(chain.valid, true, 'CS-IIME audit hash chain must verify cleanly');
});
