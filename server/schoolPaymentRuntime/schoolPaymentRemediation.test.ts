/**
 * Comprehensive 16-Scenario Verification Suite:
 * School-Instance Payment Provider Feature Ownership, Provisioning Contract,
 * SCME-Governed Google Secret Manager Access, Durable PostgreSQL Runtime Store,
 * Honest Provider Capabilities, and Route/UI Security Boundaries.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import http from 'node:http';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import {
  InMemoryScmeSecretManagerAdapter,
  evaluateIamBindingsLeastPrivilege
} from '../scme/secretManagerAdapter';
import { ScmeEncryptionProvider } from '../scme/encryptionProvider';
import {
  InMemoryScmeSchoolPaymentCredentialRepository,
  SCHOOL_PAYMENT_ASSERTION_AUDIENCE,
  SCHOOL_PAYMENT_ASSERTION_ISSUER,
  ScmeSchoolPaymentCredentialService,
  SchoolPaymentCredentialError,
  buildSchoolPaymentPolicyRef,
  signSchoolPaymentWorkloadAssertion,
  type SchoolPaymentAdminActor
} from '../scme/schoolPaymentCredentialService';
import {
  FULL_SCHOOL_PAYMENT_PROVIDER_CATALOG,
  isSupportedSchoolPaymentProvider,
  listAllSchoolPaymentCatalogCapabilities
} from '../scme/schoolPaymentCredentialCatalog';
import { createSchoolPaymentCredentialsRouter } from './schoolPaymentCredentialsRoutes';
import {
  InMemorySchoolIdentityBindingRegistry
} from './schoolPaymentIdentityResolver';
import {
  InMemorySchoolPaymentRuntimeProvisioningStore,
  PostgresSchoolPaymentRuntimeStore,
  createDurableSchoolPaymentRuntimeStoreFromEnv
} from './postgresSchoolPaymentRuntimeStore';
import {
  SchoolPaymentProvisioningContractError,
  SchoolPaymentRuntimeProvisioningService,
  buildExpectedScmeOwnershipRef,
  validateSchoolInstancePaymentProvisioningContract
} from './schoolPaymentRuntimeProvisioningService';
import { runSchoolPaymentRuntimeJob } from './schoolPaymentRuntimeJob';
import { CANONICAL_SCHOOL_FEATURES } from '../../src/data/canonicalSchoolFeatureCatalog';
import { PRODUCTION_CAPABILITIES } from '../capabilities/productionCapabilityRegistry';
import {
  INITIAL_REGISTERED_APPLICATIONS,
  INITIAL_REGISTERED_FEATURES
} from '../../src/data/applicationRegistryData';
import { SchoolPaymentProvidersPanel } from '../../src/components/SchoolPaymentProvidersPanel';
import type { SchoolInstancePaymentCapabilityProvisioningContract } from '../../packages/shared-types/src/schoolPaymentCredentials';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';

const PROJECT_ID = 'curriculum-server-prod-test';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = 'inst-school-alpha';
const SA_A = `pay-rt-school-alpha@${PROJECT_ID}.iam.gserviceaccount.com`;

const TENANT_B = '33333333-3333-4333-8333-333333333333';
const SCHOOL_B = '44444444-4444-4444-8444-444444444444';
const INSTANCE_B = 'inst-school-beta';
const SA_B = `pay-rt-school-beta@${PROJECT_ID}.iam.gserviceaccount.com`;

const ASSERTION_SIGNING_SECRET = 'scme-remediation-test-signing-secret-at-least-32-chars';

const PAYSTACK_TEST_PUBLIC = 'pk_test_1234567890abcdef1234567890abcdef';
const PAYSTACK_TEST_SECRET = 'sk_test_super_secret_alpha_9988776655443322';
const PAYSTACK_TEST_WEBHOOK = 'whsec_test_alpha_secret_5544332211';
const PAYSTACK_LIVE_PUBLIC = 'pk_live_1234567890abcdef1234567890abcdef';
const PAYSTACK_LIVE_SECRET = 'sk_live_super_secret_alpha_1122334455667788';

const ACTOR_A: SchoolPaymentAdminActor = {
  userId: 'user-admin-a',
  tenantId: TENANT_A,
  schoolId: SCHOOL_A,
  schoolInstanceId: INSTANCE_A,
  roleCode: 'school_admin',
  correlationId: 'corr-remediation-a'
};

const ACTOR_B: SchoolPaymentAdminActor = {
  userId: 'user-admin-b',
  tenantId: TENANT_B,
  schoolId: SCHOOL_B,
  schoolInstanceId: INSTANCE_B,
  roleCode: 'school_admin',
  correlationId: 'corr-remediation-b'
};

function createBrokeredScmeFixture() {
  const repository = new InMemoryScmeSchoolPaymentCredentialRepository();
  const secretManager = new InMemoryScmeSecretManagerAdapter(PROJECT_ID);
  const encryptionProvider = new ScmeEncryptionProvider();
  const service = new ScmeSchoolPaymentCredentialService({
    repository,
    encryptionProvider,
    secretManager,
    gcpProjectId: PROJECT_ID,
    workloadAssertionSigningSecret: ASSERTION_SIGNING_SECRET,
    requireKmsEnvelope: false,
    connectionVerifier: async ({ provider, environment }) => ({
      verified: provider !== 'bank_transfer',
      supported: provider !== 'bank_transfer',
      outcome: provider === 'bank_transfer' ? 'unsupported' : 'verified',
      providerStatus: provider === 'bank_transfer' ? 'manual_verification_required' : 'verified',
      accountReference: `acct_${provider}_${environment}`,
      message:
        provider === 'bank_transfer'
          ? 'Bank transfer requires manual settlement verification.'
          : `${provider} (${environment}) credentials verified against provider test stub.`
    })
  });
  const identityRegistry = new InMemorySchoolIdentityBindingRegistry();
  const durableStore = new InMemorySchoolPaymentRuntimeProvisioningStore();
  const provisioning = new SchoolPaymentRuntimeProvisioningService(
    service,
    identityRegistry,
    ASSERTION_SIGNING_SECRET,
    durableStore
  );
  return { repository, secretManager, service, identityRegistry, durableStore, provisioning };
}

function makePrincipal(
  tenantId: string,
  schoolId: string,
  userId: string,
  roleCode = 'school_admin'
): AuthorizedPrincipal {
  return {
    userId,
    tenantId,
    tenant: { tenantId, schema: 'production', schoolId } as unknown as AuthorizedPrincipal['tenant'],
    grants: [
      {
        roleCode,
        permissions: [
          PERMISSIONS.schoolFinanceSettlementRead,
          PERMISSIONS.schoolFinanceSettlementManage
        ],
        scopes: [{ resourceType: 'school', resourceId: schoolId }]
      }
    ]
  } as unknown as AuthorizedPrincipal;
}

async function createRouteHarness(
  service: ScmeSchoolPaymentCredentialService,
  principalByToken: Record<string, AuthorizedPrincipal>
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const auth = req.headers.authorization || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (token && principalByToken[token]) {
      req.authorizedPrincipal = principalByToken[token];
    }
    next();
  });

  app.use(
    '/api/v1',
    createSchoolPaymentCredentialsRouter({
      getPool: () => undefined,
      authorizationMiddleware: {
        requirePermission: () => (req, res, next) => {
          if (!req.authorizedPrincipal) {
            res.status(401).json({ success: false, code: 'UNAUTHENTICATED' });
            return;
          }
          next();
        }
      },
      getCredentialService: () => service,
      resolveOwnedSchool: async (principal, schoolId) => {
        if (principal.tenantId === TENANT_A && schoolId === SCHOOL_A) {
          return { schoolId: SCHOOL_A, schoolInstanceId: INSTANCE_A };
        }
        if (principal.tenantId === TENANT_B && schoolId === SCHOOL_B) {
          return { schoolId: SCHOOL_B, schoolInstanceId: INSTANCE_B };
        }
        return null;
      }
    })
  );

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const request = async (
    method: string,
    path: string,
    options: { token?: string; body?: Record<string, unknown> } = {}
  ) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {})
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {})
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, rawText: text };
  };

  return {
    request,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

function buildValidProvisioningContract(
  overrides: Partial<SchoolInstancePaymentCapabilityProvisioningContract> = {}
): SchoolInstancePaymentCapabilityProvisioningContract {
  return {
    schemaVersion: 1,
    operationId: 'op-prov-alpha-001',
    idempotencyKey: 'idem-prov-alpha-001',
    correlationId: 'corr-prov-alpha-001',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    deploymentEnvironment: 'production',
    providerEnvironment: 'sandbox',
    requestedFeature: 'school_finance',
    requestedCapability: 'school_payment_provider_management',
    featureVersion: '1.0.0',
    billingGateSatisfied: true,
    scmeOwnershipRef: buildExpectedScmeOwnershipRef({
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      schoolInstanceId: INSTANCE_A
    }),
    projectId: PROJECT_ID,
    runtimeWorkloadIdentity: SA_A,
    runtimeJobRef: `projects/${PROJECT_ID}/locations/europe-west2/jobs/school-pay-rt-alpha-sandbox`,
    allowedProviders: ['paystack', 'flutterwave'],
    allowedOperations: ['verify_transaction', 'reconcile_transactions'],
    provisionedBy: 'user-admin-a',
    ...overrides
  };
}

/**
 * Deterministic in-memory SQL table simulator backing PostgresSchoolPaymentRuntimeStore
 * so we can prove durability across brand-new store instances (process restart) without
 * requiring a live Cloud SQL instance.
 */
