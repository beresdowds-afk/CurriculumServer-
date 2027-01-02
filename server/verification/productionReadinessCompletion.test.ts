/**
 * Curriculum Server — Production Readiness Completion, Substitution Security & Gate Test Suite
 *
 * SCOPE: REPOSITORY_MOCKED_AND_STATIC_ACCEPTANCE (zero live GCP mutations, zero live API calls).
 * Verifies:
 *   1. All 21 Cloud Build substitution keys bound fail-closed (syntactically safe but semantically
 *      unauthorized values, unauthorized optional key smuggling, missing mandatory keys, 0 API calls).
 *   2. Cloud Build monitoring resilience (TIMEOUT, CANCELLED, STATUS_UNKNOWN, transient errors,
 *      and invariant infrastructureVerified === false).
 *   3. Canonical Migration Registry v2026.12.20-m090 (001–090 contiguous, 0 disk drift, SCME/central isolation).
 *   4. Shell Script Governance atomic concurrent single-use approval replay protection (`Promise.all`).
 *   5. 15-Step Cloud Build Connectivity Suite strict separation (mocked vs BLOCKED_LIVE_AUTHORIZATION).
 *   6. Machine-enforced non-bypassable Production Readiness Gate + read-only/private operator scripts.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CANONICAL_MIGRATION_REGISTRY,
  CANONICAL_MIGRATION_REGISTRY_VERSION,
  generateF0ToF15MigrationCoverageReport,
  resolveCanonicalMigrationClosure
} from '../cfipre/canonicalMigrationRegistry';
import type { CloudBuildApiClient, CloudBuildExecutionStatusSnapshot } from '../csiime/cloudBuildExecutionAdapter';
import { runCloudBuildConnectivitySuite } from '../csiime/cloudBuildConnectivitySuite';
import {
  ALLOWED_GOVERNED_SUBSTITUTION_KEYS,
  CloudBuildSubmissionError,
  GoogleCloudBuildSubmissionAdapter,
  MANDATORY_GOVERNED_SUBSTITUTION_KEYS,
  type GovernedCloudBuildSubmissionInput
} from '../csiime/cloudBuildSubmissionAdapter';
import { InMemoryCsIimeLedgerStore } from '../csiime/ledgerRepository';
import {
  ShellScriptGovernanceError,
  ShellScriptGovernanceService,
  type CloudBuildScriptDispatcher
} from '../csiime/shellScriptGovernanceService';
import {
  auditPublicInternalPromptArtifacts,
  evaluateProductionReadinessGate
} from './productionReadinessGate';
import { runReadOnlyGcpVerification } from '../../scripts/gcp-acceptance/verify-live-gcp-readonly';
import {
  runPrivateBackendConnectivityProbe,
  validateInternalServiceProbeTarget
} from '../../scripts/gcp-acceptance/verify-private-backend-connectivity';

const REPO_ROOT = process.cwd();
const PROJECT_ID = 'curious-subject-477114-e4';
const REGION = 'europe-west1';
const REPO_SLUG = 'beresdowds-afk/CurriculumServer-';
const COMMIT_SHA = 'c0ffee1234567890abcdef1234567890abcdef12';
const CONTRACT_HASH = 'a'.repeat(64);
const PLAN_HASH = 'b'.repeat(64);
const SCRIPT_HASH = 'c'.repeat(64);

function createSpyCloudBuildClient(buildStatus: CloudBuildExecutionStatusSnapshot['status'] = 'SUCCESS') {
  let apiCalls = 0;
  let capturedSubstitutions: Record<string, string> | null = null;
  const client: CloudBuildApiClient = {
    async getTriggerProtection(req) {
      apiCalls += 1;
      return {
        name: req.triggerName,
        triggerName: req.triggerName,
        triggerId: `trig_${req.triggerName}`,
        disabled: false,
        filename: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
        approvalConfig: { approvalRequired: true }
      };
    },
    async runTrigger(req) {
      apiCalls += 1;
      capturedSubstitutions = { ...req.substitutions };
      return {
        accepted: true,
        operationName: `projects/${req.projectId}/locations/${req.region}/operations/op_1`,
        cloudBuildBuildId: 'cb_spy_001',
        cloudBuildLogUrl: 'https://console.cloud.google.com/cloud-build/builds/cb_spy_001',
        submittedAt: new Date().toISOString()
      };
    },
    async getBuild(req) {
      apiCalls += 1;
      return {
        buildId: req.buildId,
        projectId: req.projectId,
        region: req.region,
        status: buildStatus,
        logUrl: `https://console.cloud.google.com/cloud-build/builds/${req.buildId}`,
        serviceAccount: `curriculum-script-executor@${PROJECT_ID}.iam.gserviceaccount.com`,
        startTime: new Date().toISOString(),
        finishTime: buildStatus === 'WORKING' || buildStatus === 'QUEUED' ? null : new Date().toISOString(),
        statusDetail: null
      };
    }
  };
  return {
    client,
    getApiCalls: () => apiCalls,
    getCapturedSubstitutions: () => capturedSubstitutions
  };
}

// =============================================================================
// 1. All 21 Cloud Build Substitution Keys — Negative & Positive Binding Tests
// =============================================================================
test('Phase 1.1: Cloud Build submission enforces all 21 substitution keys fail-closed with zero API calls on any mismatch', async () => {
  assert.equal(ALLOWED_GOVERNED_SUBSTITUTION_KEYS.size, 21);
  assert.equal(MANDATORY_GOVERNED_SUBSTITUTION_KEYS.length, 15);

  const validSubstitutions: Record<string, string> = {
    _PROJECT_ID: PROJECT_ID,
    _REGION: REGION,
    _EXECUTION_ID: 'exec_phase1_001',
    _CSIIME_DECISION_ID: 'dec_phase1_001',
    _PIAM_AUTHORIZATION_ID: 'piam_auth_001',
    _APPROVAL_REF: 'APR-PHASE1-001',
    _REPOSITORY: REPO_SLUG,
    _EXPECTED_COMMIT_SHA: COMMIT_SHA,
    _EXECUTION_CONTRACT_SHA256: CONTRACT_HASH,
    _EXECUTION_MODE: 'LIVE_EXECUTION',
    _TARGET_ENV: 'staging',
    _TARGET_SCOPE: 'tenant:school-alpha',
    _EXECUTION_IDENTITY: `curriculum-script-executor@${PROJECT_ID}.iam.gserviceaccount.com`,
    _EXECUTE_LIVE: 'true',
    _OPERATION: 'apply',
    _SCRIPT_PATH: 'scripts/provision-tenant-db.sh',
    _SCRIPT_SHA256: SCRIPT_HASH,
    _DB_PROVIDER: 'supabase_postgres',
    _ADOPT_BEFORE_CREATE_VERIFIED: 'true',
    _INFRASTRUCTURE_PLAN_SHA256: PLAN_HASH,
    _CAPABILITY_ID: 'gcp.storage.bucket.manage'
  };

  const baseInput: GovernedCloudBuildSubmissionInput = {
    executionId: 'exec_phase1_001',
    operatingMode: 'LIVE_EXECUTION',
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    triggerName: 'shell-script-controlled-execution',
    buildConfigPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
    buildServiceAccount: `curriculum-script-executor@${PROJECT_ID}.iam.gserviceaccount.com`,
    repository: REPO_SLUG,
    commitSha: COMMIT_SHA,
    scriptPath: 'scripts/provision-tenant-db.sh',
    scriptSha256: SCRIPT_HASH,
    expectedScriptSha256: SCRIPT_HASH,
    csiimeDecisionId: 'dec_phase1_001',
    piamAuthorizationId: 'piam_auth_001',
    approvalRequired: true,
    approvalRef: 'APR-PHASE1-001',
    executionContractHash: CONTRACT_HASH,
    targetEnvironment: 'staging',
    targetResourceScope: 'tenant:school-alpha',
    operation: 'apply',
    databaseProvider: 'supabase_postgres',
    adoptBeforeCreateVerified: true,
    infrastructurePlanHash: PLAN_HASH,
    capabilityId: 'gcp.storage.bucket.manage',
    requireExplicitMandatorySubstitutions: true,
    substitutions: validSubstitutions,
    requestedBy: 'operator@curriculumserver.test'
  };

  // Every single one of the 21 keys receives a syntactically safe but semantically unauthorized value
  const semanticTamperCases: readonly [string, string][] = [
    ['_PROJECT_ID', 'other-valid-project-123'],
    ['_REGION', 'us-central1'],
    ['_EXECUTION_ID', 'exec_forged_999'],
    ['_CSIIME_DECISION_ID', 'dec_forged_999'],
    ['_PIAM_AUTHORIZATION_ID', 'piam_forged_999'],
    ['_APPROVAL_REF', 'APR-OTHER-999'],
    ['_REPOSITORY', 'evil-org/CurriculumServer-'],
    ['_EXPECTED_COMMIT_SHA', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'],
    ['_EXECUTION_CONTRACT_SHA256', 'f'.repeat(64)],
    ['_EXECUTION_MODE', 'VALIDATION'],
    ['_TARGET_ENV', 'production'],
    ['_TARGET_SCOPE', 'tenant:school-beta'],
    ['_EXECUTION_IDENTITY', `curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`],
    ['_EXECUTE_LIVE', 'false'],
    ['_OPERATION', 'migrate'],
    ['_SCRIPT_PATH', 'scripts/run-migrations.sh'],
    ['_SCRIPT_SHA256', 'd'.repeat(64)],
    ['_DB_PROVIDER', 'gcp_cloudsql_dedicated'],
    ['_ADOPT_BEFORE_CREATE_VERIFIED', 'false'],
    ['_INFRASTRUCTURE_PLAN_SHA256', 'e'.repeat(64)],
    ['_CAPABILITY_ID', 'gcp.iam.binding.manage']
  ];
  assert.equal(semanticTamperCases.length, 21);

  for (const [key, safeButUnauthorizedVal] of semanticTamperCases) {
    const spy = createSpyCloudBuildClient();
    const adapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: spy.client });
    await assert.rejects(
      () =>
        adapter.submitGovernedBuild({
          ...baseInput,
          substitutions: {
            ...validSubstitutions,
            [key]: safeButUnauthorizedVal
          }
        }),
      (err: unknown) =>
        err instanceof CloudBuildSubmissionError && err.code === 'UNEXPECTED_BUILD_SUBSTITUTION',
      `Expected UNEXPECTED_BUILD_SUBSTITUTION when tampering key ${key}`
    );
    assert.equal(spy.getApiCalls(), 0, `Cloud Build API must NOT be called when ${key} fails validation`);
  }

  // Smuggling an optional key when NOT authorized on the execution contract must also fail closed
  const smuggleSpy = createSpyCloudBuildClient();
  const smuggleAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: smuggleSpy.client });
  await assert.rejects(
    () =>
      smuggleAdapter.submitGovernedBuild({
        ...baseInput,
        databaseProvider: null,
        requireExplicitMandatorySubstitutions: false,
        substitutions: { _DB_PROVIDER: 'gcp_cloudsql_dedicated' }
      }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'UNEXPECTED_BUILD_SUBSTITUTION'
  );
  assert.equal(smuggleSpy.getApiCalls(), 0);

  // Missing mandatory key when requireExplicitMandatorySubstitutions=true fails closed
  const missingSpy = createSpyCloudBuildClient();
  const missingAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: missingSpy.client });
  const incompleteSubs = { ...validSubstitutions };
  delete incompleteSubs._OPERATION;
  await assert.rejects(
    () =>
      missingAdapter.submitGovernedBuild({
        ...baseInput,
        substitutions: incompleteSubs
      }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'UNEXPECTED_BUILD_SUBSTITUTION'
  );
  assert.equal(missingSpy.getApiCalls(), 0);

  // Unexpected substitution key fails closed
  const extraSpy = createSpyCloudBuildClient();
  const extraAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: extraSpy.client });
  await assert.rejects(
    () =>
      extraAdapter.submitGovernedBuild({
        ...baseInput,
        substitutions: { ...validSubstitutions, _UNAPPROVED_EXTRA: 'safe_value' }
      }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'UNEXPECTED_BUILD_SUBSTITUTION'
  );
  assert.equal(extraSpy.getApiCalls(), 0);

  // Positive control: all 21 authoritative keys pass and are forwarded identically
  const okSpy = createSpyCloudBuildClient();
  const okAdapter = new GoogleCloudBuildSubmissionAdapter({
    apiClient: okSpy.client,
    ledger: new InMemoryCsIimeLedgerStore()
  });
  const outcome = await okAdapter.submitGovernedBuild(baseInput);
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.milestone, 'SUBMISSION_SUCCEEDED');
  assert.deepEqual(okSpy.getCapturedSubstitutions(), validSubstitutions);
});

// =============================================================================
// 2. Cloud Build Monitoring Resilience
// =============================================================================
test('Phase 4.1: Cloud Build monitor handles SUCCESS, TIMEOUT, CANCELLED, STATUS_UNKNOWN and API errors without ever claiming infrastructureVerified', async () => {
  for (const [status, expectedMilestone, expectedTerminal, expectedTimedOut, expectedCancelled] of [
    ['SUCCESS', 'BUILD_SUCCEEDED', true, false, false],
    ['TIMEOUT', 'BUILD_FAILED', true, true, false],
    ['CANCELLED', 'BUILD_CANCELLED', true, false, true],
    ['STATUS_UNKNOWN', 'BUILD_QUEUED', false, false, false]
  ] as const) {
    const spy = createSpyCloudBuildClient(status);
    const adapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: spy.client });
    const res = await adapter.monitorBuild({
      executionId: 'exec_mon_1',
      projectId: PROJECT_ID,
      region: REGION,
      cloudBuildId: 'cb_mon_1'
    });
    assert.equal(res.milestone, expectedMilestone);
    assert.equal(res.terminal, expectedTerminal);
    assert.equal(res.timedOut, expectedTimedOut);
    assert.equal(res.cancelled, expectedCancelled);
    assert.equal(res.infrastructureVerified, false);
  }

  // Transient getBuild failure produces CLOUD_BUILD_MONITORING_UNAVAILABLE
  const failingClient: CloudBuildApiClient = {
    async getTriggerProtection() {
      throw new Error('unused');
    },
    async runTrigger() {
      throw new Error('unused');
    },
    async getBuild() {
      throw new Error('upstream 503 delayed response');
    }
  };
  const failAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: failingClient });
  await assert.rejects(
    () =>
      failAdapter.monitorBuild({
        executionId: 'exec_mon_err',
        projectId: PROJECT_ID,
        region: REGION,
        cloudBuildId: 'cb_mon_err'
      }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'CLOUD_BUILD_MONITORING_UNAVAILABLE'
  );
});

// =============================================================================
// 3. Migration Registry Consistency (registry-derived contiguous 001–N closure)
// =============================================================================
test('Phase 1.2: CANONICAL_MIGRATION_REGISTRY is contiguous 001–N, includes 110 & 119, matches disk, and isolates central SCME/textbook migrations', () => {
  const expectedCount = CANONICAL_MIGRATION_REGISTRY.length;
  assert.ok(expectedCount >= 119, `Expected >= 119 registered migrations, got ${expectedCount}`);
  assert.equal(
    CANONICAL_MIGRATION_REGISTRY_VERSION.endsWith(`-m${expectedCount}`),
    true,
    `Registry version ${CANONICAL_MIGRATION_REGISTRY_VERSION} must match -m${expectedCount}`
  );
  for (let i = 0; i < expectedCount; i += 1) {
    assert.equal(CANONICAL_MIGRATION_REGISTRY[i].version, i + 1);
  }
  assert.ok(
    CANONICAL_MIGRATION_REGISTRY.find((m) => m.version === 110 && m.filename === '110_tenant_safe_domain_lifecycle_hardening.sql'),
    'Migration 110 must be registered in sequence'
  );
  assert.ok(
    CANONICAL_MIGRATION_REGISTRY.find((m) => m.version === 119 && m.filename === '119_domain_lifecycle_schema_and_rls_reconciliation.sql'),
    'Forward-only corrective Migration 119 must be registered'
  );

  const report = generateF0ToF15MigrationCoverageReport(REPO_ROOT);
  assert.equal(report.registryVersion, CANONICAL_MIGRATION_REGISTRY_VERSION);
  assert.equal(report.totalDiskMigrations, expectedCount);
  assert.equal(report.totalRegistryMigrations, expectedCount);
  assert.equal(report.unregisteredDiskFiles.length, 0);
  assert.equal(report.missingRegistryFiles.length, 0);
  assert.equal(report.allValid, true);

  const schoolClosure = resolveCanonicalMigrationClosure({
    features: ['school_administration', 'curriculum_intelligence'],
    standaloneSchoolDatabaseOnly: true
  });
  assert.equal(schoolClosure.orderedMigrations.includes(75), false);
  assert.equal(schoolClosure.orderedMigrations.includes(78), false);
  assert.equal(schoolClosure.orderedMigrations.includes(80), false);
  const entry90 = CANONICAL_MIGRATION_REGISTRY.find((m) => m.version === 90);
  assert.ok(entry90);
  assert.equal(entry90.databaseTarget, 'control_plane_central_db');
  assert.equal(entry90.centralServices.includes('central_textbooks'), true);
  const entry91 = CANONICAL_MIGRATION_REGISTRY.find((m) => m.version === 91);
  assert.ok(entry91);
  assert.equal(entry91.centralServices.includes('central_curriculum'), true);
});

// =============================================================================
// 4. Shell Governance Atomic Concurrent Single-Use Approval Replay Protection
// =============================================================================
test('Phase 3.1: Shell Script Governance atomically blocks concurrent single-use approval replay (Promise.all)', async () => {
  let dispatches = 0;
  const slowDispatcher: CloudBuildScriptDispatcher = {
    async submit(request) {
      dispatches += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        accepted: true,
        cloudBuildId: `cb_concurrent_${dispatches}`,
        status: 'QUEUED',
        logUrl: 'https://console.cloud.google.com/cloud-build/builds/cb_concurrent_1',
        request
      };
    }
  };

  const svc = new ShellScriptGovernanceService({
    workspaceRoot: REPO_ROOT,
    dispatcher: slowDispatcher
  });
  const inv = svc.inspectInventory();
  const target = inv.records.find((r) => r.path === 'scripts/provision-tenant-db.sh');
  assert.ok(target, 'scripts/provision-tenant-db.sh must exist in baseline');

  // Automated/service-account approver rejected
  svc.registerReviewedApproval({
    approvalRef: 'APR-SA-REJECT',
    scriptPath: target.path,
    approvedSha256: target.sha256,
    approvedCommitSha: COMMIT_SHA,
    approvedOperations: ['apply'],
    allowedEnvironments: ['staging'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'tenant:school-concurrent',
    approvedBy: 'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    piamApprovalId: 'piam-sa-01',
    adoptBeforeCreateVerified: true
  });
  const saEval = await svc.evaluateExecutionEligibility({
    scriptPath: target.path,
    operation: 'apply',
    targetEnvironment: 'staging',
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResourceScope: 'tenant:school-concurrent',
    executionIdentity: 'curriculum-migration-worker',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    approvalRef: 'APR-SA-REJECT',
    commitSha: COMMIT_SHA,
    requestedBy: 'operator@curriculumserver.test',
    cfipreReadiness: {
      assessmentId: 'cfipre-1',
      ready: true,
      status: 'READY_FOR_PROVISIONING',
      evaluatedAt: new Date().toISOString(),
      blockingReasons: []
    }
  });
  assert.equal(saEval.decision.eligible, false);

  // Valid single-use human approval tested under concurrent Promise.all
  svc.registerReviewedApproval({
    approvalRef: 'APR-CONCURRENT-1',
    scriptPath: target.path,
    approvedSha256: target.sha256,
    approvedCommitSha: COMMIT_SHA,
    approvedOperations: ['apply'],
    allowedEnvironments: ['staging'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'tenant:school-concurrent',
    approvedBy: 'human-approver@curriculumserver.test',
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    piamApprovalId: 'piam-conc-01',
    adoptBeforeCreateVerified: true
  });

  const req = {
    scriptPath: target.path,
    operation: 'apply' as const,
    targetEnvironment: 'staging' as const,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResourceScope: 'tenant:school-concurrent',
    executionIdentity: 'curriculum-migration-worker',
    databaseProvider: 'supabase_postgres' as const,
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    approvalRef: 'APR-CONCURRENT-1',
    commitSha: COMMIT_SHA,
    requestedBy: 'operator@curriculumserver.test',
    cfipreReadiness: {
      assessmentId: 'cfipre-conc-1',
      ready: true,
      status: 'READY_FOR_PROVISIONING',
      evaluatedAt: new Date().toISOString(),
      blockingReasons: []
    }
  };

  const results = await Promise.allSettled([
    svc.submitControlledCloudBuildExecution(req),
    svc.submitControlledCloudBuildExecution(req)
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one concurrent submission may consume the single-use approval');
  assert.equal(rejected.length, 1, 'Second concurrent submission must fail closed');
  assert.equal(dispatches, 1, 'Dispatcher must be called at most once');
  const err = (rejected[0] as PromiseRejectedResult).reason;
  assert.ok(err instanceof ShellScriptGovernanceError);
  assert.equal(svc.getReviewedApproval('APR-CONCURRENT-1')?.status, 'CONSUMED');
});

// =============================================================================
// 5. 15-Step Cloud Build Connectivity Suite Separation
// =============================================================================
test('Phase 4.2: Cloud Build connectivity suite separates mocked contract runs from unauthenticated live BLOCKED_LIVE_AUTHORIZATION', async () => {
  const mocked = await runCloudBuildConnectivitySuite({ mode: 'mocked_contract' });
  assert.equal(mocked.overallStatus, 'PASS');
  assert.equal(mocked.readinessClassification, 'PASS_REPOSITORY_MOCKED');
  assert.equal(mocked.liveConnectivityVerified, false);
  assert.equal(mocked.summary.total, 15);
  assert.equal(mocked.summary.passed, 15);

  const liveNoCreds = await runCloudBuildConnectivitySuite({
    mode: 'live',
    tokenProvider: async () => null
  });
  assert.equal(liveNoCreds.overallStatus, 'NOT_TESTED');
  assert.equal(liveNoCreds.readinessClassification, 'BLOCKED_LIVE_AUTHORIZATION');
  assert.equal(liveNoCreds.liveConnectivityVerified, false);
  assert.equal(liveNoCreds.summary.total, 15);
});

// =============================================================================
// 6. Machine-Enforced Production Readiness Gate & Read-Only/Private Verifiers
// =============================================================================
test('Phase 11–13: Machine-enforced Production Readiness Gate fails closed on live gates, validates all 10 repo gates, and read-only/private scripts default to BLOCKED_LIVE_AUTHORIZATION', async () => {
  const gate = evaluateProductionReadinessGate({ workspaceRoot: REPO_ROOT });
  assert.equal(gate.bypassPermitted, false);
  assert.equal(gate.repositoryReady, true, JSON.stringify(gate.checks.filter((c) => c.domain === 'REPOSITORY' && c.status !== 'PASS_REPOSITORY_VERIFIED')));
  assert.equal(gate.repositoryVerdict, 'REPOSITORY_IMPLEMENTATION_COMPLETE');
  assert.equal(gate.liveInfrastructureReady, false);
  assert.equal(gate.operationalReady, false);
  assert.equal(gate.governanceLiveReady, false);
  assert.equal(gate.productionReady, false);
  assert.equal(gate.overallProductionVerdict, 'NOT_READY');
  assert.equal(gate.summaryByDomain.repository.passedRepo, 10);
  assert.equal(gate.summaryByDomain.infrastructure.total, 13);
  assert.equal(gate.summaryByDomain.operational.total, 9);
  assert.equal(gate.summaryByDomain.governance.total, 8);
  assert.equal(gate.summaryByStatus.FAIL, 0);

  // Confirm GCP API inventory never fabricates live enablement
  const apiInv = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'docs/production-readiness/gcp-api-inventory.json'), 'utf8')
  ) as { apis: Array<{ liveEnablementStatus: string; liveFunctionalStatus: string }> };
  assert.ok(apiInv.apis.length >= 18);
  for (const api of apiInv.apis) {
    assert.equal(api.liveEnablementStatus, 'LIVE_STATUS_UNKNOWN');
    assert.equal(api.liveFunctionalStatus, 'LIVE_FUNCTIONAL_UNVERIFIED');
  }

  // Read-only GCP verifier fails closed to BLOCKED_LIVE_AUTHORIZATION without explicit opt-in
  const readOnlyRes = runReadOnlyGcpVerification({}, REPO_ROOT);
  assert.equal(readOnlyRes.executed, false);
  assert.equal(readOnlyRes.status, 'BLOCKED_LIVE_AUTHORIZATION');
  assert.equal(readOnlyRes.readOnly, true);

  // Private internal-ingress connectivity probe defaults to BLOCKED_LIVE_AUTHORIZATION
  // and NEVER assumes internalIngressPreserved=true without independent live GCP inspection
  const privateProbe = await runPrivateBackendConnectivityProbe({ service: 'unified-backend' }, {});
  assert.equal(privateProbe.executed, false);
  assert.equal(privateProbe.status, 'BLOCKED_LIVE_AUTHORIZATION');
  assert.equal(privateProbe.internalIngressPreserved, false);
  assert.equal(privateProbe.ingressVerificationStatus, 'UNVERIFIED');

  assert.throws(() =>
    validateInternalServiceProbeTarget(
      'curriculum-server' as unknown as 'unified-backend',
      'https://curriculum-server.run.app'
    )
  );
  assert.throws(() => validateInternalServiceProbeTarget('unified-backend', 'http://unified-backend.run.app'));
  assert.throws(() =>
    validateInternalServiceProbeTarget('unified-backend', 'https://arbitrary-other.run.app')
  );
  assert.doesNotThrow(() =>
    validateInternalServiceProbeTarget('unified-backend', 'https://unified-backend-797788066041.europe-west1.run.app')
  );
});

test('Workstream F: Public prompt hygiene audit passes on clean workspace and fails REPO-01 closed when internal AI Studio prompt artifacts exist under public/', () => {
  const cleanAudit = auditPublicInternalPromptArtifacts(REPO_ROOT);
  assert.equal(cleanAudit.passed, true, `Found internal prompt artifacts under public/: ${cleanAudit.offendingFiles.join(', ')}`);
  assert.deepEqual(cleanAudit.offendingFiles, []);

  // Synthetic workspace with an internal Paste_* prompt file under public/assets/aistudio/ MUST fail closed
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-public-prompt-hygiene-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'server.ts'), '// stub');
    const leakedDir = path.join(tmpDir, 'public', 'assets', 'aistudio');
    fs.mkdirSync(leakedDir, { recursive: true });
    fs.writeFileSync(
      path.join(leakedDir, 'Paste_January_02__2027_-_11_42AM_test'),
      'AI STUDIO IMPLEMENTATION PROMPT — internal directive'
    );

    const leakedAudit = auditPublicInternalPromptArtifacts(tmpDir);
    assert.equal(leakedAudit.passed, false);
    assert.deepEqual(leakedAudit.offendingFiles, ['public/assets/aistudio/Paste_January_02__2027_-_11_42AM_test']);

    const gate = evaluateProductionReadinessGate({ workspaceRoot: tmpDir });
    const repo01 = gate.checks.find((c) => c.id === 'REPO-01');
    assert.equal(repo01?.status, 'FAIL');
    assert.equal(gate.repositoryReady, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
