/**
 * CS-IIME Residual-Gap Remediation Test Suite.
 *
 * Strictly unit / emulated tests (mocked gcloud CLI, mocked GCP Monitoring/Admin HTTP
 * APIs, and shimmed readiness-gate CLIs). None of these tests execute live GCP/DB mutations.
 *
 * Covers:
 *  - Objective 1 (Section 3.4): All governed worker operation adapters, idempotency,
 *    conflicting state detection, scope/project/region guards, broad-role rejection,
 *    insufficient permissions, provider read-back mismatch, partial failure -> MANUAL_RECOVERY_REQUIRED,
 *    expired contract, replayed step, missing/forged evidence, unauthorized destructive ops,
 *    and unsupported resource/operation fail-closed behavior.
 *  - Objective 2 (Section 4.4): Realistic Cloud SQL Cloud Monitoring + Admin API telemetry,
 *    explicit zero connections vs missing metrics (never substituting 0), query failures,
 *    stale observations, invalid project/instance IDs, separate Curriculum Server vs Flow,
 *    Cloud Storage & Custom Domains coverage, shared-resource tenant attribution,
 *    threshold/placement decisions, and rejection of caller-forged provider_observed data.
 *  - Objective 3 (Section 5.5): Readiness script WIF/IAM/Migration-059-checksum/Billing-export
 *    verification across all 16 required pass/fail/unverified/local-dev/production scenarios.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CsIimeExecutionContract, CsIimeExecutionPlan, CsIimePlanStepSpec } from '../../packages/shared-types/src/csiime';
import {
  CsIimeCapacityAndPlacementEngine,
  CsIimeCapacityError,
  GcpMonitoringTelemetryAdapter
} from './capacityAndPlacementEngine';
import { computeExecutionContractHash } from './executionPolicyEngine';
import { InMemoryCsIimeLedgerStore, sha256Hex } from './ledgerRepository';
import {
  executeAndVerifyContractStep,
  executeContractPlan,
  FORBIDDEN_BROAD_IAM_ROLES,
  SUPPORTED_WORKER_RESOURCE_TYPES,
  UNSUPPORTED_WORKER_RESOURCE_TYPES
} from '../../scripts/csiime-worker/governed-worker.mjs';

const PROJECT_ID = 'curious-subject-477114-e4';
const PROJECT_NUMBER = '797788066041';
const REGION = 'europe-west1';
const VALID_DIGEST = `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-apps/curriculum-flow@sha256:${'a'.repeat(64)}`;
const RUN_MIGRATIONS_PATH = path.resolve(process.cwd(), 'scripts/run-migrations.sh');
const RUN_MIGRATIONS_SHA256 = createHash('sha256').update(readFileSync(RUN_MIGRATIONS_PATH, 'utf8'), 'utf8').digest('hex');
const M059_PATH = path.resolve(process.cwd(), 'src/db/migrations/059_cs_iime_governed_execution_capacity_and_cost.sql');
const M059_SHA256 = createHash('sha256').update(readFileSync(M059_PATH, 'utf8'), 'utf8').digest('hex');

function makeSignedContract(overrides: Partial<Omit<CsIimeExecutionContract, 'contractHash'>> = {}): CsIimeExecutionContract {
  const now = Date.now();
  const base: Omit<CsIimeExecutionContract, 'contractHash'> = {
    contractId: randomUUID(),
    contractVersion: 1,
    planId: randomUUID(),
    planVersion: 1,
    planHash: 'b'.repeat(64),
    operationType: 'dedicated_school_infrastructure_bootstrap',
    executionClassification: 'GITHUB_GOVERNED_EXECUTION',
    targetApplication: 'curriculum_flow',
    infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
    targetProjectId: PROJECT_ID,
    targetProjectOwnership: 'platform_shared',
    region: REGION,
    environment: 'production',
    tenantId: 'tenant-1',
    schoolId: 'school-1',
    applicationInstanceId: 'inst-1',
    migrationPlanHash: null,
    scriptManifestHash: null,
    scriptChecksums: {
      'scripts/run-migrations.sh': RUN_MIGRATIONS_SHA256
    },
    containerImageDigests: {
      'curriculum-flow-school1': VALID_DIGEST,
      'curriculum-job-school1': VALID_DIGEST
    },
    estimatedMonthlyCostImpactNgn: 195_000,
    approvalPolicy: {
      requiresPiam: true,
      requiresGitHubEnvironmentApproval: true,
      requiredGitHubEnvironment: 'csiime-privileged-production',
      minimumReviewers: 1,
      preventSelfReview: true,
      requiresSeparateDestructiveToken: false
    },
    approvalExpiry: new Date(now + 30 * 60_000).toISOString(),
    executionDeadline: new Date(now + 60 * 60_000).toISOString(),
    rollbackOrRecoveryStrategy: 'Rollback traffic to shared curriculum-flow and retain backup snapshot',
    idempotencyKey: `idem-${randomUUID()}`,
    issuedBy: 'ops-requester@curriculum.ng',
    issuedAt: new Date(now).toISOString(),
    immutable: true,
    ...overrides
  };
  return {
    ...base,
    contractHash: computeExecutionContractHash(base)
  };
}

function makeStep(overrides: Partial<CsIimePlanStepSpec>): CsIimePlanStepSpec {
  return {
    stepKey: `step-${randomUUID().slice(0, 8)}`,
    sequence: 1,
    provider: 'github_actions',
    resourceType: 'cloud_run_service',
    resourceIdentifier: 'curriculum-flow-school1',
    operation: 'create',
    adapterOrScriptRef: 'csiime-github-actions-v2',
    expectedConfiguration: {},
    dependsOn: [],
    rollbackSupported: true,
    destructive: false,
    requiresPiam: true,
    requiresHumanApproval: true,
    requiredPermissions: ['run.services.create'],
    verificationProcedure: 'Live gcloud describe read-back',
    recoveryStrategy: 'Rollback',
    ...overrides
  };
}

// =============================================================================
// OBJECTIVE 1 TESTS — Governed Worker Operation Adapters (Section 3.4)
// =============================================================================

test('Objective 1.1: All supported governed worker adapters execute idempotently with live read-back evidence', () => {
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('service_account'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('iam_binding'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('cloud_sql_instance'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('postgresql_database'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('postgresql_schema'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('storage_bucket'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('artifact_registry_repository'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('cloud_run_job'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('pubsub_topic'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('secret_metadata'));
  assert.ok(SUPPORTED_WORKER_RESOURCE_TYPES.includes('script_target'));
  assert.deepEqual([...UNSUPPORTED_WORKER_RESOURCE_TYPES], ['dns_record', 'github_workflow_run']);

  // Track virtual provider state for realistic create -> read-back & idempotent re-run
  const state = {
    projectCreated: false,
    billingLinked: false,
    saCreated: false,
    iamBound: false,
    sqlCreated: false,
    dbCreated: false,
    bucketCreated: false,
    arCreated: false,
    runSvcCreated: false,
    runJobCreated: false,
    topicCreated: false,
    secretCreated: false,
    mutations: [] as string[]
  };

  const mockRunner = (bin: string, args: string[]) => {
    const cmd = `${bin} ${args.join(' ')}`;
    if (bin === 'bash') {
      state.mutations.push(cmd);
      return '[run-migrations] verified OK\n';
    }
    if (args[0] === 'projects' && args[1] === 'describe') {
      if (!state.projectCreated) throw new Error('NOT_FOUND: project does not exist');
      return JSON.stringify({ projectId: PROJECT_ID, projectNumber: PROJECT_NUMBER, lifecycleState: 'ACTIVE' });
    }
    if (args[0] === 'projects' && args[1] === 'create') {
      state.projectCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'billing' && args[1] === 'projects' && args[2] === 'link') {
      state.billingLinked = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'billing' && args[1] === 'projects' && args[2] === 'describe') {
      return JSON.stringify({ billingEnabled: state.billingLinked, billingAccountName: 'billingAccounts/01ABCD-02EFGH-03IJKL' });
    }
    if (args[0] === 'iam' && args[1] === 'service-accounts' && args[2] === 'describe') {
      if (!state.saCreated) throw new Error('NOT_FOUND: service account does not exist');
      return JSON.stringify({
        name: `projects/${PROJECT_ID}/serviceAccounts/school1-runner@${PROJECT_ID}.iam.gserviceaccount.com`,
        email: `school1-runner@${PROJECT_ID}.iam.gserviceaccount.com`,
        uniqueId: '10495867382910',
        displayName: 'School 1 Runner',
        disabled: false
      });
    }
    if (args[0] === 'iam' && args[1] === 'service-accounts' && args[2] === 'create') {
      state.saCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'projects' && args[1] === 'get-iam-policy') {
      return JSON.stringify({
        etag: state.iamBound ? 'etag-v2' : 'etag-v1',
        bindings: state.iamBound
          ? [{ role: 'roles/cloudsql.client', members: [`serviceAccount:school1-runner@${PROJECT_ID}.iam.gserviceaccount.com`] }]
          : []
      });
    }
    if (args[0] === 'projects' && args[1] === 'add-iam-policy-binding') {
      state.iamBound = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'sql' && args[1] === 'instances' && args[2] === 'describe') {
      if (!state.sqlCreated) throw new Error('NOT_FOUND: Cloud SQL instance not found');
      return JSON.stringify({
        name: 'school1-pg',
        state: 'RUNNABLE',
        region: REGION,
        databaseVersion: 'POSTGRES_15',
        connectionName: `${PROJECT_ID}:${REGION}:school1-pg`,
        settings: { tier: 'db-custom-2-7680' }
      });
    }
    if (args[0] === 'sql' && args[1] === 'instances' && args[2] === 'create') {
      state.sqlCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'sql' && args[1] === 'databases' && args[2] === 'describe') {
      if (!state.dbCreated) throw new Error('NOT_FOUND: database not found');
      return JSON.stringify({ name: 'school1_app', instance: 'school1-pg', charset: 'UTF8' });
    }
    if (args[0] === 'sql' && args[1] === 'databases' && args[2] === 'create') {
      state.dbCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'storage' && args[1] === 'buckets' && args[2] === 'describe') {
      if (!state.bucketCreated) throw new Error('NOT_FOUND: bucket does not exist');
      return JSON.stringify({
        name: 'curriculum-school1-assets',
        location: REGION.toUpperCase(),
        uniform_bucket_level_access: true,
        public_access_prevention: 'enforced'
      });
    }
    if (args[0] === 'storage' && args[1] === 'buckets' && args[2] === 'create') {
      state.bucketCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'artifacts' && args[1] === 'repositories' && args[2] === 'describe') {
      if (!state.arCreated) throw new Error('NOT_FOUND: repository not found');
      return JSON.stringify({
        name: `projects/${PROJECT_ID}/locations/${REGION}/repositories/curriculum-apps`,
        format: 'DOCKER'
      });
    }
    if (args[0] === 'artifacts' && args[1] === 'repositories' && args[2] === 'create') {
      state.arCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe') {
      if (!state.runSvcCreated) throw new Error('NOT_FOUND: service not found');
      return JSON.stringify({
        spec: { template: { spec: { containers: [{ image: VALID_DIGEST }] } } },
        status: {
          url: 'https://curriculum-flow-school1-abc.run.app',
          latestReadyRevisionName: 'curriculum-flow-school1-00001',
          conditions: [{ type: 'Ready', status: 'True' }]
        }
      });
    }
    if (args[0] === 'run' && args[1] === 'deploy') {
      state.runSvcCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'run' && args[1] === 'jobs' && args[2] === 'describe') {
      if (!state.runJobCreated) throw new Error('NOT_FOUND: job not found');
      return JSON.stringify({
        metadata: { uid: 'job-uid-1', generation: 1 },
        spec: { template: { spec: { template: { spec: { containers: [{ image: VALID_DIGEST }] } } } } }
      });
    }
    if (args[0] === 'run' && args[1] === 'jobs' && args[2] === 'create') {
      state.runJobCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'pubsub' && args[1] === 'topics' && args[2] === 'describe') {
      if (!state.topicCreated) throw new Error('NOT_FOUND: topic does not exist');
      return JSON.stringify({ name: `projects/${PROJECT_ID}/topics/school1-events` });
    }
    if (args[0] === 'pubsub' && args[1] === 'topics' && args[2] === 'create') {
      state.topicCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    if (args[0] === 'secrets' && args[1] === 'describe') {
      if (!state.secretCreated) throw new Error('NOT_FOUND: secret not found');
      return JSON.stringify({ name: `projects/${PROJECT_ID}/secrets/school1-db-meta`, replication: { automatic: {} }, etag: 's1' });
    }
    if (args[0] === 'secrets' && args[1] === 'create') {
      state.secretCreated = true;
      state.mutations.push(cmd);
      return '{}';
    }
    throw new Error(`Unexpected mock gcloud invocation: ${cmd}`);
  };

  const contract = makeSignedContract({ operationType: 'dedicated_school_infrastructure_bootstrap' });
  const steps: CsIimePlanStepSpec[] = [
    makeStep({ stepKey: 's-sa', resourceType: 'service_account', resourceIdentifier: 'school1-runner', expectedConfiguration: { displayName: 'School 1 Runner' } }),
    makeStep({ stepKey: 's-iam', resourceType: 'iam_binding', resourceIdentifier: 'school1-sql-client', expectedConfiguration: { scope: 'project', member: `serviceAccount:school1-runner@${PROJECT_ID}.iam.gserviceaccount.com`, role: 'roles/cloudsql.client' } }),
    makeStep({ stepKey: 's-sql', resourceType: 'cloud_sql_instance', resourceIdentifier: 'school1-pg', expectedConfiguration: { tier: 'db-custom-2-7680', databaseVersion: 'POSTGRES_15' } }),
    makeStep({ stepKey: 's-db', resourceType: 'postgresql_database', resourceIdentifier: 'school1_app', expectedConfiguration: { instanceName: 'school1-pg' } }),
    makeStep({ stepKey: 's-schema', resourceType: 'postgresql_schema', resourceIdentifier: 'school1_schema', operation: 'migrate' }),
    makeStep({ stepKey: 's-gcs', resourceType: 'storage_bucket', resourceIdentifier: 'curriculum-school1-assets' }),
    makeStep({ stepKey: 's-ar', resourceType: 'artifact_registry_repository', resourceIdentifier: 'curriculum-apps', expectedConfiguration: { format: 'DOCKER' } }),
    makeStep({ stepKey: 's-run', resourceType: 'cloud_run_service', resourceIdentifier: 'curriculum-flow-school1', operation: 'deploy' }),
    makeStep({ stepKey: 's-job', resourceType: 'cloud_run_job', resourceIdentifier: 'curriculum-job-school1', operation: 'create' }),
    makeStep({ stepKey: 's-pubsub', resourceType: 'pubsub_topic', resourceIdentifier: 'school1-events' }),
    makeStep({ stepKey: 's-secret', resourceType: 'secret_metadata', resourceIdentifier: 'school1-db-meta' }),
    makeStep({ stepKey: 's-script', resourceType: 'script_target', resourceIdentifier: 'scripts/run-migrations.sh', operation: 'verify', expectedConfiguration: { args: ['--dry-run'] } })
  ];

  // First execution creates all resources & verifies via read-back
  const firstRun = executeContractPlan(contract, { steps } as unknown as CsIimeExecutionPlan, {
    execRunner: mockRunner,
    repoRoot: process.cwd()
  });
  assert.equal(firstRun.outcome, 'succeeded');
  assert.equal(firstRun.verifiedResources.length, steps.length);
  for (const ev of firstRun.verifiedResources) {
    assert.equal(ev.verified, true, `Expected verified=true for ${ev.resourceType}`);
    assert.match(ev.observedConfigHash, /^[0-9a-f]{64}$/);
    assert.equal(ev.projectId, PROJECT_ID);
    assert.equal(ev.region, REGION);
  }

  // Second execution (idempotency): GCP resources are already compliant -> ZERO new gcloud mutations!
  const mutationsBeforeSecondRun = state.mutations.length;
  const secondRun = executeContractPlan(
    contract,
    { steps: steps.filter(s => s.resourceType !== 'postgresql_schema' && s.resourceType !== 'script_target') } as unknown as CsIimeExecutionPlan,
    { execRunner: mockRunner, repoRoot: process.cwd() }
  );
  assert.equal(secondRun.outcome, 'succeeded');
  assert.equal(state.mutations.length, mutationsBeforeSecondRun, 'Idempotent re-run must not mutate already-compliant GCP resources');
  assert.ok(secondRun.verifiedResources.every(r => r.complianceStatus === 'compliant_unchanged'));

  // Project creation + billing association adapters
  const projContract = makeSignedContract({ operationType: 'new_gcp_project_creation', tenantId: null, schoolId: null });
  const projEv = executeAndVerifyContractStep(
    projContract,
    makeStep({ resourceType: 'gcp_project', resourceIdentifier: PROJECT_ID, operation: 'create' }),
    { execRunner: mockRunner }
  );
  assert.equal(projEv.verified, true);

  const billingContract = makeSignedContract({ operationType: 'cloud_billing_association', tenantId: null, schoolId: null });
  const billingEv = executeAndVerifyContractStep(
    billingContract,
    makeStep({
      resourceType: 'gcp_project',
      resourceIdentifier: PROJECT_ID,
      operation: 'configure',
      expectedConfiguration: { billingAccountId: '01ABCD-02EFGH-03IJKL' }
    }),
    { execRunner: mockRunner }
  );
  assert.equal(billingEv.verified, true);
  assert.equal((billingEv.afterState as { billingEnabled: boolean }).billingEnabled, true);
});

test('Objective 1.2: Governed worker fails closed on scope, project/region, broad IAM, permissions, read-back mismatch, partial failure, expiry, replay & unsupported types', () => {
  const bootstrapContract = makeSignedContract({ operationType: 'dedicated_school_infrastructure_bootstrap' });
  const noopRunner = () => {
    throw new Error('Runner must not be invoked on pre-execution guard failure');
  };

  // 1. Scope mismatch: cloud_billing_association contract cannot create a storage_bucket
  const billingContract = makeSignedContract({ operationType: 'cloud_billing_association' });
  assert.throws(
    () => executeAndVerifyContractStep(billingContract, makeStep({ resourceType: 'storage_bucket', resourceIdentifier: 'rogue-bucket' }), { execRunner: noopRunner }),
    /SCOPE_MISMATCH/
  );

  // 2. Wrong project / wrong region
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'storage_bucket', resourceIdentifier: 'bkt-1', expectedConfiguration: { projectId: 'other-gcp-project-99' } }),
      { execRunner: noopRunner }
    ),
    /PROJECT_SCOPE_MISMATCH/
  );
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'storage_bucket', resourceIdentifier: 'bkt-1', expectedConfiguration: { region: 'us-central1' } }),
      { execRunner: noopRunner }
    ),
    /REGION_SCOPE_MISMATCH/
  );

  // 3. Forbidden broad IAM roles rejected
  for (const broadRole of FORBIDDEN_BROAD_IAM_ROLES) {
    assert.throws(
      () => executeAndVerifyContractStep(
        bootstrapContract,
        makeStep({
          resourceType: 'iam_binding',
          resourceIdentifier: 'bad-role',
          expectedConfiguration: {
            scope: 'project',
            member: `serviceAccount:runner@${PROJECT_ID}.iam.gserviceaccount.com`,
            role: broadRole
          }
        }),
        { execRunner: noopRunner }
      ),
      /FORBIDDEN_BROAD_IAM_ROLE/
    );
  }

  // 4. Generic shell execution & unapproved scripts & checksum tampering rejected
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'script_target', resourceIdentifier: 'scripts/run-migrations.sh', expectedConfiguration: { command: 'rm -rf /' } }),
      { execRunner: noopRunner }
    ),
    /GENERIC_SHELL_EXECUTION_FORBIDDEN/
  );
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'script_target', resourceIdentifier: '../../etc/passwd' }),
      { execRunner: noopRunner }
    ),
    /UNAPPROVED_SCRIPT_TARGET/
  );
  const badSumContract = makeSignedContract({
    operationType: 'privileged_infrastructure_script_apply',
    scriptChecksums: { 'scripts/run-migrations.sh': '0'.repeat(64) }
  });
  assert.throws(
    () => executeAndVerifyContractStep(
      badSumContract,
      makeStep({ resourceType: 'script_target', resourceIdentifier: 'scripts/run-migrations.sh' }),
      { execRunner: noopRunner }
    ),
    /SCRIPT_CHECKSUM_MISMATCH/
  );

  // 5. Unauthorized destructive operation & Curriculum Server isolation guard
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'cloud_run_service', resourceIdentifier: 'curriculum-flow-school1', operation: 'decommission', destructive: true }),
      { execRunner: noopRunner }
    ),
    /UNAUTHORIZED_DESTRUCTIVE_OPERATION/
  );
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'cloud_run_service', resourceIdentifier: 'curriculum-server', operation: 'deploy' }),
      { execRunner: noopRunner }
    ),
    /CURRICULUM_SERVER_ISOLATION_VIOLATION/
  );

  // 6. Unsupported resource type & unsupported operation
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'dns_record', resourceIdentifier: 'school.example.com' }),
      { execRunner: noopRunner }
    ),
    /UNSUPPORTED_RESOURCE_TYPE/
  );
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'storage_bucket', resourceIdentifier: 'bkt-1', operation: 'nuke' as unknown as CsIimePlanStepSpec['operation'] }),
      { execRunner: noopRunner }
    ),
    /UNSUPPORTED_OPERATION/
  );

  // 7. Expired execution contract rejected
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'pubsub_topic', resourceIdentifier: 'topic-1' }),
      { execRunner: noopRunner, nowMs: Date.parse(bootstrapContract.executionDeadline) + 60_000 }
    ),
    /deadline has expired/i
  );

  // 8. Insufficient permissions (403 PERMISSION_DENIED) fails closed
  const permDeniedRunner = () => {
    throw new Error('ERROR: (gcloud.pubsub.topics.describe) PERMISSION_DENIED: caller does not have permission');
  };
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'pubsub_topic', resourceIdentifier: 'topic-1' }),
      { execRunner: permDeniedRunner }
    ),
    /INSUFFICIENT_PERMISSIONS/
  );

  // 9. Conflicting pre-existing resource state (Cloud SQL in wrong region)
  const wrongRegionSqlRunner = () => JSON.stringify({
    name: 'school1-pg',
    state: 'RUNNABLE',
    region: 'us-central1',
    databaseVersion: 'POSTGRES_15',
    settings: { tier: 'db-custom-2-7680' }
  });
  assert.throws(
    () => executeAndVerifyContractStep(
      bootstrapContract,
      makeStep({ resourceType: 'cloud_sql_instance', resourceIdentifier: 'school1-pg' }),
      { execRunner: wrongRegionSqlRunner }
    ),
    /CONFLICTING_RESOURCE_STATE/
  );

  // 10. Provider read-back mismatch (mutation exits 0, but read-back shows wrong image) -> verified: false, outcome: failed
  const mismatchRunner = (_bin: string, args: string[]) => {
    if (args[0] === 'run' && args[1] === 'deploy') return '{}';
    if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe') {
      return JSON.stringify({
        spec: { template: { spec: { containers: [{ image: `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-apps/other@sha256:${'f'.repeat(64)}` }] } } },
        status: { latestReadyRevisionName: 'rev-wrong', conditions: [{ type: 'Ready', status: 'True' }] }
      });
    }
    throw new Error('unexpected');
  };
  const mismatchPlan = executeContractPlan(
    bootstrapContract,
    { steps: [makeStep({ stepKey: 'deploy-1', resourceType: 'cloud_run_service', resourceIdentifier: 'curriculum-flow-school1', operation: 'deploy' })] } as unknown as CsIimeExecutionPlan,
    { execRunner: mismatchRunner }
  );
  assert.equal(mismatchPlan.outcome, 'failed');
  assert.equal(mismatchPlan.verifiedResources[0].verified, false);

  // 11. Partial failure (step 1 succeeds, step 2 fails) -> outcome: manual_recovery_required
  let topicDone = false;
  const partialRunner = (_bin: string, args: string[]) => {
    if (args[0] === 'pubsub' && args[1] === 'topics' && args[2] === 'describe') {
      if (!topicDone) throw new Error('NOT_FOUND');
      return JSON.stringify({ name: `projects/${PROJECT_ID}/topics/topic-ok` });
    }
    if (args[0] === 'pubsub' && args[1] === 'topics' && args[2] === 'create') {
      topicDone = true;
      return '{}';
    }
    throw new Error('PERMISSION_DENIED on step 2');
  };
  const partialRes = executeContractPlan(
    bootstrapContract,
    {
      steps: [
        makeStep({ stepKey: 'ok-1', resourceType: 'pubsub_topic', resourceIdentifier: 'topic-ok' }),
        makeStep({ stepKey: 'fail-2', resourceType: 'secret_metadata', resourceIdentifier: 'secret-fail' })
      ]
    } as unknown as CsIimeExecutionPlan,
    { execRunner: partialRunner }
  );
  assert.equal(partialRes.outcome, 'manual_recovery_required');
  assert.equal(partialRes.verifiedResources.length, 2);
  assert.equal(partialRes.verifiedResources[0].verified, true);
  assert.equal(partialRes.verifiedResources[1].verified, false);

  // 12. Duplicate / replayed step in plan rejected
  const dupRes = executeContractPlan(
    bootstrapContract,
    {
      steps: [
        makeStep({ stepKey: 'dup-step', resourceType: 'pubsub_topic', resourceIdentifier: 'topic-ok' }),
        makeStep({ stepKey: 'dup-step', resourceType: 'pubsub_topic', resourceIdentifier: 'topic-ok' })
      ]
    } as unknown as CsIimeExecutionPlan,
    { execRunner: partialRunner }
  );
  assert.equal(dupRes.outcome, 'manual_recovery_required');
  assert.match(String((dupRes.verifiedResources[1].afterState as { error?: string })?.error), /DUPLICATE_OR_REPLAYED_PLAN_STEP/);
});

// =============================================================================
// OBJECTIVE 2 TESTS — Cloud SQL Telemetry & Complete Provider Coverage (Section 4.4)
// =============================================================================

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('Objective 2.1: Cloud SQL telemetry measures real connections/CPU/memory/disk/up and distinguishes 0 connections vs missing/stale/failed telemetry', async () => {
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z');
  const freshEnd = new Date(nowMs - 60_000).toISOString();
  const staleEnd = new Date(nowMs - 45 * 60_000).toISOString();

  let mode: 'healthy' | 'zero_observed' | 'missing_connections' | 'stale_connections' | 'query_failure' = 'healthy';

  const mockFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('sqladmin.googleapis.com')) {
      return jsonResponse({
        items: [
          {
            name: 'curriculum-pg-prod',
            region: REGION,
            state: 'RUNNABLE',
            databaseVersion: 'POSTGRES_15',
            settings: {
              tier: 'db-custom-2-7680',
              dataDiskSizeGb: '100',
              databaseFlags: [{ name: 'max_connections', value: '250' }]
            }
          }
        ]
      });
    }
    if (url.includes('monitoring.googleapis.com')) {
      if (mode === 'query_failure') {
        return jsonResponse({ error: { message: 'backend timeout' } }, 503);
      }
      if (url.includes('num_backends')) {
        if (mode === 'missing_connections') {
          return jsonResponse({ timeSeries: [] });
        }
        if (mode === 'stale_connections') {
          return jsonResponse({
            timeSeries: [{ points: [{ interval: { endTime: staleEnd }, value: { int64Value: '42' } }] }]
          });
        }
        const val = mode === 'zero_observed' ? '0' : '150';
        return jsonResponse({
          timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { int64Value: val } }] }]
        });
      }
      if (url.includes('cpu%2Futilization')) {
        return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { doubleValue: 0.42 } }] }] });
      }
      if (url.includes('memory%2Futilization')) {
        return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { doubleValue: 0.61 } }] }] });
      }
      if (url.includes('disk%2Futilization')) {
        return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { doubleValue: 0.35 } }] }] });
      }
      if (url.includes('database%2Fup')) {
        return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { int64Value: '1' } }] }] });
      }
    }
    return jsonResponse({ error: 'unexpected url' }, 404);
  }) as unknown as typeof fetch;

  const adapter = new GcpMonitoringTelemetryAdapter(async () => 'test-gcp-token', mockFetch);

  // 1. Realistic Cloud SQL response: 150 / 250 connections (60%), CPU 42%, Memory 61%, Disk 35% (65 GB free), Up = HEALTHY
  mode = 'healthy';
  const healthy = await adapter.collect({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'cloud-sql-shared', nowMs });
  assert.equal(healthy.configuredCapacity, 250);
  assert.equal(healthy.consumedCapacity, 150);
  assert.equal(healthy.measurementBasis?.configuredCapacity, 'configured');
  assert.equal(healthy.measurementBasis?.consumedCapacity, 'observed');
  assert.equal(healthy.freshnessStatus, 'FRESH');
  assert.equal(healthy.availabilityStatus, 'HEALTHY');
  assert.equal(healthy.metrics?.connections.status, 'OBSERVED');
  assert.equal(healthy.metrics?.connectionUtilizationPercent.value, 60);
  assert.equal(healthy.metrics?.cpuUtilizationPercent.value, 42);
  assert.equal(healthy.metrics?.memoryUtilizationPercent.value, 61);
  assert.equal(healthy.metrics?.diskUtilizationPercent.value, 35);
  assert.equal(healthy.metrics?.diskAvailableGb.value, 65);

  // 2. Genuine zero measured connections (explicit point with value 0) -> OBSERVED with consumedCapacity === 0
  mode = 'zero_observed';
  const zeroObserved = await adapter.collect({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'cloud-sql-shared', nowMs });
  assert.equal(zeroObserved.consumedCapacity, 0);
  assert.equal(zeroObserved.metrics?.connections.status, 'OBSERVED');
  assert.equal(zeroObserved.metrics?.connections.freshness, 'FRESH');

  // 3. Missing num_backends metric -> MUST throw TELEMETRY_UNAVAILABLE (NEVER substitute 0!)
  mode = 'missing_connections';
  await assert.rejects(
    () => adapter.collect({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'cloud-sql-shared', nowMs }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'TELEMETRY_UNAVAILABLE' && /UNAVAILABLE/.test(err.message)
  );

  // 4. Stale connection metric -> MUST throw TELEMETRY_UNAVAILABLE with STALE reason
  mode = 'stale_connections';
  await assert.rejects(
    () => adapter.collect({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'cloud-sql-shared', nowMs }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'TELEMETRY_UNAVAILABLE' && /STALE/.test(err.message)
  );

  // 5. Cloud Monitoring query failure (HTTP 503) -> MUST throw TELEMETRY_UNAVAILABLE with COLLECTION_FAILED reason
  mode = 'query_failure';
  await assert.rejects(
    () => adapter.collect({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'cloud-sql-shared', nowMs }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'TELEMETRY_UNAVAILABLE' && /COLLECTION_FAILED/.test(err.message)
  );

  // 6. Invalid project / instance identifiers rejected with INVALID_CAPACITY_INPUT
  await assert.rejects(
    () => adapter.collect({ projectId: 'INVALID PROJECT!', region: REGION, serviceTarget: 'cloud-sql-shared', nowMs }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'INVALID_CAPACITY_INPUT'
  );
  await assert.rejects(
    () => adapter.collect({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'cloud-sql-shared', instanceName: '../bad_name', nowMs }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'INVALID_CAPACITY_INPUT'
  );
});

test('Objective 2.2: Complete provider coverage (separate Cloud Run Flow & Server, GCS, Custom Domains), shared-resource attribution, placement & caller-forged rejection', async () => {
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z');
  const freshEnd = new Date(nowMs - 60_000).toISOString();

  const mockFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/services/curriculum-flow')) {
      return jsonResponse({ template: { scaling: { maxInstanceCount: 50 } }, latestReadyRevision: 'curriculum-flow-00012' });
    }
    if (url.includes('/services/curriculum-server')) {
      return jsonResponse({ template: { scaling: { maxInstanceCount: 20 } }, latestReadyRevision: 'curriculum-server-00009' });
    }
    if (url.includes('monitoring.googleapis.com') && url.includes('curriculum-flow') && url.includes('instance_count')) {
      return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { int64Value: '42' } }] }] });
    }
    if (url.includes('monitoring.googleapis.com') && url.includes('curriculum-server') && url.includes('instance_count')) {
      return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { int64Value: '3' } }] }] });
    }
    if (url.includes('monitoring.googleapis.com') && (url.includes('cpu%2Futilizations') || url.includes('memory%2Futilizations'))) {
      return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { doubleValue: 0.45 } }] }] });
    }
    if (url.includes('storage.googleapis.com/storage/v1/b')) {
      return jsonResponse({ items: [{ name: 'curriculum-shared-assets', location: 'EUROPE-WEST1' }] });
    }
    if (url.includes('monitoring.googleapis.com') && url.includes('total_bytes')) {
      return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { int64Value: String(250 * 1024 ** 3) } }] }] });
    }
    if (url.includes('monitoring.googleapis.com') && url.includes('object_count')) {
      return jsonResponse({ timeSeries: [{ points: [{ interval: { endTime: freshEnd }, value: { int64Value: '12000' } }] }] });
    }
    if (url.includes('/domainmappings')) {
      return jsonResponse({
        items: [
          { metadata: { name: 'curriculumserver.com.ng' }, spec: { routeName: 'curriculum-server' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } },
          { metadata: { name: 'curriculumflow.com.ng' }, spec: { routeName: 'curriculum-flow' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } },
          { metadata: { name: 'portal.school-alpha.ng' }, spec: { routeName: 'curriculum-flow' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }
        ]
      });
    }
    return jsonResponse({ error: `unexpected url ${url}` }, 404);
  }) as unknown as typeof fetch;

  const ledger = new InMemoryCsIimeLedgerStore();
  const adapter = new GcpMonitoringTelemetryAdapter(async () => 'test-gcp-token', mockFetch, {
    gcsCapacityBudgetGb: 1000,
    customDomainQuota: 500
  });
  const engine = new CsIimeCapacityAndPlacementEngine(ledger, { telemetryProvider: adapter });

  // Separate Curriculum Flow vs Curriculum Server collection (never blended!)
  const flowSnap = await engine.collectProviderObservedCapacity({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'curriculum-flow', activeTenantCount: 12, nowMs });
  const serverSnap = await engine.collectProviderObservedCapacity({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'curriculum-server', nowMs });
  assert.equal(flowSnap.applicationFamily, 'curriculum_flow');
  assert.equal(flowSnap.consumedCapacity, 42);
  assert.equal(flowSnap.configuredCapacity, 50);
  assert.equal(flowSnap.saturationRisk, 'expansion_recommended'); // 84%
  assert.equal(serverSnap.applicationFamily, 'curriculum_server');
  assert.equal(serverSnap.consumedCapacity, 3);
  assert.equal(serverSnap.configuredCapacity, 20);
  assert.equal(serverSnap.saturationRisk, 'healthy'); // 15%
  assert.equal(serverSnap.activeTenantCount, 0);

  // Cloud Storage (gcs-shared) & Custom Domains (custom-domains) coverage
  const gcsSnap = await engine.collectProviderObservedCapacity({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'gcs-shared', nowMs });
  assert.equal(gcsSnap.consumedCapacity, 250);
  assert.equal(gcsSnap.configuredCapacity, 1000);
  assert.equal(gcsSnap.unit, 'gib');

  const domainsSnap = await engine.collectProviderObservedCapacity({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'custom-domains', nowMs });
  assert.equal(domainsSnap.consumedCapacity, 3);
  assert.equal(domainsSnap.configuredCapacity, 500);
  assert.equal(domainsSnap.unit, 'domains');

  // Unsupported provider fails closed
  await assert.rejects(
    () => adapter.collect({ projectId: PROJECT_ID, region: REGION, serviceTarget: 'unsupported-target' as unknown as 'curriculum-flow', nowMs }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'TELEMETRY_UNAVAILABLE' && /UNSUPPORTED/.test(err.message)
  );

  // Stale expansion evaluation rejected (nowMs + 2 hours)
  const staleEval = await engine.evaluateSharedFlowExpansionGuardrail(PROJECT_ID, nowMs + 2 * 60 * 60_000);
  assert.equal(staleEval.expansionEligible, false);
  assert.match(staleEval.reason, /STALE/);

  // Fresh expansion evaluation succeeds without touching Curriculum Server
  const freshEval = await engine.evaluateSharedFlowExpansionGuardrail(PROJECT_ID, nowMs + 1000);
  assert.equal(freshEval.expansionEligible, true);
  assert.equal(freshEval.scalesCurriculumServer, false);

  // Placement threshold reaction: shared flow at expansion_recommended routes standard tenant to scaled pool (Path A)
  const placementRec = await engine.evaluateSchoolPlacement({
    tenantId: 'tenant-new',
    projectId: PROJECT_ID,
    expectedStudents: 800,
    expectedConcurrentUsers: 120
  });
  assert.equal(placementRec.recommendedPlacementMode, 'shared_flow_scaled_pool');
  assert.equal(placementRec.executionClassification, 'DIRECT_SHARED_EXECUTION');
  assert.equal(placementRec.curriculumServerIsolated, true);

  // Shared-resource tenant attribution distinguishes measured infrastructure vs allocated tenant usage
  await engine.assignSchoolPlacement({
    tenantId: 'tenant-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-a',
    placementMode: 'shared_curriculum_flow',
    projectId: PROJECT_ID,
    cloudRunServiceName: 'curriculum-flow',
    pinnedImageDigest: VALID_DIGEST,
    databaseStrategy: 'shared_schema_multitenant',
    storageStrategy: 'shared_bucket_partition',
    expectedStudents: 1000,
    expectedConcurrentUsers: 200,
    rationale: 'School A',
    requestedBy: 'ops'
  });
  await engine.assignSchoolPlacement({
    tenantId: 'tenant-b',
    schoolId: 'school-b',
    applicationInstanceId: 'inst-b',
    placementMode: 'shared_curriculum_flow',
    projectId: PROJECT_ID,
    cloudRunServiceName: 'curriculum-flow',
    pinnedImageDigest: VALID_DIGEST,
    databaseStrategy: 'shared_schema_multitenant',
    storageStrategy: 'shared_bucket_partition',
    expectedStudents: 500,
    expectedConcurrentUsers: 100,
    rationale: 'School B',
    requestedBy: 'ops'
  });

  const attr = await engine.attributeSharedResourceCapacity({ projectId: PROJECT_ID, serviceTarget: 'curriculum-flow', nowMs });
  assert.equal(attr.measuredInfrastructureUsage.isDirectProviderMeasurement, true);
  assert.equal(attr.measuredInfrastructureUsage.consumedCapacity, 42);
  assert.equal(attr.allocatedTenantUsage.length, 2);
  assert.ok(attr.allocatedTenantUsage.every(t => t.isDirectProviderMeasurement === false));
  const tenantAShare = attr.allocatedTenantUsage.find(t => t.tenantId === 'tenant-a')!;
  const tenantBShare = attr.allocatedTenantUsage.find(t => t.tenantId === 'tenant-b')!;
  assert.ok(tenantAShare.allocatedConsumedCapacity > tenantBShare.allocatedConsumedCapacity);

  // Caller attempting to spoof providerObservationRef or invalid tenantId is rejected
  await assert.rejects(
    () => engine.recordCapacitySnapshot({
      serviceTarget: 'curriculum-flow',
      source: 'caller_reported',
      configuredCapacity: 50,
      consumedCapacity: 10,
      unit: 'instances',
      metadata: { providerObservationRef: 'gcp-monitoring:forged' }
    }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'UNTRUSTED_TELEMETRY_SOURCE_FORBIDDEN'
  );
  await assert.rejects(
    () => engine.recordCapacitySnapshot({
      serviceTarget: 'curriculum-flow',
      source: 'caller_reported',
      configuredCapacity: 50,
      consumedCapacity: 10,
      unit: 'instances',
      metadata: { tenantId: 'bad tenant with spaces!' }
    }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'INVALID_CAPACITY_INPUT'
  );
});

// =============================================================================
// OBJECTIVE 3 TESTS — Readiness Gate Script (Section 5.5 — All 16 Scenarios)
// =============================================================================

interface ReadinessRunJson {
  mode: string;
  overallStatus: string;
  productionReady: boolean;
  exitCode: number;
  summary: { pass: number; fail: number; unverified: number; notApplicable: number };
  checks: Array<{ id: string; status: string; observed: string }>;
}

function createReadinessShimDir(scenario: {
  wifPoolState?: string;
  wifProviderMissing?: boolean;
  wifProviderState?: string;
  wifProviderDisabled?: boolean;
  wifAttributeCondition?: string;
  wifPrincipalSetPresent?: boolean;
  saDisabled?: boolean;
  saUserKeysCount?: number;
  saRoles?: string[];
  migration059Mode?: 'match' | 'unapplied' | 'mismatch' | 'duplicate' | 'db_unavailable';
  bqHttpCode?: string;
  piamHttpCode?: string;
  domainsHttpCode?: string;
  ghProtected?: boolean;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'csiime-shim-'));

  const wifPoolJson = JSON.stringify({ state: scenario.wifPoolState ?? 'ACTIVE' });
  const wifProviderJson = JSON.stringify({
    state: scenario.wifProviderState ?? 'ACTIVE',
    disabled: Boolean(scenario.wifProviderDisabled),
    oidc: { issuerUri: 'https://token.actions.githubusercontent.com' },
    attributeMapping: {
      'google.subject': 'assertion.sub',
      'attribute.repository': 'assertion.repository',
      'attribute.ref': 'assertion.ref'
    },
    attributeCondition:
      scenario.wifAttributeCondition ??
      `assertion.repository == "beresdowds-afk/CurriculumServer-"`
  });
  const expectedPrincipal = `principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-`;
  const saIamPolicyJson = JSON.stringify({
    bindings: scenario.wifPrincipalSetPresent === false
      ? []
      : [{ role: 'roles/iam.workloadIdentityUser', members: [expectedPrincipal] }]
  });
  const saDescJson = JSON.stringify({
    email: `curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    disabled: Boolean(scenario.saDisabled)
  });
  const saKeysJson = JSON.stringify(
    Array.from({ length: scenario.saUserKeysCount ?? 0 }, (_, i) => ({ name: `key-${i}` }))
  );
  const roles = scenario.saRoles ?? ['roles/run.admin', 'roles/iam.serviceAccountUser', 'roles/artifactregistry.writer'];
  const projPolicyJson = JSON.stringify({
    bindings: roles.map(role => ({
      role,
      members: [`serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`]
    }))
  });

  // Mock gcloud CLI
  const gcloudScript = `#!/usr/bin/env bash
ARGS="$*"
if [[ "$ARGS" == *"auth print-access-token"* ]]; then
  echo "mock-gcp-access-token"
  exit 0
fi
if [[ "$ARGS" == *"workload-identity-pools describe"* ]]; then
  cat <<'EOF'
${wifPoolJson}
EOF
  exit 0
fi
if [[ "$ARGS" == *"workload-identity-pools providers describe"* ]]; then
  if [ "${scenario.wifProviderMissing ? '1' : '0'}" = "1" ]; then
    echo "ERROR: NOT_FOUND: provider does not exist" >&2
    exit 1
  fi
  cat <<'EOF'
${wifProviderJson}
EOF
  exit 0
fi
if [[ "$ARGS" == *"service-accounts get-iam-policy"* ]]; then
  cat <<'EOF'
${saIamPolicyJson}
EOF
  exit 0
fi
if [[ "$ARGS" == *"service-accounts describe"* ]]; then
  cat <<'EOF'
${saDescJson}
EOF
  exit 0
fi
if [[ "$ARGS" == *"service-accounts keys list"* ]]; then
  cat <<'EOF'
${saKeysJson}
EOF
  exit 0
fi
if [[ "$ARGS" == *"projects get-iam-policy"* ]]; then
  cat <<'EOF'
${projPolicyJson}
EOF
  exit 0
fi
if [[ "$ARGS" == *"run services describe curriculum-server"* ]]; then
  echo "https://curriculum-server-abc-ew.a.run.app"
  exit 0
fi
if [[ "$ARGS" == *"run services describe curriculum-flow"* ]]; then
  echo "https://curriculum-flow-xyz-ew.a.run.app"
  exit 0
fi
echo "Unexpected gcloud args: $ARGS" >&2
exit 1
`;
  writeFileSync(path.join(dir, 'gcloud'), gcloudScript, 'utf8');
  chmodSync(path.join(dir, 'gcloud'), 0o755);

  // Mock psql CLI
  const mMode = scenario.migration059Mode ?? 'match';
  let psqlBody = '';
  if (mMode === 'match') {
    psqlBody = `printf '59|applied|${M059_SHA256}\\n'\nexit 0`;
  } else if (mMode === 'unapplied') {
    psqlBody = `exit 0`;
  } else if (mMode === 'mismatch') {
    psqlBody = `printf '59|applied|${'0'.repeat(64)}\\n'\nexit 0`;
  } else if (mMode === 'duplicate') {
    psqlBody = `printf '59|applied|${M059_SHA256}\\n59|applied|${M059_SHA256}\\n'\nexit 0`;
  } else {
    psqlBody = `echo "psql: could not connect to server" >&2\nexit 2`;
  }
  writeFileSync(path.join(dir, 'psql'), `#!/usr/bin/env bash\n${psqlBody}\n`, 'utf8');
  chmodSync(path.join(dir, 'psql'), 0o755);

  // Mock gh CLI
  const ghProtJson = JSON.stringify({
    required_pull_request_reviews: { required_approving_review_count: 1 },
    required_status_checks: { contexts: ['CI'] }
  });
  const ghEnvJson = JSON.stringify({
    protection_rules: [{ type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User' }] }],
    deployment_branch_policy: { protected_branches: true }
  });
  const ghScript = `#!/usr/bin/env bash
ARGS="$*"
if [[ "$ARGS" == *"branches/main/protection"* ]]; then
  if [ "${scenario.ghProtected === false ? '1' : '0'}" = "1" ]; then
    echo "HTTP 404: Branch not protected" >&2
    exit 1
  fi
  cat <<'EOF'
${ghProtJson}
EOF
  exit 0
fi
if [[ "$ARGS" == *"/environments/"* ]]; then
  cat <<'EOF'
${ghEnvJson}
EOF
  exit 0
fi
exit 0
`;
  writeFileSync(path.join(dir, 'gh'), ghScript, 'utf8');
  chmodSync(path.join(dir, 'gh'), 0o755);

  // Mock curl CLI
  const bqCode = scenario.bqHttpCode ?? '200';
  const piamCode = scenario.piamHttpCode ?? '200';
  const domCode = scenario.domainsHttpCode ?? '200';
  const curlScript = `#!/usr/bin/env bash
ARGS="$*"
if [[ "$ARGS" == *"bigquery.googleapis.com"* ]]; then
  printf '%s' "${bqCode}"
  exit 0
fi
if [[ "$ARGS" == *"piam.example.ng"* ]]; then
  printf '%s' "${piamCode}"
  exit 0
fi
if [[ "$ARGS" == *"curriculumserver.com.ng"* ]] || [[ "$ARGS" == *"curriculumflow.com.ng"* ]]; then
  printf '%s' "${domCode}"
  exit 0
fi
printf '200'
exit 0
`;
  writeFileSync(path.join(dir, 'curl'), curlScript, 'utf8');
  chmodSync(path.join(dir, 'curl'), 0o755);

  return dir;
}

function runReadinessGate(shimDir: string, extraArgs: string[], extraEnv: Record<string, string | undefined> = {}) {
  const scriptPath = path.resolve(process.cwd(), 'scripts/verify-csiime-governed-readiness.sh');
  const env: Record<string, string> = {
    PATH: `${shimDir}:${process.env.PATH || '/usr/bin:/bin'}`,
    CSIIME_PIAM_VERIFY_ENDPOINT: 'https://piam.example.ng/api/verify',
    CSIIME_PIAM_API_TOKEN: 'test-token',
    DATABASE_URL: 'postgres://readonly:redacted@127.0.0.1:5432/curriculum_platform',
    GCP_BILLING_EXPORT_PROJECT_ID: PROJECT_ID,
    GCP_BILLING_EXPORT_DATASET: 'billing_export',
    GCP_BILLING_EXPORT_TABLE: 'gcp_billing_export_v1_01ABCD'
  };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const res = spawnSync('bash', [scriptPath, '--json', ...extraArgs], {
    cwd: process.cwd(),
    env,
    encoding: 'utf8'
  });
  const parsed = JSON.parse(res.stdout) as ReadinessRunJson;
  const byId = Object.fromEntries(parsed.checks.map(c => [c.id, c]));
  return { status: res.status, json: parsed, byId };
}

test('Objective 3: Readiness gate validates WIF, IAM least privilege, Migration 059 checksum, canonical Billing vars, and production/local-dev exit codes', () => {
  const tempDirs: string[] = [];
  const makeDir = (cfg: Parameters<typeof createReadinessShimDir>[0]) => {
    const d = createReadinessShimDir(cfg);
    tempDirs.push(d);
    return d;
  };

  try {
    // 1. All green in production mode -> exit 0, PRODUCTION_READY
    const allGood = runReadinessGate(makeDir({}), ['--mode=production']);
    assert.equal(allGood.status, 0, `Expected exit 0 when all checks pass: ${JSON.stringify(allGood.json.checks.filter(c => c.status !== 'PASS'))}`);
    assert.equal(allGood.json.overallStatus, 'PRODUCTION_READY');
    assert.equal(allGood.json.productionReady, true);
    assert.equal(allGood.byId.D1.status, 'PASS');
    assert.equal(allGood.byId.D2.status, 'PASS');
    assert.equal(allGood.byId.E2.status, 'PASS');
    assert.equal(allGood.byId.I2.status, 'PASS');

    // 2. Incorrect / overly broad WIF repository condition -> D1 FAIL, exit 1
    const badWifCond = runReadinessGate(
      makeDir({ wifAttributeCondition: 'assertion.repository == "other-org/other-repo" || assertion.repository == "beresdowds-afk/CurriculumServer-"' }),
      ['--mode=production']
    );
    assert.equal(badWifCond.status, 1);
    assert.equal(badWifCond.byId.D1.status, 'FAIL');

    // 3. Missing WIF provider -> D1 FAIL
    const missingProv = runReadinessGate(makeDir({ wifProviderMissing: true }), ['--mode=production']);
    assert.equal(missingProv.status, 1);
    assert.equal(missingProv.byId.D1.status, 'FAIL');

    // 4. Disabled WIF provider -> D1 FAIL
    const disabledProv = runReadinessGate(makeDir({ wifProviderDisabled: true, wifProviderState: 'DELETED' }), ['--mode=production']);
    assert.equal(disabledProv.status, 1);
    assert.equal(disabledProv.byId.D1.status, 'FAIL');

    // 5. Missing principalSet binding -> D1 FAIL
    const missingPrincipalSet = runReadinessGate(makeDir({ wifPrincipalSetPresent: false }), ['--mode=production']);
    assert.equal(missingPrincipalSet.status, 1);
    assert.equal(missingPrincipalSet.byId.D1.status, 'FAIL');

    // 6. Wrong deployment service account -> D2 FAIL
    const wrongSa = runReadinessGate(makeDir({}), ['--mode=production'], {
      DEPLOYER_SA: `rogue-deployer@${PROJECT_ID}.iam.gserviceaccount.com`
    });
    assert.equal(wrongSa.status, 1);
    assert.equal(wrongSa.byId.D2.status, 'FAIL');

    // 7. Excessive IAM roles (roles/editor) -> D2 FAIL
    const broadRoles = runReadinessGate(
      makeDir({ saRoles: ['roles/editor', 'roles/run.admin', 'roles/iam.serviceAccountUser', 'roles/artifactregistry.writer'] }),
      ['--mode=production']
    );
    assert.equal(broadRoles.status, 1);
    assert.equal(broadRoles.byId.D2.status, 'FAIL');
    assert.match(broadRoles.byId.D2.observed, /Excessive\/broad IAM roles/);

    // 8. Missing required least-privilege permissions -> D2 FAIL
    const missingPerms = runReadinessGate(makeDir({ saRoles: ['roles/viewer'] }), ['--mode=production']);
    assert.equal(missingPerms.status, 1);
    assert.equal(missingPerms.byId.D2.status, 'FAIL');
    assert.match(missingPerms.byId.D2.observed, /Missing required least-privilege roles/);

    // 9. Migration 059 unapplied -> E2 FAIL
    const unappliedM59 = runReadinessGate(makeDir({ migration059Mode: 'unapplied' }), ['--mode=production']);
    assert.equal(unappliedM59.status, 1);
    assert.equal(unappliedM59.byId.E2.status, 'FAIL');
    assert.match(unappliedM59.byId.E2.observed, /unapplied/i);

    // 10. Migration 059 checksum mismatch -> E2 FAIL
    const mismatchM59 = runReadinessGate(makeDir({ migration059Mode: 'mismatch' }), ['--mode=production']);
    assert.equal(mismatchM59.status, 1);
    assert.equal(mismatchM59.byId.E2.status, 'FAIL');
    assert.match(mismatchM59.byId.E2.observed, /checksum mismatch/i);

    // 11. Duplicate Migration 059 rows -> E2 FAIL
    const dupM59 = runReadinessGate(makeDir({ migration059Mode: 'duplicate' }), ['--mode=production']);
    assert.equal(dupM59.status, 1);
    assert.equal(dupM59.byId.E2.status, 'FAIL');
    assert.match(dupM59.byId.E2.observed, /Duplicate/i);

    // 12. Unavailable DB -> E2 UNVERIFIED (exit 2, NEVER PASS!)
    const dbDown = runReadinessGate(makeDir({ migration059Mode: 'db_unavailable' }), ['--mode=production']);
    assert.equal(dbDown.status, 2);
    assert.equal(dbDown.byId.E2.status, 'UNVERIFIED');
    assert.equal(dbDown.json.productionReady, false);

    // 13. Missing canonical billing vars -> I2 UNVERIFIED (exit 2)
    const missingBilling = runReadinessGate(makeDir({}), ['--mode=production'], {
      GCP_BILLING_EXPORT_PROJECT_ID: undefined,
      GCP_BILLING_EXPORT_DATASET: undefined,
      GCP_BILLING_EXPORT_TABLE: undefined
    });
    assert.equal(missingBilling.status, 2);
    assert.equal(missingBilling.byId.I2.status, 'UNVERIFIED');

    // 14. Legacy conflicting GCP_BILLING_BQ_* vars -> I2 FAIL (exit 1)
    const legacyBilling = runReadinessGate(makeDir({}), ['--mode=production'], {
      GCP_BILLING_EXPORT_PROJECT_ID: undefined,
      GCP_BILLING_EXPORT_DATASET: undefined,
      GCP_BILLING_EXPORT_TABLE: undefined,
      GCP_BILLING_BQ_PROJECT_ID: PROJECT_ID,
      GCP_BILLING_BQ_DATASET: 'billing',
      GCP_BILLING_BQ_TABLE: 'export'
    });
    assert.equal(legacyBilling.status, 1);
    assert.equal(legacyBilling.byId.I2.status, 'FAIL');

    // 15. Billing export connection failure (BigQuery HTTP 403) -> I2 FAIL (never PASS on env vars alone!)
    const bqFail = runReadinessGate(makeDir({ bqHttpCode: '403' }), ['--mode=production']);
    assert.equal(bqFail.status, 1);
    assert.equal(bqFail.byId.I2.status, 'FAIL');

    // 16. Local-dev mode returns exit 0 with explicit LOCAL_DEV_ONLY_NOT_PRODUCTION_READY
    const localDev = runReadinessGate(makeDir({ wifProviderMissing: true, migration059Mode: 'unapplied' }), ['--mode=local-dev']);
    assert.equal(localDev.status, 0);
    assert.equal(localDev.json.overallStatus, 'LOCAL_DEV_ONLY_NOT_PRODUCTION_READY');
    assert.equal(localDev.json.productionReady, false);
    assert.equal(localDev.byId.D1.status, 'NOT_APPLICABLE');
    assert.equal(localDev.byId.E2.status, 'NOT_APPLICABLE');
    assert.equal(localDev.byId.I2.status, 'NOT_APPLICABLE');
  } finally {
    for (const d of tempDirs) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});