class MockSchoolFinancePostgresState {
  readonly idempotency = new Map<string, Record<string, unknown>>();
  readonly locks = new Map<string, { ownerId: string; expiresAtMs: number }>();
  readonly transactions = new Map<string, Record<string, unknown>>();
  readonly checkpoints = new Map<string, string>();
  readonly audits: Array<Record<string, unknown>> = [];
  readonly provisioning = new Map<string, Record<string, unknown>>();
  readonly executedSql: string[] = [];

  createPool(): DatabasePool {
    const state = this;
    const queryFn = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      state.executedSql.push(normalized);

      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/i.test(normalized)) {
        return { rows: [], rowCount: 0 };
      }

      // 1. Idempotency
      if (/SELECT .* FROM school_finance\.payment_runtime_idempotency/i.test(normalized)) {
        const key = `${params[0]}:${params[1]}`;
        const row = state.idempotency.get(key);
        return { rows: row ? ([row] as T[]) : [], rowCount: row ? 1 : 0 };
      }
      if (/INSERT INTO school_finance\.payment_runtime_idempotency/i.test(normalized)) {
        const key = `${params[0]}:${params[1]}`;
        state.idempotency.set(key, {
          tenant_id: params[0],
          idempotency_key: params[1],
          school_id: params[2],
          school_instance_id: params[3],
          provider: params[4],
          operation: params[5],
          payment_reference: params[6],
          result_jsonb: JSON.parse(String(params[7])),
          recorded_at: params[8]
        });
        return { rows: [], rowCount: 1 };
      }

