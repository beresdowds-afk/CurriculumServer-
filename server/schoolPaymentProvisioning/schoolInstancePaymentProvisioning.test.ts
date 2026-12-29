/**
 * Comprehensive Verification Suite for `school-instance-payment-provisioning`:
 *  - Full Cloud Run Job lifecycle (provision, idempotent replay, conflict, update,
 *    suspend, resume, deprovision) with SCME coordination & durable audit trail.
 *  - Strict 5-workload separation & anti-bypass security controls:
 *    - Rejects raw PSP credentials / Secret Manager override fields.
 *    - Rejects shared/central SAs including `school-payment-provisioner` and
 *      `school-payment-deployer` for per-school runtime jobs.
 *    - Enforces 1:1 dedicated SA exclusivity across schools.
 *    - Rejects `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY` (central provisioner boundary).
 *    - Enforces Google OIDC authentication & strict caller SA allowlist on HTTP API.
 *    - Verifies PostgreSQL parameterized queries target `school_finance.*` only (never `billing.*`).
 *    - Verifies Cloud Run manifest, Dockerfile, Cloud Build pipeline, and
 *      `identityAndWifGovernance.ts` registration compliance.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import type { ProvisionSchoolPaymentRuntimeJobContract } from '../../packages/shared-types/src/schoolPaymentProvisioning';
import {
  CANONICAL_DEPLOYER_SERVICE_ACCOUNT,
  CANONICAL_RUNTIME_SERVICE_ACCOUNT,
  createSchoolPaymentProvisioningRuntime
} from '../../apps/school-instance-payment-provisioning/server';
import {
  InMemoryCloudRunJobOrchestrator,
  InMemorySchoolPaymentJobRegistry,
  PostgresSchoolPaymentJobRegistry,
  SchoolInstancePaymentProvisioningService,
  SchoolPaymentProvisioningServiceError,
  buildCloudRunJobV2Payload,
  type ScmeLifecycleCoordinator,
  type ScmeLifecycleSyncInput
} from './index';
import { buildExpectedScmeOwnershipRef } from '../schoolPaymentRuntime/schoolPaymentRuntimeProvisioningService';
import { buildSchoolPaymentPolicyRef } from '../scme/schoolPaymentCredentialService';
import {
  CANONICAL_SCHOOL_PAYMENT_DEPLOYER_SA,
  CANONICAL_SCHOOL_PAYMENT_PROVISIONER_SA,
  PRODUCTION_IDENTITY_OWNERSHIP_MATRIX,
  SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD_PATTERN,
  auditRepositoryIdentityAndWorkflowCompliance
} from '../security/identityAndWifGovernance';

const PROJECT_ID = 'curious-subject-477114-e4';
const REGION = 'europe-west1';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = 'inst-alpha-001';
const SA_A = `school-pay-alpha@${PROJECT_ID}.iam.gserviceaccount.com`;

const TENANT_B = '33333333-3333-4333-8333-333333333333';
const SCHOOL_B = '44444444-4444-4444-8444-444444444444';
const INSTANCE_B = 'inst-beta-002';

const DIGEST_V1 =
  `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-registry/school-payment-provider-runtime@sha256:` +
  'a'.repeat(64);
const DIGEST_V2 =
  `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-registry/school-payment-provider-runtime@sha256:` +
  'b'.repeat(64);

const BACKEND_CALLER = `backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`;

function makeValidContract(
  overrides: Partial<ProvisionSchoolPaymentRuntimeJobContract> = {}
): ProvisionSchoolPaymentRuntimeJobContract {
  const tenantId = overrides.tenantId ?? TENANT_A;
  const schoolId = overrides.schoolId ?? SCHOOL_A;
  const schoolInstanceId = overrides.schoolInstanceId ?? INSTANCE_A;
  return {
    schemaVersion: 1,
    action: 'provision_job',
    operationId: 'op-prov-001',
    idempotencyKey: 'idem-prov-001',
    correlationId: 'corr-prov-001',
    tenantId,
    schoolId,
    schoolInstanceId,
    schoolSlug: 'alpha-academy',
    projectId: PROJECT_ID,
    region: REGION,
    deploymentEnvironment: 'production',
    providerEnvironment: 'live',
    requestedFeature: 'school_finance',
    requestedCapability: 'school_payment_provider_management',
    featureVersion: '2.4.0',
    billingGateSatisfied: true,
    scmeOwnershipRef: buildExpectedScmeOwnershipRef({ tenantId, schoolId, schoolInstanceId }),
    scmePolicyRef: buildSchoolPaymentPolicyRef({ tenantId, schoolId, schoolInstanceId }),
    runtimeServiceAccountEmail: SA_A,
    runtimeImageDigest: DIGEST_V1,
    allowedProviders: ['paystack', 'flutterwave'],
    allowedOperations: ['verify_transaction', 'reconcile_transactions'],
    timeoutSeconds: 300,
    maxRetries: 2,
    cpuLimit: '1',
    memoryLimit: '512Mi',
    batchSize: 25,
    requestedBy: 'platform-admin@curriculumserver.com.ng',
    ...overrides
  };
}

function createRecordingScmeCoordinator(): {
  coordinator: ScmeLifecycleCoordinator;
  calls: ScmeLifecycleSyncInput[];
} {
  const calls: ScmeLifecycleSyncInput[] = [];
  return {
    calls,
    coordinator: {
      syncSchoolPaymentLifecycle: async input => {
        calls.push(input);
        return {
          bindingId: `scme-bind-${input.schoolInstanceId}`,
          policyRef: buildSchoolPaymentPolicyRef({
            tenantId: input.tenantId,
            schoolId: input.schoolId,
            schoolInstanceId: input.schoolInstanceId
          })
        };
      }
    }
  };
}

test('1. Full lifecycle: provision -> idempotent replay -> update -> suspend -> resume -> deprovision with SCME sync & audit trail', async () => {
  const registry = new InMemorySchoolPaymentJobRegistry();
  const orchestrator = new InMemoryCloudRunJobOrchestrator();
  const scme = createRecordingScmeCoordinator();
  const service = new SchoolInstancePaymentProvisioningService(
    registry,
    orchestrator,
    scme.coordinator
  );
  const caller = { callerServiceAccount: BACKEND_CALLER, correlationId: 'corr-1' };

  // Provision
  const contract = makeValidContract();
  const provisioned = await service.provisionJob(contract, caller);
  assert.equal(provisioned.idempotentReplay, false);
  assert.equal(provisioned.scmeSynchronized, true);
  assert.equal(provisioned.record.jobLifecycleStatus, 'active');
  assert.equal(provisioned.record.featureInstallationState, 'active');
  assert.equal(provisioned.record.jobSpec.cloudRunJobName, 'school-pay-rt-alpha-academy');
  assert.equal(
    provisioned.record.jobSpec.cloudRunJobResourceRef,
    `projects/${PROJECT_ID}/locations/${REGION}/jobs/school-pay-rt-alpha-academy`
  );
  assert.equal(provisioned.record.orchestratorGeneration, 1);

  const cloudJob = orchestrator.inspectJob(provisioned.record.jobSpec.cloudRunJobResourceRef);
  assert.equal(cloudJob?.state, 'active');
  assert.equal(JSON.stringify(cloudJob?.payload).includes('sk_live_'), false);

  // Idempotent replay with same idempotencyKey
  const replay = await service.provisionJob(contract, caller);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.record.recordId, provisioned.record.recordId);

  // Update image digest & allowedProviders
  const updated = await service.updateJob(
    {
      schemaVersion: 1,
      action: 'update_job',
      operationId: 'op-upd-002',
      idempotencyKey: 'idem-upd-002',
      correlationId: 'corr-upd-002',
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      schoolInstanceId: INSTANCE_A,
      providerEnvironment: 'live',
      runtimeImageDigest: DIGEST_V2,
      allowedProviders: ['paystack', 'flutterwave', 'opay'],
      reason: 'Upgrade runtime digest and enable OPay',
      requestedBy: 'ops@curriculumserver.com.ng'
    },
    caller
  );
  assert.equal(updated.record.jobSpec.runtimeImageDigest, DIGEST_V2);
  assert.deepEqual(updated.record.allowedProviders, ['paystack', 'flutterwave', 'opay']);
  assert.equal(updated.record.orchestratorGeneration, 2);

  // Suspend
  const suspended = await service.transitionLifecycle(
    {
      schemaVersion: 1,
      action: 'suspend_job',
      operationId: 'op-sus-003',
      idempotencyKey: 'idem-sus-003',
      correlationId: 'corr-sus-003',
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      schoolInstanceId: INSTANCE_A,
      providerEnvironment: 'live',
      reason: 'Temporary billing hold',
      requestedBy: 'ops@curriculumserver.com.ng'
    },
    caller
  );
  assert.equal(suspended.record.jobLifecycleStatus, 'suspended');
  assert.equal(suspended.record.featureInstallationState, 'suspended');
  assert.ok(suspended.record.suspendedAt);
  assert.equal(
    orchestrator.inspectJob(provisioned.record.jobSpec.cloudRunJobResourceRef)?.state,
    'suspended'
  );
  assert.equal(scme.calls[scme.calls.length - 1].featureInstallationState, 'suspended');

  // Resume
  const resumed = await service.transitionLifecycle(
    {
      schemaVersion: 1,
      action: 'resume_job',
      operationId: 'op-res-004',
      idempotencyKey: 'idem-res-004',
      correlationId: 'corr-res-004',
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      schoolInstanceId: INSTANCE_A,
      providerEnvironment: 'live',
      reason: 'Billing hold cleared',
      requestedBy: 'ops@curriculumserver.com.ng'
    },
    caller
  );
  assert.equal(resumed.record.jobLifecycleStatus, 'active');
  assert.equal(resumed.record.suspendedAt, null);
  assert.equal(scme.calls[scme.calls.length - 1].featureInstallationState, 'active');

  // Deprovision
  const deprovisioned = await service.transitionLifecycle(
    {
      schemaVersion: 1,
      action: 'deprovision_job',
      operationId: 'op-dep-005',
      idempotencyKey: 'idem-dep-005',
      correlationId: 'corr-dep-005',
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      schoolInstanceId: INSTANCE_A,
      providerEnvironment: 'live',
      reason: 'School offboarded',
      requestedBy: 'ops@curriculumserver.com.ng'
    },
    caller
  );
  assert.equal(deprovisioned.record.jobLifecycleStatus, 'deprovisioned');
  assert.equal(deprovisioned.record.featureInstallationState, 'deprovisioned');
  assert.ok(deprovisioned.record.deprovisionedAt);
  assert.equal(
    orchestrator.inspectJob(provisioned.record.jobSpec.cloudRunJobResourceRef)?.state,
    'deleted'
  );
  assert.equal(scme.calls[scme.calls.length - 1].featureInstallationState, 'deprovisioned');

  // Updating a deprovisioned job must fail closed
  await assert.rejects(
    () =>
      service.updateJob(
        {
          schemaVersion: 1,
          action: 'update_job',
          operationId: 'op-upd-after-dep',
          idempotencyKey: 'idem-upd-after-dep',
          correlationId: 'corr-upd-after-dep',
          tenantId: TENANT_A,
          schoolId: SCHOOL_A,
          schoolInstanceId: INSTANCE_A,
          providerEnvironment: 'live',
          reason: 'Should fail',
          requestedBy: 'ops@curriculumserver.com.ng'
        },
        caller
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningServiceError &&
      err.code === 'INVALID_STATE_TRANSITION'
  );

  // Audit log captures all 6 operations (provision + replay + update + suspend + resume + deprovision)
  const audits = await service.listAuditEvents({
    tenantId: TENANT_A,
    schoolInstanceId: INSTANCE_A
  });
  assert.equal(audits.length, 6);
});

test('2. Security boundaries: rejects raw secrets, shared/central/provisioning SAs, cross-school SA reuse, mutable :latest image, and unimplemented providers', async () => {
  const registry = new InMemorySchoolPaymentJobRegistry();
  const orchestrator = new InMemoryCloudRunJobOrchestrator();
  const service = new SchoolInstancePaymentProvisioningService(registry, orchestrator);
  const caller = { callerServiceAccount: BACKEND_CALLER, correlationId: 'corr-sec' };

  // Raw PSP secret field smuggled into contract
  await assert.rejects(
    () =>
      service.provisionJob(
        {
          ...makeValidContract(),
          ...({ secretKey: 'sk_live_forbidden_value' } as Record<string, unknown>)
        } as ProvisionSchoolPaymentRuntimeJobContract,
        caller
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningServiceError &&
      err.code === 'SECRET_PAYLOAD_FORBIDDEN'
  );

  // Forbidden SAs (including school-payment-provisioner and school-payment-deployer themselves!)
  for (const forbiddenSa of [
    CANONICAL_SCHOOL_PAYMENT_PROVISIONER_SA,
    CANONICAL_SCHOOL_PAYMENT_DEPLOYER_SA,
    `payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `billing-payments-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `scme-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `vertex-express@${PROJECT_ID}.iam.gserviceaccount.com`
  ]) {
    await assert.rejects(
      () =>
        service.provisionJob(
          makeValidContract({
            idempotencyKey: `idem-bad-sa-${forbiddenSa}`,
            runtimeServiceAccountEmail: forbiddenSa
          }),
          caller
        ),
      (err: unknown) =>
        err instanceof SchoolPaymentProvisioningServiceError &&
        err.code === 'FORBIDDEN_RUNTIME_IDENTITY'
    );
  }

  // Mutable :latest image tag rejected
  await assert.rejects(
    () =>
      service.provisionJob(
        makeValidContract({
          idempotencyKey: 'idem-latest',
          runtimeImageDigest: `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-registry/school-payment-provider-runtime:latest`
        }),
        caller
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningServiceError &&
      err.code === 'INVALID_PROVISIONING_CONTRACT'
  );

  // Unimplemented provider rejected honestly
  await assert.rejects(
    () =>
      service.provisionJob(
        makeValidContract({
          idempotencyKey: 'idem-unimpl',
          allowedProviders: ['stripe' as unknown as 'paystack']
        }),
        caller
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningServiceError &&
      err.code === 'UNIMPLEMENTED_PROVIDER'
  );

  // Provision School A, then attempt to reuse School A's SA for School B -> 409 FORBIDDEN_RUNTIME_IDENTITY
  await service.provisionJob(makeValidContract(), caller);
  await assert.rejects(
    () =>
      service.provisionJob(
        makeValidContract({
          tenantId: TENANT_B,
          schoolId: SCHOOL_B,
          schoolInstanceId: INSTANCE_B,
          schoolSlug: 'beta-school',
          idempotencyKey: 'idem-school-b',
          runtimeServiceAccountEmail: SA_A
        }),
        caller
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningServiceError &&
      err.code === 'FORBIDDEN_RUNTIME_IDENTITY' &&
      err.httpStatus === 409
  );

  // Orchestrator refuses any Cloud Run job name outside per-school `school-pay-rt-*` prefix
  assert.throws(
    () =>
      buildCloudRunJobV2Payload(
        {
          tenantId: TENANT_A,
          schoolId: SCHOOL_A,
          schoolInstanceId: INSTANCE_A,
          schoolSlug: 'alpha-academy',
          providerEnvironment: 'live',
          scmeOwnershipRef: buildExpectedScmeOwnershipRef({
            tenantId: TENANT_A,
            schoolId: SCHOOL_A,
            schoolInstanceId: INSTANCE_A
          }),
          scmePolicyRef: buildSchoolPaymentPolicyRef({
            tenantId: TENANT_A,
            schoolId: SCHOOL_A,
            schoolInstanceId: INSTANCE_A
          }),
          jobSpec: {
            cloudRunJobName: 'curriculum-payment-provider-provisioner',
            cloudRunJobResourceRef: `projects/${PROJECT_ID}/locations/${REGION}/jobs/curriculum-payment-provider-provisioner`,
            projectId: PROJECT_ID,
            region: REGION,
            runtimeServiceAccountEmail: SA_A,
            runtimeImageDigest: DIGEST_V1,
            timeoutSeconds: 300,
            maxRetries: 2,
            cpuLimit: '1',
            memoryLimit: '512Mi',
            batchSize: 25
          }
        },
        'active'
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningServiceError &&
      err.code === 'PROVISIONER_BOUNDARY_VIOLATION'
  );
});

test('3. HTTP service enforces OIDC auth, caller SA allowlist, fail-closed /readyz, and central provisioner boundary', async () => {
  // Refuses startup when PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY is injected
  assert.throws(
    () =>
      createSchoolPaymentProvisioningRuntime({
        env: { PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY: 'forbidden-central-key' },
        registry: new InMemorySchoolPaymentJobRegistry(),
        orchestrator: new InMemoryCloudRunJobOrchestrator()
      }),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningServiceError &&
      err.code === 'PROVISIONER_BOUNDARY_VIOLATION'
  );

  // Unconfigured runtime fails closed on /readyz (503)
  const unreadyRuntime = createSchoolPaymentProvisioningRuntime({
    env: {},
    registry: null,
    orchestrator: null
  });
  const unreadyStatus = await unreadyRuntime.evaluateReadiness();
  assert.equal(unreadyStatus.ready, false);

  // Ready runtime with mocked OIDC verifier
  const registry = new InMemorySchoolPaymentJobRegistry();
  const orchestrator = new InMemoryCloudRunJobOrchestrator();
  const runtime = createSchoolPaymentProvisioningRuntime({
    env: {},
    registry,
    orchestrator,
    verifyServiceToken: async (token, audience) => {
      if (token === 'backend-token') {
        return {
          email: BACKEND_CALLER,
          subject: 'sub-backend',
          audience
        };
      }
      if (token === 'frontend-token') {
        return {
          email: `cf-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
          subject: 'sub-frontend',
          audience
        };
      }
      return undefined;
    }
  });

  const server = http.createServer(runtime.app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // /healthz & /readyz
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const readyRes = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);

    // Unauthenticated operational call -> 401
    const unauthRes = await fetch(`${baseUrl}/api/v1/school-payment-provisioning/boundary`);
    assert.equal(unauthRes.status, 401);

    // Frontend caller -> 403
    const frontendRes = await fetch(`${baseUrl}/api/v1/school-payment-provisioning/boundary`, {
      headers: { Authorization: 'Bearer frontend-token' }
    });
    assert.equal(frontendRes.status, 403);

    // Authorized backend-runtime -> 200 boundary + 201 provision + 200 get + 200 suspend
    const boundaryRes = await fetch(`${baseUrl}/api/v1/school-payment-provisioning/boundary`, {
      headers: { 'X-Serverless-Authorization': 'Bearer backend-token' }
    });
    assert.equal(boundaryRes.status, 200);
    const boundaryJson = (await boundaryRes.json()) as {
      runtimeServiceAccount: string;
      deployerServiceAccount: string;
    };
    assert.equal(boundaryJson.runtimeServiceAccount, CANONICAL_RUNTIME_SERVICE_ACCOUNT);
    assert.equal(boundaryJson.deployerServiceAccount, CANONICAL_DEPLOYER_SERVICE_ACCOUNT);

    const createRes = await fetch(`${baseUrl}/api/v1/school-payment-provisioning/jobs`, {
      method: 'POST',
      headers: {
        'X-Serverless-Authorization': 'Bearer backend-token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(makeValidContract())
    });
    assert.equal(createRes.status, 201);

    const getRes = await fetch(
      `${baseUrl}/api/v1/school-payment-provisioning/jobs/${INSTANCE_A}?tenantId=${TENANT_A}&providerEnvironment=live`,
      { headers: { 'X-Serverless-Authorization': 'Bearer backend-token' } }
    );
    assert.equal(getRes.status, 200);

    const suspendRes = await fetch(
      `${baseUrl}/api/v1/school-payment-provisioning/jobs/${INSTANCE_A}/suspend`,
      {
        method: 'POST',
        headers: {
          'X-Serverless-Authorization': 'Bearer backend-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          operationId: 'op-http-sus',
          idempotencyKey: 'idem-http-sus',
          tenantId: TENANT_A,
          schoolId: SCHOOL_A,
          providerEnvironment: 'live',
          reason: 'HTTP suspend check',
          requestedBy: 'ops@curriculumserver.com.ng'
        })
      }
    );
    assert.equal(suspendRes.status, 200);
    const suspendJson = (await suspendRes.json()) as {
      record: { jobLifecycleStatus: string };
    };
    assert.equal(suspendJson.record.jobLifecycleStatus, 'suspended');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('4. Durable PostgreSQL registry uses strictly parameterized school_finance.* SQL and never touches billing.*', async () => {
  const executedSql: string[] = [];
  const storedRows = new Map<string, Record<string, unknown>>();
  const auditRows: Record<string, unknown>[] = [];

  const pgQuery: DatabasePool['query'] = async (sql, params = []) => {
    const normalized = String(sql).replace(/\s+/g, ' ').trim();
    executedSql.push(normalized);
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT 1|SELECT set_config)/i.test(normalized)) {
      return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as never;
    }
    if (/INSERT INTO school_finance\.payment_runtime_provisioning/i.test(normalized)) {
      const p = params as unknown[];
      storedRows.set(`${p[1]}::${p[3]}::${p[5]}`, {
        id: p[0],
        tenant_id: p[1],
        school_id: p[2],
        school_instance_id: p[3],
        deployment_environment: p[4],
        provider_environment: p[5],
        requested_feature: p[6],
        requested_capability: p[7],
        feature_version: p[8],
        feature_installation_state: p[9],
        billing_gate_satisfied: p[10],
        scme_ownership_ref: p[11],
        scme_policy_ref: p[12],
        scme_binding_id: p[13],
        project_id: p[14],
        runtime_service_account_email: p[15],
        runtime_job_ref: p[16],
        allowed_providers: p[17],
        allowed_operations: p[18],
        financial_approval_state_jsonb: JSON.parse(String(p[19])),
        operation_id: p[20],
        idempotency_key: p[21],
        correlation_id: p[22],
        provisioned_by: p[23],
        created_at: p[24],
        updated_at: p[25]
      });
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] } as never;
    }
    if (/SELECT \* FROM school_finance\.payment_runtime_provisioning WHERE tenant_id = \$1 AND school_instance_id = \$2/i.test(normalized)) {
      const p = params as unknown[];
      const row = storedRows.get(`${p[0]}::${p[1]}::${p[2]}`);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0, command: 'SELECT', oid: 0, fields: [] } as never;
    }
    if (/SELECT \* FROM school_finance\.payment_runtime_provisioning WHERE tenant_id = \$1 AND idempotency_key = \$2/i.test(normalized)) {
      const p = params as unknown[];
      const row = Array.from(storedRows.values()).find(
        r => r.tenant_id === p[0] && r.idempotency_key === p[1]
      );
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0, command: 'SELECT', oid: 0, fields: [] } as never;
    }
    if (/SELECT \* FROM school_finance\.payment_runtime_provisioning WHERE lower\(runtime_service_account_email\)/i.test(normalized)) {
      const p = params as unknown[];
      const row = Array.from(storedRows.values()).find(
        r => String(r.runtime_service_account_email).toLowerCase() === String(p[0]).toLowerCase()
      );
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0, command: 'SELECT', oid: 0, fields: [] } as never;
    }
    if (/INSERT INTO school_finance\.payment_runtime_audit_events/i.test(normalized)) {
      const p = params as unknown[];
      auditRows.push({ audit_id: p[0], operation: p[10], status: p[11] });
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] } as never;
    }
    throw new Error(`Unhandled SQL in mock PG pool: ${normalized}`);
  };

  const client: DatabaseClient = { query: pgQuery, release: () => undefined };
  const pool: DatabasePool = {
    query: pgQuery,
    connect: async () => client,
    end: async () => undefined,
    on: () => pool
  };

  const pgRegistry = new PostgresSchoolPaymentJobRegistry(pool);
  const orchestrator = new InMemoryCloudRunJobOrchestrator();
  const service = new SchoolInstancePaymentProvisioningService(pgRegistry, orchestrator);

  const created = await service.provisionJob(makeValidContract(), {
    callerServiceAccount: BACKEND_CALLER,
    correlationId: 'corr-pg'
  });
  assert.equal(created.record.jobLifecycleStatus, 'active');

  const reloaded = await pgRegistry.getByScope({
    tenantId: TENANT_A,
    schoolInstanceId: INSTANCE_A,
    providerEnvironment: 'live'
  });
  assert.ok(reloaded);
  assert.equal(reloaded.jobSpec.cloudRunJobName, 'school-pay-rt-alpha-academy');
  assert.equal(reloaded.jobSpec.runtimeImageDigest, DIGEST_V1);
  assert.equal(auditRows.length, 1);

  for (const sql of executedSql) {
    assert.equal(/\bbilling\./i.test(sql), false, `Provisioning registry must never touch billing.*: ${sql}`);
  }
});

test('5. Repository artifacts, IAM ownership matrix, Cloud Run manifest, Dockerfile, and Cloud Build pipeline pass governance audit', () => {
  const repoRoot = process.cwd();

  for (const rel of [
    'apps/school-instance-payment-provisioning/server.ts',
    'apps/school-instance-payment-provisioning/Dockerfile',
    'deploy/cloud-run/school-instance-payment-provisioning-service.yaml',
    'deploy/cloud-build/deploy-school-instance-payment-provisioning.cloudbuild.yaml',
    'packages/shared-types/src/schoolPaymentProvisioning.ts',
    'server/schoolPaymentProvisioning/index.ts',
    'docs/architecture/SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE.md'
  ]) {
    assert.equal(fs.existsSync(path.join(repoRoot, rel)), true, `Missing required artifact: ${rel}`);
  }

  const runtimeRow = PRODUCTION_IDENTITY_OWNERSHIP_MATRIX.find(
    r => r.serviceAccountEmail === CANONICAL_SCHOOL_PAYMENT_PROVISIONER_SA
  );
  const deployerRow = PRODUCTION_IDENTITY_OWNERSHIP_MATRIX.find(
    r => r.serviceAccountEmail === CANONICAL_SCHOOL_PAYMENT_DEPLOYER_SA
  );
  assert.ok(runtimeRow, 'school-payment-provisioner must be registered in PRODUCTION_IDENTITY_OWNERSHIP_MATRIX');
  assert.ok(deployerRow, 'school-payment-deployer must be registered in PRODUCTION_IDENTITY_OWNERSHIP_MATRIX');
  assert.equal(runtimeRow.category, 'runtime');
  assert.equal(deployerRow.category, 'deployer');

  assert.equal(
    SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD_PATTERN.forbiddenServiceAccounts.includes(
      CANONICAL_SCHOOL_PAYMENT_PROVISIONER_SA
    ),
    true
  );
  assert.equal(
    SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD_PATTERN.forbiddenServiceAccounts.includes(
      CANONICAL_SCHOOL_PAYMENT_DEPLOYER_SA
    ),
    true
  );

  const audit = auditRepositoryIdentityAndWorkflowCompliance(repoRoot);
  assert.equal(
    audit.compliant,
    true,
    `Repository identity & workflow audit failed: ${audit.violations.join('; ')}`
  );
});