      // 2. Locks
      if (/INSERT INTO school_finance\.payment_runtime_locks/i.test(normalized)) {
        const key = `${params[0]}:${params[1]}`;
        const ownerId = String(params[2]);
        const expiresAtMs = new Date(String(params[3])).getTime();
        const existing = state.locks.get(key);
        if (!existing || existing.expiresAtMs <= Date.now() || existing.ownerId === ownerId) {
          state.locks.set(key, { ownerId, expiresAtMs });
          return { rows: [{ owner_id: ownerId } as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (/DELETE FROM school_finance\.payment_runtime_locks/i.test(normalized)) {
        const key = `${params[0]}:${params[1]}`;
        const existing = state.locks.get(key);
        if (existing && existing.ownerId === String(params[2])) {
          state.locks.delete(key);
        }
        return { rows: [], rowCount: 1 };
      }

      // 3. Transactions
      if (/INSERT INTO school_finance\.payment_runtime_transactions/i.test(normalized)) {
        const key = `${params[0]}:${params[4]}`;
        state.transactions.set(key, {
          tenant_id: params[0],
          school_id: params[1],
          school_instance_id: params[2],
          transaction_id: params[3],
          payment_reference: params[4],
          provider: params[5],
          provider_transaction_id: params[6],
          expected_amount_minor: params[7],
          currency: params[8],
          status: params[9],
          settlement_id: params[10],
          provider_status: params[11],
          reconciled_at: params[12],
          attempt_count: params[13],
          updated_at: params[14]
        });
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT \* FROM school_finance\.payment_runtime_transactions WHERE tenant_id = \$1 AND school_id = \$2 AND school_instance_id = \$3 AND payment_reference = \$4/i.test(normalized)) {
        const row = state.transactions.get(`${params[0]}:${params[3]}`);
        const matches =
          row &&
          row.school_id === params[1] &&
          row.school_instance_id === params[2]
            ? [row]
            : [];
        return { rows: matches as T[], rowCount: matches.length };
      }
      if (/SELECT \* FROM school_finance\.payment_runtime_transactions WHERE tenant_id = \$1/i.test(normalized)) {
        const matches = Array.from(state.transactions.values()).filter(
          r =>
            r.tenant_id === params[0] &&
            r.school_id === params[1] &&
            r.school_instance_id === params[2] &&
            r.provider === params[3]
        );
        return { rows: matches as T[], rowCount: matches.length };
      }

      // 4. Reconciliation checkpoints
      if (/INSERT INTO school_finance\.payment_runtime_checkpoints/i.test(normalized)) {
        state.checkpoints.set(`${params[0]}:${params[1]}`, String(params[2]));
        return { rows: [], rowCount: 1 };
      }
      if (/DELETE FROM school_finance\.payment_runtime_checkpoints/i.test(normalized)) {
        state.checkpoints.delete(`${params[0]}:${params[1]}`);
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT cursor_value FROM school_finance\.payment_runtime_checkpoints/i.test(normalized)) {
        const val = state.checkpoints.get(`${params[0]}:${params[1]}`);
        return {
          rows: val !== undefined ? ([{ cursor_value: val }] as T[]) : [],
          rowCount: val !== undefined ? 1 : 0
        };
      }

      // 5. Audit events
      if (/INSERT INTO school_finance\.payment_runtime_audit_events/i.test(normalized)) {
        state.audits.push({
          id: params[0],
          audit_id: params[1],
          tenant_id: params[2],
          school_id: params[3],
          school_instance_id: params[4],
          operation_id: params[5],
          idempotency_key: params[6],
          correlation_id: params[7],
          logical_workload: params[8],
          runtime_service_account_email: params[9],
          provider: params[10],
          operation: params[11],
          status: params[12]
        });
        return { rows: [], rowCount: 1 };
      }

      // 6. Provisioning records
      if (/INSERT INTO school_finance\.payment_runtime_provisioning/i.test(normalized)) {
        const key = `${params[1]}:${params[3]}:${params[5]}`;
        state.provisioning.set(key, {
          id: params[0],
          tenant_id: params[1],
          school_id: params[2],
          school_instance_id: params[3],
          deployment_environment: params[4],
          provider_environment: params[5],
          requested_feature: params[6],
          requested_capability: params[7],
          feature_version: params[8],
          feature_installation_state: params[9],
          billing_gate_satisfied: params[10],
          scme_ownership_ref: params[11],
          scme_policy_ref: params[12],
          scme_binding_id: params[13],
          project_id: params[14],
          runtime_service_account_email: params[15],
          runtime_job_ref: params[16],
          allowed_providers: params[17],
          allowed_operations: params[18],
          financial_approval_state_jsonb: JSON.parse(String(params[19])),
          operation_id: params[20],
          idempotency_key: params[21],
          correlation_id: params[22],
          provisioned_by: params[23],
          created_at: params[24],
          updated_at: params[25]
        });
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE school_finance\.payment_runtime_provisioning/i.test(normalized)) {
        let count = 0;
        for (const rec of state.provisioning.values()) {
          if (
            rec.tenant_id === params[2] &&
            rec.school_id === params[3] &&
            rec.school_instance_id === params[4]
          ) {
            rec.feature_installation_state = params[0];
            rec.updated_at = params[1];
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (/SELECT \* FROM school_finance\.payment_runtime_provisioning WHERE tenant_id = \$1 AND school_instance_id = \$2 AND provider_environment = \$3/i.test(normalized)) {
        const row = state.provisioning.get(`${params[0]}:${params[1]}:${params[2]}`);
        return { rows: row ? ([row] as T[]) : [], rowCount: row ? 1 : 0 };
      }
      if (/SELECT \* FROM school_finance\.payment_runtime_provisioning WHERE tenant_id = \$1 AND idempotency_key = \$2/i.test(normalized)) {
        const row = Array.from(state.provisioning.values()).find(
          r => r.tenant_id === params[0] && r.idempotency_key === params[1]
        );
        return { rows: row ? ([row] as T[]) : [], rowCount: row ? 1 : 0 };
      }
      if (/SELECT \* FROM school_finance\.payment_runtime_provisioning WHERE tenant_id = \$1 AND school_id = \$2/i.test(normalized)) {
        const rows = Array.from(state.provisioning.values()).filter(
          r => r.tenant_id === params[0] && r.school_id === params[1]
        );
        return { rows: rows as T[], rowCount: rows.length };
      }

      throw new Error(`Unhandled SQL in MockSchoolFinancePostgresState: ${normalized}`);
    };

    const pgQuery: DatabasePool['query'] = async (sql, params) => {
      const res = await queryFn(sql, params);
      return {
        ...res,
        command: 'SELECT',
        oid: 0,
        fields: []
      } as never;
    };

    const client: DatabaseClient = {
      query: pgQuery,
      release: () => undefined
    };

    const pool: DatabasePool = {
      query: pgQuery,
      connect: async () => client,
      end: async () => undefined,
      on: () => pool
    };
    return pool;
  }
}

// ============================================================================
// SCENARIO 1: Authorized school admin installs credentials via SCME-brokered
// Google Secret Manager (secret stored in Secret Manager, zero plaintext in SCME DB)
// ============================================================================
test('Scenario 1: authorized school admin installs credentials into SCME-brokered Google Secret Manager without storing plaintext in SCME DB', async () => {
  const { repository, secretManager, service } = createBrokeredScmeFixture();

  const governance = service.getStorageGovernanceMode();
  assert.equal(governance.storageBackend, 'google_secret_manager');
  assert.equal(governance.secretManagerBrokeredByScme, true);
  assert.equal(governance.gcpProjectId, PROJECT_ID);

  const installResult = await service.installCredentials(ACTOR_A, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: {
      publicKey: PAYSTACK_TEST_PUBLIC,
      secretKey: PAYSTACK_TEST_SECRET
    },
    webhookSecret: PAYSTACK_TEST_WEBHOOK
  });

  assert.equal(installResult.config.storageBackend, 'google_secret_manager');
  assert.ok(installResult.config.secretManagerResourceRef);
  assert.match(
    installResult.config.secretManagerResourceRef!,
    new RegExp(`^projects/${PROJECT_ID}/secrets/curriculum-payment-${TENANT_A}-paystack-[a-f0-9]{12}$`)
  );
  assert.equal(
    installResult.config.scmePolicyRef,
    buildSchoolPaymentPolicyRef({
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      schoolInstanceId: INSTANCE_A
    })
  );

  // Inspect raw persisted version in SCME repository: MUST NOT contain plaintext secret or webhook
  const storedVersions = repository.inspectStoredVersions(installResult.config.credentialId);
  assert.equal(storedVersions.length, 1);
  const rawStored = JSON.stringify(storedVersions[0]);
  assert.equal(rawStored.includes(PAYSTACK_TEST_SECRET), false);
  assert.equal(rawStored.includes(PAYSTACK_TEST_WEBHOOK), false);
  assert.match(storedVersions[0].envelopeCiphertext, /^gsm-ref-v1\.[a-f0-9]{64}$/);
  assert.ok(storedVersions[0].secretManagerVersionRef?.includes('/versions/'));

  // Confirm Secret Manager holds the versioned material under the backend-generated resource name
  const smValue = await secretManager.readSecretVersion(storedVersions[0].secretManagerVersionRef!);
  assert.equal(smValue.includes(PAYSTACK_TEST_SECRET), true);
});

// ============================================================================
// SCENARIO 2: Admin from School B cannot install, view, rotate, or revoke School A credentials
// ============================================================================
test('Scenario 2: admin from School B cannot install, view, rotate, or revoke School A credentials', async () => {
  const { service } = createBrokeredScmeFixture();
  const installed = await service.installCredentials(ACTOR_A, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
  });
  const credId = installed.config.credentialId;

  await assert.rejects(
    () => service.getConfiguration(ACTOR_B, credId),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );
  await assert.rejects(
    () =>
      service.rotateCredentials(ACTOR_B, credId, {
        credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );
  await assert.rejects(
    () => service.revokeConfiguration(ACTOR_B, credId, { reason: 'Cross-tenant hijack attempt' }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );

  const harness = await createRouteHarness(service, {
    tokenB: makePrincipal(TENANT_B, SCHOOL_B, 'user-admin-b')
  });
  try {
    const viewRes = await harness.request('GET', `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`, {
      token: 'tokenB'
    });
    assert.equal(viewRes.status, 403);

    const installRes = await harness.request('POST', `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`, {
      token: 'tokenB',
      body: {
        provider: 'paystack',
        environment: 'sandbox',
        credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
      }
    });
    assert.equal(installRes.status, 403);

    const revokeRes = await harness.request(
      'POST',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}/${credId}/revoke`,
      { token: 'tokenB', body: { reason: 'Unauthorized attempt' } }
    );
    assert.equal(revokeRes.status, 403);
  } finally {
    await harness.close();
  }
});

// ============================================================================
// SCENARIO 3: School admin cannot access another school's Secret Manager resource
// ============================================================================
test('Scenario 3: school admin cannot access another school Secret Manager resource and least-privilege IAM blocks non-SCME principals', async () => {
  const { service } = createBrokeredScmeFixture();
  const installedA = await service.installCredentials(ACTOR_A, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
  });

  const secretResourceA = installedA.config.secretManagerResourceRef!;
  assert.ok(secretResourceA);

  await assert.rejects(
    () => service.getConfiguration(ACTOR_B, installedA.config.credentialId),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.code === 'CROSS_SCHOOL_ACCESS_DENIED'
  );

  const scmeBrokerSa = `serviceAccount:cs-scme-service-sa@${PROJECT_ID}.iam.gserviceaccount.com`;
  const compliantReport = evaluateIamBindingsLeastPrivilege(
    secretResourceA,
    PROJECT_ID,
    [{ role: 'roles/secretmanager.secretAccessor', members: [scmeBrokerSa] }],
    [scmeBrokerSa]
  );
  assert.equal(compliantReport.compliant, true);

  const nonCompliantReport = evaluateIamBindingsLeastPrivilege(
    secretResourceA,
    PROJECT_ID,
    [
      {
        role: 'roles/secretmanager.secretAccessor',
        members: [scmeBrokerSa, `serviceAccount:${SA_B}`, 'user:admin-b@school-b.edu']
      },
      { role: 'roles/secretmanager.admin', members: [`serviceAccount:${SA_A}`] }
    ],
    [scmeBrokerSa]
  );
  assert.equal(nonCompliantReport.compliant, false);
  assert.ok(nonCompliantReport.unexpectedMembers.length >= 2);
  assert.ok(nonCompliantReport.prohibitedRoleBindings.length >= 1);
});

// ============================================================================
// SCENARIO 4: Frontend/route request cannot bypass SCME by supplying different
// tenant/school or arbitrary Secret Manager resource name
// ============================================================================
test('Scenario 4: frontend request cannot bypass SCME with tenant/school overrides or arbitrary Secret Manager resource names', async () => {
  const { service } = createBrokeredScmeFixture();
  const harness = await createRouteHarness(service, {
    tokenA: makePrincipal(TENANT_A, SCHOOL_A, 'user-admin-a')
  });

  try {
    const secretOverrideRes = await harness.request(
      'POST',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        token: 'tokenA',
        body: {
          provider: 'paystack',
          environment: 'sandbox',
          secretManagerResourceRef: `projects/${PROJECT_ID}/secrets/curriculum-payment-${TENANT_B}-paystack-deadbeef1234`,
          credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
        }
      }
    );
    assert.equal(secretOverrideRes.status, 403);
    assert.equal(secretOverrideRes.json.code, 'SECRET_REFERENCE_OVERRIDE_FORBIDDEN');

    const queryOverrideRes = await harness.request(
      'GET',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}?secretResourceName=projects/${PROJECT_ID}/secrets/other`,
      { token: 'tokenA' }
    );
    assert.equal(queryOverrideRes.status, 403);
    assert.equal(queryOverrideRes.json.code, 'SECRET_REFERENCE_OVERRIDE_FORBIDDEN');

    const tenantOverrideRes = await harness.request(
      'POST',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        token: 'tokenA',
        body: {
          tenantId: TENANT_B,
          provider: 'paystack',
          environment: 'sandbox',
          credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
        }
      }
    );
    assert.equal(tenantOverrideRes.status, 403);
    assert.equal(tenantOverrideRes.json.code, 'CROSS_TENANT_OVERRIDE_FORBIDDEN');

    const schoolOverrideRes = await harness.request(
      'POST',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        token: 'tokenA',
        body: {
          schoolId: SCHOOL_B,
          provider: 'paystack',
          environment: 'sandbox',
          credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
        }
      }
    );
    assert.equal(schoolOverrideRes.status, 403);
    assert.equal(schoolOverrideRes.json.code, 'CROSS_SCHOOL_ACCESS_DENIED');
  } finally {
    await harness.close();
  }
});

// ============================================================================
// SCENARIO 5 & 6: School runtime retrieves ONLY its own credentials via SCME
// broker -> Secret Manager; School A runtime cannot retrieve School B credentials
// ============================================================================
test('Scenarios 5 & 6: school runtime retrieves only own credentials via SCME broker and School A runtime cannot retrieve School B credentials', async () => {
  const { service, provisioning } = createBrokeredScmeFixture();

  const provA = provisioning.provisionOrUpdateSchoolRuntimeJob({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    projectId: PROJECT_ID,
    runtimeServiceAccountEmail: SA_A,
    environment: 'sandbox',
    allowedProviders: ['paystack']
  });
  provisioning.provisionOrUpdateSchoolRuntimeJob({
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    schoolInstanceId: INSTANCE_B,
    projectId: PROJECT_ID,
    runtimeServiceAccountEmail: SA_B,
    environment: 'sandbox',
    allowedProviders: ['paystack']
  });

  const aInst = await service.installCredentials(ACTOR_A, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
  });
  await service.verifyConnection(ACTOR_A, aInst.config.credentialId);
  await service.activateConfiguration(ACTOR_A, aInst.config.credentialId);

  const bSecret = 'sk_test_school_beta_only_secret_776655443322';
  const bInst = await service.installCredentials(ACTOR_B, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { publicKey: 'pk_test_beta_abcdef1234567890abcdef12', secretKey: bSecret }
  });
  await service.verifyConnection(ACTOR_B, bInst.config.credentialId);
  await service.activateConfiguration(ACTOR_B, bInst.config.credentialId);

  // Scenario 5: School A runtime retrieves School A credentials via SCME broker -> Secret Manager
  const assertionA = provisioning.issueRuntimeWorkloadAssertion({
    schoolInstanceId: INSTANCE_A,
    environment: 'sandbox',
    provider: 'paystack',
    operation: 'verify_transaction'
  });
  const retrievedA = await service.authorizeAndRetrieveForRuntimeJob({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'sandbox',
    operation: 'verify_transaction',
    workloadIdentity: SA_A,
    workloadAssertion: assertionA.assertionToken,
    correlationId: 'corr-rt-a-1'
  });
  assert.equal(retrievedA.credentials.secretKey, PAYSTACK_TEST_SECRET);
  assert.equal(retrievedA.lease.storageBackend, 'google_secret_manager');
  assert.ok(retrievedA.lease.secretManagerVersionRef?.includes('/versions/'));

  // Scenario 6: School A runtime SA attempts to retrieve School B credentials
  const crossRuntimeAssertion = signSchoolPaymentWorkloadAssertion({
    bindingId: provA.binding.bindingId,
    workloadIdentity: SA_A,
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    schoolInstanceId: INSTANCE_B,
    provider: 'paystack',
    environment: 'sandbox',
    operation: 'verify_transaction',
    signingSecret: ASSERTION_SIGNING_SECRET
  });
  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_B,
        schoolId: SCHOOL_B,
        schoolInstanceId: INSTANCE_B,
        provider: 'paystack',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: crossRuntimeAssertion.token,
        correlationId: 'corr-rt-cross-1'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );
});

// ============================================================================
// SCENARIO 7: Suspended or revoked credentials cannot be retrieved and
// Secret Manager version state is disabled / destroyed
// ============================================================================
test('Scenario 7: suspended or revoked credentials cannot be retrieved and Secret Manager version is disabled/destroyed', async () => {
  const { repository, secretManager, service, provisioning } = createBrokeredScmeFixture();
  provisioning.provisionOrUpdateSchoolRuntimeJob({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    projectId: PROJECT_ID,
    runtimeServiceAccountEmail: SA_A,
    environment: 'sandbox',
    allowedProviders: ['paystack']
  });

  const installed = await service.installCredentials(ACTOR_A, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
  });
  await service.verifyConnection(ACTOR_A, installed.config.credentialId);
  await service.activateConfiguration(ACTOR_A, installed.config.credentialId);

  const versions = repository.inspectStoredVersions(installed.config.credentialId);
  const smVersionRef = versions[0].secretManagerVersionRef!;

  // Suspend -> runtime denied & Secret Manager version DISABLED
  await service.suspendConfiguration(ACTOR_A, installed.config.credentialId, {
    reason: 'Temporary maintenance hold'
  });
  const smAfterSuspend = await secretManager.getVersionState(smVersionRef);
  assert.equal(smAfterSuspend.state, 'DISABLED');

  const assertionSuspended = provisioning.issueRuntimeWorkloadAssertion({
    schoolInstanceId: INSTANCE_A,
    environment: 'sandbox',
    provider: 'paystack',
    operation: 'verify_transaction'
  });
  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: assertionSuspended.assertionToken,
        correlationId: 'corr-suspended'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );

  // Revoke (markCompromised: true) -> runtime denied & Secret Manager version DESTROYED
  await service.revokeConfiguration(ACTOR_A, installed.config.credentialId, {
    reason: 'Key leaked in vendor portal',
    markCompromised: true
  });
  const smAfterRevoke = await secretManager.getVersionState(smVersionRef);
  assert.equal(smAfterRevoke.state, 'DESTROYED');

  const assertionRevoked = provisioning.issueRuntimeWorkloadAssertion({
    schoolInstanceId: INSTANCE_A,
    environment: 'sandbox',
    provider: 'paystack',
    operation: 'verify_transaction'
  });
  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: assertionRevoked.assertionToken,
        correlationId: 'corr-revoked'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );
});

// ============================================================================
// SCENARIO 8: Expired, forged, replayed, wrong iss/aud, or mis-scoped assertions rejected
// ============================================================================
test('Scenario 8: expired, forged, replayed, wrong issuer/audience, and mis-scoped runtime assertions are rejected', async () => {
  const { service, provisioning } = createBrokeredScmeFixture();
  const provA = provisioning.provisionOrUpdateSchoolRuntimeJob({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    projectId: PROJECT_ID,
    runtimeServiceAccountEmail: SA_A,
    environment: 'sandbox',
    allowedProviders: ['paystack']
  });
  const installed = await service.installCredentials(ACTOR_A, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
  });
  await service.verifyConnection(ACTOR_A, installed.config.credentialId);
  await service.activateConfiguration(ACTOR_A, installed.config.credentialId);

  // 8a. Valid assertion works once, then replay with same jti is rejected
  const validAssertion = signSchoolPaymentWorkloadAssertion({
    bindingId: provA.binding.bindingId,
    workloadIdentity: SA_A,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'sandbox',
    operation: 'verify_transaction',
    signingSecret: ASSERTION_SIGNING_SECRET,
    jti: 'jti-single-use-001',
    issuer: SCHOOL_PAYMENT_ASSERTION_ISSUER,
    audience: SCHOOL_PAYMENT_ASSERTION_AUDIENCE
  });
  const firstUse = await service.authorizeAndRetrieveForRuntimeJob({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'sandbox',
    operation: 'verify_transaction',
    workloadIdentity: SA_A,
    workloadAssertion: validAssertion.token,
    correlationId: 'corr-replay-1'
  });
  assert.equal(firstUse.credentials.secretKey, PAYSTACK_TEST_SECRET);

  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: validAssertion.token,
        correlationId: 'corr-replay-2'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.code === 'ASSERTION_REPLAYED'
  );

  // 8b. Expired assertion rejected
  const expiredAssertion = signSchoolPaymentWorkloadAssertion({
    bindingId: provA.binding.bindingId,
    workloadIdentity: SA_A,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'sandbox',
    operation: 'verify_transaction',
    signingSecret: ASSERTION_SIGNING_SECRET,
    ttlSeconds: 30,
    nowMs: Date.now() - 120_000
  });
  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: expiredAssertion.token,
        correlationId: 'corr-expired'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );

  // 8c. Forged signature rejected
  const forgedAssertion = signSchoolPaymentWorkloadAssertion({
    bindingId: provA.binding.bindingId,
    workloadIdentity: SA_A,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'sandbox',
    operation: 'verify_transaction',
    signingSecret: 'wrong-attacker-signing-key-32-chars-minimum'
  });
  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: forgedAssertion.token,
        correlationId: 'corr-forged'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );

  // 8d. Wrong audience rejected
  const wrongAudAssertion = signSchoolPaymentWorkloadAssertion({
    bindingId: provA.binding.bindingId,
    workloadIdentity: SA_A,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'paystack',
    environment: 'sandbox',
    operation: 'verify_transaction',
    signingSecret: ASSERTION_SIGNING_SECRET,
    audience: 'wrong-audience'
  });
  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: wrongAudAssertion.token,
        correlationId: 'corr-wrong-aud'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );

  // 8e. Mis-scoped provider rejected
  const wrongProviderAssertion = signSchoolPaymentWorkloadAssertion({
    bindingId: provA.binding.bindingId,
    workloadIdentity: SA_A,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    provider: 'flutterwave',
    environment: 'sandbox',
    operation: 'verify_transaction',
    signingSecret: ASSERTION_SIGNING_SECRET
  });
  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'flutterwave',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: wrongProviderAssertion.token,
        correlationId: 'corr-wrong-provider'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );
});

// ============================================================================
// SCENARIO 9: Secret values never appear in frontend responses, error messages,
// logs, or audit records
// ============================================================================
test('Scenario 9: plaintext secret values never appear in HTTP responses, errors, or audit records', async () => {
  const { service } = createBrokeredScmeFixture();
  const harness = await createRouteHarness(service, {
    tokenA: makePrincipal(TENANT_A, SCHOOL_A, 'user-admin-a')
  });

  try {
    const installRes = await harness.request(
      'POST',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        token: 'tokenA',
        body: {
          provider: 'paystack',
          environment: 'sandbox',
          credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET },
          webhookSecret: PAYSTACK_TEST_WEBHOOK
        }
      }
    );
    assert.equal(installRes.status, 201);
    assert.equal(installRes.rawText.includes(PAYSTACK_TEST_SECRET), false);
    assert.equal(installRes.rawText.includes(PAYSTACK_TEST_WEBHOOK), false);

    const listRes = await harness.request(
      'GET',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      { token: 'tokenA' }
    );
    assert.equal(listRes.status, 200);
    assert.equal(listRes.rawText.includes(PAYSTACK_TEST_SECRET), false);
    assert.equal(listRes.rawText.includes(PAYSTACK_TEST_WEBHOOK), false);

    const auditRes = await harness.request(
      'GET',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}/audit`,
      { token: 'tokenA' }
    );
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.rawText.includes(PAYSTACK_TEST_SECRET), false);
    assert.equal(auditRes.rawText.includes(PAYSTACK_TEST_WEBHOOK), false);

    const badRes = await harness.request(
      'POST',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        token: 'tokenA',
        body: {
          provider: 'paystack',
          environment: 'sandbox',
          credentials: { publicKey: PAYSTACK_LIVE_PUBLIC, secretKey: PAYSTACK_LIVE_SECRET }
        }
      }
    );
    assert.equal(badRes.status, 400);
    assert.equal(badRes.rawText.includes(PAYSTACK_LIVE_SECRET), false);
  } finally {
    await harness.close();
  }
});

// ============================================================================
// SCENARIO 10 & 11: Provisioning contract is idempotent & tenant-scoped,
// separate from financial settlement approval; suspension/deprovisioning
// updates SCME access policy & revokes runtime binding immediately
// ============================================================================
test('Scenarios 10 & 11: provisioning contract is idempotent & tenant-scoped, and feature suspension/deprovisioning revokes SCME policy and runtime access immediately', async () => {
  const { service: scmeService, provisioning } = createBrokeredScmeFixture();

  // Scenario 10a: Contract validation rejects unpaid billing gate, cross-tenant ownership ref, and unimplemented provider
  assert.throws(
    () =>
      validateSchoolInstancePaymentProvisioningContract(
        buildValidProvisioningContract({ billingGateSatisfied: false })
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningContractError &&
      err.code === 'BILLING_GATE_NOT_SATISFIED'
  );

  assert.throws(
    () =>
      validateSchoolInstancePaymentProvisioningContract(
        buildValidProvisioningContract({
          scmeOwnershipRef: buildExpectedScmeOwnershipRef({
            tenantId: TENANT_B,
            schoolId: SCHOOL_B,
            schoolInstanceId: INSTANCE_B
          })
        })
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningContractError &&
      err.code === 'CROSS_TENANT_PROVISIONING_DENIED'
  );

  assert.throws(
    () =>
      validateSchoolInstancePaymentProvisioningContract(
        buildValidProvisioningContract({
          allowedProviders: ['stripe' as unknown as SchoolPaymentProvider]
        })
      ),
    (err: unknown) =>
      err instanceof SchoolPaymentProvisioningContractError &&
      err.code === 'UNIMPLEMENTED_PROVIDER'
  );

  // Scenario 10b: Valid contract provisions idempotently without requiring Proprietor settlement approval
  const contract = buildValidProvisioningContract();
  const firstProvision = await provisioning.provisionSchoolInstancePaymentCapability(contract, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    actorIdentity: 'user-admin-a'
  });
  assert.equal(firstProvision.record.featureInstallationState, 'active');
  assert.equal(firstProvision.idempotentReplay, false);
  assert.equal(firstProvision.durableRecord.requestedCapability, 'school_payment_provider_management');
  assert.equal(
    firstProvision.durableRecord.financialApprovalState.settlementAccountApprovalRequired,
    true
  );
  assert.equal(
    firstProvision.durableRecord.financialApprovalState.settlementAccountApproved,
    false
  );

  const secondProvision = await provisioning.provisionSchoolInstancePaymentCapability(contract, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    actorIdentity: 'user-admin-a'
  });
  assert.equal(secondProvision.idempotentReplay, true);
  assert.equal(secondProvision.record.scmePolicyRef, firstProvision.record.scmePolicyRef);

  // Install, verify, activate School A credentials under provisioned feature
  const installed = await scmeService.installCredentials(ACTOR_A, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
  });
  await scmeService.verifyConnection(ACTOR_A, installed.config.credentialId);
  await scmeService.activateConfiguration(ACTOR_A, installed.config.credentialId);

  // Issue assertion before feature suspension to verify SCME revokes access immediately on suspend
  const assertionBeforeSuspend = provisioning.issueRuntimeWorkloadAssertion({
    schoolInstanceId: INSTANCE_A,
    environment: 'sandbox',
    provider: 'paystack',
    operation: 'verify_transaction'
  });

  // Scenario 11: Feature suspension updates SCME state, revokes runtime binding, blocks runtime retrieval AND route mutations
  const suspendResult = await provisioning.suspendSchoolInstancePaymentCapability({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    updatedBy: 'billing-control-plane',
    reason: 'Subscription billing hold',
    correlationId: 'corr-suspend-feature'
  });
  assert.equal(suspendResult.state, 'suspended');
  const scmeState = await scmeService.getSchoolInstanceFeatureState({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A
  });
  assert.equal(scmeState.state, 'suspended');
  assert.equal(scmeState.enabled, false);

  // Provisioning service refuses issuing new runtime assertions while suspended
  assert.throws(() =>
    provisioning.issueRuntimeWorkloadAssertion({
      schoolInstanceId: INSTANCE_A,
      environment: 'sandbox',
      provider: 'paystack',
      operation: 'verify_transaction'
    })
  );

  // Previously issued assertion is also denied immediately by SCME policy engine
  await assert.rejects(
    () =>
      scmeService.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'sandbox',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: assertionBeforeSuspend.assertionToken,
        correlationId: 'corr-after-feature-suspend'
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 403
  );

  // HTTP route blocks new credential installs while feature is suspended and readiness reports suspended
  const harness = await createRouteHarness(scmeService, {
    tokenA: makePrincipal(TENANT_A, SCHOOL_A, 'user-admin-a')
  });
  try {
    const blockedInstall = await harness.request(
      'POST',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}`,
      {
        token: 'tokenA',
        body: {
          provider: 'flutterwave',
          environment: 'sandbox',
          credentials: {
            publicKey: 'FLWPUBK_TEST-1234567890abcdef',
            secretKey: 'FLWSECK_TEST-1234567890abcdef'
          }
        }
      }
    );
    assert.equal(blockedInstall.status, 403);
    assert.equal(blockedInstall.json.code, 'FEATURE_SUSPENDED');

    const readiness = await harness.request(
      'GET',
      `/api/v1/school-payment-credentials/schools/${SCHOOL_A}/readiness`,
      { token: 'tokenA' }
    );
    assert.equal(readiness.status, 200);
    assert.equal((readiness.json.data as Record<string, unknown>).featureState, 'suspended');
    assert.equal((readiness.json.data as Record<string, unknown>).enabled, false);
  } finally {
    await harness.close();
  }

  // Deprovisioning transitions SCME policy state to deprovisioned
  const deprov = await provisioning.deprovisionSchoolInstancePaymentCapability({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    updatedBy: 'control-plane-admin',
    reason: 'School decommissioned payment capability',
    correlationId: 'corr-deprov'
  });
  assert.equal(deprov.state, 'deprovisioned');
  const deprovState = await scmeService.getSchoolInstanceFeatureState({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A
  });
  assert.equal(deprovState.state, 'deprovisioned');
  assert.equal(deprovState.enabled, false);
});

// ============================================================================
// SCENARIO 12: Sandbox and live credentials cannot be confused
// ============================================================================
test('Scenario 12: sandbox and live credentials cannot be confused across install or runtime retrieval', async () => {
  const { service, provisioning } = createBrokeredScmeFixture();
  provisioning.provisionOrUpdateSchoolRuntimeJob({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    projectId: PROJECT_ID,
    runtimeServiceAccountEmail: SA_A,
    environment: 'live',
    allowedProviders: ['paystack']
  });

  // Live keys rejected in sandbox environment
  await assert.rejects(
    () =>
      service.installCredentials(ACTOR_A, {
        provider: 'paystack',
        environment: 'sandbox',
        credentials: { publicKey: PAYSTACK_LIVE_PUBLIC, secretKey: PAYSTACK_LIVE_SECRET }
      }),
    (err: unknown) =>
      err instanceof SchoolPaymentCredentialError &&
      err.httpStatus === 400 &&
      /sandbox/i.test(err.message)
  );

  // Test keys rejected in live environment
  await assert.rejects(
    () =>
      service.installCredentials(ACTOR_A, {
        provider: 'paystack',
        environment: 'live',
        credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
      }),
    (err: unknown) =>
      err instanceof SchoolPaymentCredentialError &&
      err.httpStatus === 400 &&
      /live/i.test(err.message)
  );

  // Install & activate sandbox only; live runtime assertion must NOT retrieve sandbox credential
  const sandboxInst = await service.installCredentials(ACTOR_A, {
    provider: 'paystack',
    environment: 'sandbox',
    credentials: { publicKey: PAYSTACK_TEST_PUBLIC, secretKey: PAYSTACK_TEST_SECRET }
  });
  await service.verifyConnection(ACTOR_A, sandboxInst.config.credentialId);
  await service.activateConfiguration(ACTOR_A, sandboxInst.config.credentialId);

  const liveAssertion = provisioning.issueRuntimeWorkloadAssertion({
    schoolInstanceId: INSTANCE_A,
    environment: 'live',
    provider: 'paystack',
    operation: 'verify_transaction'
  });
  await assert.rejects(
    () =>
      service.authorizeAndRetrieveForRuntimeJob({
        tenantId: TENANT_A,
        schoolId: SCHOOL_A,
        schoolInstanceId: INSTANCE_A,
        provider: 'paystack',
        environment: 'live',
        operation: 'verify_transaction',
        workloadIdentity: SA_A,
        workloadAssertion: liveAssertion.assertionToken,
        correlationId: 'corr-live-cannot-use-sandbox'
      }),
    (err: unknown) =>
      err instanceof SchoolPaymentCredentialError &&
      err.httpStatus === 403 &&
      /No matching school payment provider credential/i.test(err.message)
  );
});

// ============================================================================
// SCENARIO 13 & 14: School Finance (F11) owns school_payment_provider_management
// (distinct from central feat_payment_provider_connectivity) & billing.* stays separate
// ============================================================================
test('Scenarios 13 & 14: School Finance (F11) owns school_payment_provider_management and Platform Billing (billing.*) remains completely separate', () => {
  const f11 = CANONICAL_SCHOOL_FEATURES.find(f => f.code === 'F11');
  assert.ok(f11, 'F11 (school_finance) must exist in CANONICAL_SCHOOL_FEATURES');
  assert.equal(f11.canonicalId, 'school_finance');
  assert.equal(f11.owningApplicationId, 'app_curriculum_flow');
  assert.equal(f11.capabilities.includes('school_payment_provider_management'), true);
  assert.equal(
    f11.optionalCapabilities.some(
      oc => oc.capabilityId === 'school_payment_provider_management'
    ),
    true
  );
  assert.equal(f11.provisioningRequirements.requiresHumanApproval, false);

  const schoolCap = PRODUCTION_CAPABILITIES.find(
    c => c.id === 'school_payment_provider_credentials'
  );
  assert.ok(schoolCap, 'school_payment_provider_credentials must exist in PRODUCTION_CAPABILITIES');
  assert.equal(schoolCap.state, 'ready');
  assert.equal(schoolCap.requiredMigrations.includes(109), true);

  const curriculumFlowApp = INITIAL_REGISTERED_APPLICATIONS.find(
    a => a.appId === 'app_curriculum_flow'
  );
  assert.ok(curriculumFlowApp);

  const schoolFinanceFeature = INITIAL_REGISTERED_FEATURES.find(
    f => f.featureId === 'feat_bursary_billing'
  );
  assert.ok(schoolFinanceFeature, 'feat_bursary_billing (F11) must exist in INITIAL_REGISTERED_FEATURES');
  assert.equal(schoolFinanceFeature.applicationAssociation, 'app_curriculum_flow');
  assert.equal(
    schoolFinanceFeature.databaseRequirements.includes('school_finance.payment_runtime_provisioning'),
    true
  );

  const centralConnectivityFeature = INITIAL_REGISTERED_FEATURES.find(
    f => f.featureId === 'feat_payment_provider_connectivity'
  );
  assert.ok(
    centralConnectivityFeature,
    'feat_payment_provider_connectivity must remain preserved as central control plane'
  );
  assert.equal(centralConnectivityFeature.applicationAssociation, 'app_curriculum_server');
  assert.notEqual(
    centralConnectivityFeature.applicationAssociation,
    schoolFinanceFeature.applicationAssociation
  );
});

// ============================================================================
// SCENARIO 15: Provider capability limitations are represented accurately
// ============================================================================
test('Scenario 15: unimplemented providers are honestly declared and rejected on install, and UI renders honest governance separation', async () => {
  const catalog = listAllSchoolPaymentCatalogCapabilities();
  const byId = new Map(catalog.map(c => [c.provider, c]));

  for (const unimplemented of ['monnify', 'remita', 'stripe', 'paypal'] as const) {
    const entry = byId.get(unimplemented);
    assert.ok(entry, `${unimplemented} must be represented honestly in full catalog`);
    assert.equal(entry.adapterImplemented, false);
    assert.equal(entry.supportsSandboxValidation, false);
    assert.equal(entry.supportsLivePaymentInitiation, false);
    assert.equal(entry.supportsRefunds, false);
    assert.equal(isSupportedSchoolPaymentProvider(unimplemented), false);
    assert.ok(FULL_SCHOOL_PAYMENT_PROVIDER_CATALOG[unimplemented]);
  }

  const bankTransfer = byId.get('bank_transfer');
  assert.ok(bankTransfer);
  assert.equal(bankTransfer.supportsAutomatedConnectionVerification, false);
  assert.equal(bankTransfer.supportsSandboxValidation, false);
  assert.equal(bankTransfer.supportsRefunds, false);

  const paystack = byId.get('paystack');
  assert.ok(paystack);
  assert.equal(paystack.adapterImplemented, true);
  assert.equal(paystack.supportsSandboxValidation, true);
  assert.equal(paystack.supportsLivePaymentInitiation, true);
  assert.equal(paystack.supportsWebhookSignatureVerification, true);
  assert.equal(paystack.supportsRefunds, false);

  const { service } = createBrokeredScmeFixture();
  await assert.rejects(
    () =>
      service.installCredentials(ACTOR_A, {
        provider: 'stripe' as unknown as SchoolPaymentProvider,
        environment: 'sandbox',
        credentials: { secretKey: 'sk_test_1234567890' }
      }),
    (err: unknown) => err instanceof SchoolPaymentCredentialError && err.httpStatus === 400
  );

  const gatedHtml = renderToStaticMarkup(
    React.createElement(SchoolPaymentProvidersPanel, {
      schoolId: SCHOOL_A,
      featureState: 'suspended'
    })
  );
  assert.match(gatedHtml, /School Payment Provider Management is currently suspended/);
  assert.match(gatedHtml, /Settlement Bank Accounts/);
  assert.match(gatedHtml, /Proprietor financial approval/);
  assert.match(gatedHtml, /school_payment_provider_management/);
});

// ============================================================================
// SCENARIO 16: Durable PostgreSQL-backed SchoolPaymentRuntimeStore persists
// state across process restarts and never touches billing.*; job fails closed
// when no DB store is configured
// ============================================================================
test('Scenario 16: durable PostgresSchoolPaymentRuntimeStore persists across restarts on school_finance.* and runtime job fails closed without DB', async () => {
  const dbState = new MockSchoolFinancePostgresState();
  const pool = dbState.createPool();
  const scopeA = {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A
  };
  const scopeB = {
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    schoolInstanceId: INSTANCE_B
  };

  // Instance 1 writes idempotency, lock, transaction, checkpoint, audit event, and provisioning record
  const storeBeforeRestart = new PostgresSchoolPaymentRuntimeStore(pool, scopeA);
  const nowIso = new Date().toISOString();

  await storeBeforeRestart.saveIdempotencyRecord({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    idempotencyKey: 'idem-001',
    provider: 'paystack',
    operation: 'verify_transaction',
    paymentReference: 'SCH-PAY-001',
    result: {
      schemaVersion: 1,
      status: 'completed',
      operation: 'verify_transaction',
      operationId: 'op-001',
      idempotencyKey: 'idem-001',
      correlationId: 'corr-001',
      tenantId: TENANT_A,
      schoolId: SCHOOL_A,
      schoolInstanceId: INSTANCE_A,
      logicalWorkload: 'school-payment-provider-runtime',
      runtimeServiceAccountEmail: SA_A,
      provider: 'paystack',
      attempts: 1,
      verifiedBeforeRetry: false,
      secretVersionRef: `projects/${PROJECT_ID}/secrets/curriculum-payment-${TENANT_A}-paystack-1234567890ab/versions/1`,
      completedAt: nowIso
    },
    recordedAt: nowIso
  });

  assert.equal(await storeBeforeRestart.acquireLock('tx:SCH-PAY-001', 'worker-1', 30_000), true);
  assert.equal(await storeBeforeRestart.acquireLock('tx:SCH-PAY-001', 'worker-2', 30_000), false);
  await storeBeforeRestart.releaseLock('tx:SCH-PAY-001', 'worker-1');
  assert.equal(await storeBeforeRestart.acquireLock('tx:SCH-PAY-001', 'worker-2', 30_000), true);

  await storeBeforeRestart.updateTransaction({
    transactionId: '55555555-5555-4555-8555-555555555555',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    paymentReference: 'SCH-PAY-001',
    provider: 'paystack',
    providerTransactionId: 'PSK-REF-001',
    expectedAmountMinor: 500000,
    currency: 'NGN',
    status: 'settled',
    settlementId: 'SET-001',
    providerStatus: 'success',
    reconciledAt: nowIso,
    attemptCount: 1,
    updatedAt: nowIso
  });

  await storeBeforeRestart.saveReconciliationCheckpoint('paystack:sandbox', 'cursor-tx-555');

  await storeBeforeRestart.recordAuditEvent({
    auditId: '77777777-7777-4777-8777-777777777777',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    operationId: 'op-001',
    idempotencyKey: 'idem-001',
    correlationId: 'corr-001',
    logicalWorkload: 'school-payment-provider-runtime',
    runtimeServiceAccountEmail: SA_A,
    provider: 'paystack',
    operation: 'verify_transaction',
    status: 'completed',
    attempts: 1,
    durationMs: 42,
    paymentReference: 'SCH-PAY-001',
    message: 'Verified transaction safely',
    recordedAt: nowIso
  });

  await storeBeforeRestart.saveProvisioningRecord({
    id: '88888888-8888-4888-8888-888888888888',
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    deploymentEnvironment: 'production',
    providerEnvironment: 'sandbox',
    requestedFeature: 'school_finance',
    requestedCapability: 'school_payment_provider_management',
    featureVersion: '1.0.0',
    featureInstallationState: 'active',
    billingGateSatisfied: true,
    scmeOwnershipRef: buildExpectedScmeOwnershipRef(scopeA),
    scmePolicyRef: buildSchoolPaymentPolicyRef(scopeA),
    scmeBindingId: 'spw-bind-001',
    projectId: PROJECT_ID,
    runtimeServiceAccountEmail: SA_A,
    runtimeJobRef: `projects/${PROJECT_ID}/locations/europe-west2/jobs/school-pay-rt-alpha-sandbox`,
    allowedProviders: ['paystack'],
    allowedOperations: ['verify_transaction', 'reconcile_transactions'],
    financialApprovalState: {
      settlementAccountApprovalRequired: true,
      settlementAccountApproved: false,
      payoutActivationApproved: false,
      bankChangeControlApproved: false
    },
    operationId: 'op-prov-001',
    idempotencyKey: 'prov-001',
    correlationId: 'corr-prov-001',
    provisionedBy: 'user-admin-a',
    createdAt: nowIso,
    updatedAt: nowIso
  });

  // Simulate process restart with a brand-new PostgresSchoolPaymentRuntimeStore instance
  const storeAfterRestart = new PostgresSchoolPaymentRuntimeStore(pool, scopeA);
  const storeTenantB = new PostgresSchoolPaymentRuntimeStore(pool, scopeB);

  const recoveredIdem = await storeAfterRestart.getIdempotencyRecord('idem-001');
  assert.ok(recoveredIdem);
  assert.equal(recoveredIdem.paymentReference, 'SCH-PAY-001');

  const recoveredTx = await storeAfterRestart.findTransactionByReference('SCH-PAY-001');
  assert.ok(recoveredTx);
  assert.equal(recoveredTx.expectedAmountMinor, 500000);
  assert.equal(recoveredTx.status, 'settled');

  // Tenant B store cannot read Tenant A's transactions or idempotency records
  assert.equal(await storeTenantB.findTransactionByReference('SCH-PAY-001'), null);
  assert.equal(await storeTenantB.getIdempotencyRecord('idem-001'), null);

  const recoveredCursor = await storeAfterRestart.getReconciliationCheckpoint('paystack:sandbox');
  assert.equal(recoveredCursor, 'cursor-tx-555');

  const provRecords = await storeAfterRestart.listProvisioningRecordsForSchool({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A
  });
  assert.equal(provRecords.length, 1);
  assert.equal(provRecords[0].featureInstallationState, 'active');

  assert.equal(dbState.audits.length, 1);

  // Verify ZERO SQL queries touched platform billing.* schema
  for (const sql of dbState.executedSql) {
    assert.equal(/\bbilling\./i.test(sql), false, `Runtime store must never touch billing.*: ${sql}`);
  }

  // Env factory returns null when no DB URL is set
  assert.equal(createDurableSchoolPaymentRuntimeStoreFromEnv({}, scopeA), null);

  // Runtime job fails closed with RUNTIME_STORE_NOT_CONFIGURED when neither deps.store nor DB URL is provided
  await assert.rejects(
    () =>
      runSchoolPaymentRuntimeJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          SCHOOL_TENANT_ID: TENANT_A,
          SCHOOL_ID: SCHOOL_A,
          SCHOOL_INSTANCE_ID: INSTANCE_A,
          SCHOOL_RUNTIME_SA_EMAIL: SA_A,
          SCHOOL_PAYMENT_RUNTIME_AUTH_SECRET: ASSERTION_SIGNING_SECRET,
          SCHOOL_PAYMENT_RUNTIME_AUTH_TOKEN: 'dummy-token',
          SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON: JSON.stringify({
            operation: 'reconcile_transactions',
            operationId: 'op-job-1',
            tenantId: TENANT_A,
            schoolId: SCHOOL_A,
            schoolInstanceId: INSTANCE_A,
            provider: 'paystack',
            idempotencyKey: 'idem-job-1',
            correlationId: 'corr-job-1',
            payload: {}
          })
        },
        {}
      ),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string }).code === 'RUNTIME_STORE_NOT_CONFIGURED'
  );
});
