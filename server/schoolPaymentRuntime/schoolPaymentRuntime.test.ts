import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
  type SchoolPaymentRuntimeRequest,
  type SchoolPaymentRuntimeTransactionSnapshot
} from '../../packages/shared-types/src/schoolPaymentRuntime';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import {
  paymentProviderSecretName,
  type SecretManager
} from '../paymentProviderProvisioning';
import {
  SCHOOL_PAYMENT_RUNTIME_PER_SCHOOL_IAM_TEMPLATE,
  validateIamSpecificationRegistry
} from '../csiime/iamSpecificationRegistry';
import {
  PRODUCTION_IDENTITY_OWNERSHIP_MATRIX,
  SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD_PATTERN
} from '../security/identityAndWifGovernance';
import {
  InMemorySchoolIdentityBindingRegistry,
  SchoolPaymentRuntimeIdentityResolver,
  assertDedicatedSchoolRuntimeServiceAccount,
  assertNoProvisionerSigningKey
} from './schoolPaymentIdentityResolver';
import {
  BankTransferRuntimeAdapter,
  FlutterwaveRuntimeAdapter,
  InterswitchRuntimeAdapter,
  OPayRuntimeAdapter,
  PaystackRuntimeAdapter,
  SchoolPaymentAdapterError,
  createSchoolPaymentRuntimeAdapters,
  type SchoolPaymentRuntimeProviderAdapter
} from './schoolPaymentRuntimeAdapters';
import { runSchoolPaymentRuntimeJob } from './schoolPaymentRuntimeJob';
import {
  HmacSchoolRuntimeAuthVerifier,
  InMemorySchoolPaymentRuntimeStore,
  SchoolPaymentRuntimeService,
  redactSecrets
} from './schoolPaymentRuntimeService';

const PROJECT_ID = 'curious-subject-477114-e4';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = 'inst-school-alpha';
const SA_A = `pay-rt-school-alpha@${PROJECT_ID}.iam.gserviceaccount.com`;

const TENANT_B = '33333333-3333-4333-8333-333333333333';
const SCHOOL_B = '44444444-4444-4444-8444-444444444444';
const INSTANCE_B = 'inst-school-beta';
const SA_B = `pay-rt-school-beta@${PROJECT_ID}.iam.gserviceaccount.com`;

const AUTH_SECRET = 'school-runtime-test-auth-secret-at-least-32-chars-long';
const TEST_SECRET_VALUE = 'sk_test_super_sensitive_do_not_leak_987654321';

function secretVersionFor(
  tenantId: string,
  provider: SchoolPaymentProvider,
  version = 1
): string {
  return `${paymentProviderSecretName(PROJECT_ID, tenantId, provider)}/versions/${version}`;
}

function createAuthVerifier() {
  return new HmacSchoolRuntimeAuthVerifier(AUTH_SECRET);
}

function buildRequest(
  overrides: Partial<SchoolPaymentRuntimeRequest> = {}
): SchoolPaymentRuntimeRequest {
  const tenantId = overrides.tenantId ?? TENANT_A;
  const schoolId = overrides.schoolId ?? SCHOOL_A;
  const schoolInstanceId = overrides.schoolInstanceId ?? INSTANCE_A;
  const provider = overrides.provider ?? 'paystack';
  const runtimeServiceAccountEmail =
    overrides.executionContext?.runtimeServiceAccountEmail ??
    (tenantId === TENANT_B ? SA_B : SA_A);

  return {
    schemaVersion: 1,
    operationId: 'op-runtime-001',
    idempotencyKey: 'idem-runtime-001',
    tenantId,
    schoolId,
    schoolInstanceId,
    provider,
    operation: 'verify_transaction',
    credentialSecretVersion: secretVersionFor(tenantId, provider, 1),
    paymentReference: 'ref-alpha-001',
    expectedAmountMinor: 500_000,
    currency: 'NGN',
    ...overrides,
    executionContext: {
      correlationId: 'corr-001',
      triggeredBy: 'scheduler:school-alpha',
      executionAttempt: 1,
      logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
      runtimeServiceAccountEmail,
      projectId: PROJECT_ID,
      authorizationId: 'auth-001',
      authorizedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ...overrides.executionContext
    }
  };
}

function seedTx(
  store: InMemorySchoolPaymentRuntimeStore,
  overrides: Partial<SchoolPaymentRuntimeTransactionSnapshot> = {}
): SchoolPaymentRuntimeTransactionSnapshot {
  const tx: SchoolPaymentRuntimeTransactionSnapshot = {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    transactionId: 'tx-001',
    paymentReference: 'ref-alpha-001',
    provider: 'paystack',
    providerTransactionId: '10001',
    expectedAmountMinor: 500_000,
    currency: 'NGN',
    status: 'pending',
    updatedAt: new Date().toISOString(),
    attemptCount: 0,
    ...overrides
  };
  store.seedTransaction(tx);
  return tx;
}

function createHarness(options: {
  secrets?: Record<string, string>;
  adapters?: Partial<Record<SchoolPaymentProvider, SchoolPaymentRuntimeProviderAdapter>>;
  onLog?: (entry: Record<string, unknown>) => void;
} = {}) {
  const registry = new InMemorySchoolIdentityBindingRegistry();
  registry.register({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    projectId: PROJECT_ID,
    serviceAccountEmail: SA_A,
    active: true
  });
  registry.register({
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    schoolInstanceId: INSTANCE_B,
    projectId: PROJECT_ID,
    serviceAccountEmail: SA_B,
    active: true
  });

  const secrets = new Map<string, string>(
    Object.entries(
      options.secrets ?? {
        [secretVersionFor(TENANT_A, 'paystack', 1)]: JSON.stringify({ secretKey: TEST_SECRET_VALUE }),
        [secretVersionFor(TENANT_B, 'paystack', 1)]: JSON.stringify({ secretKey: 'sk_test_beta_secret_key_value_12345' })
      }
    )
  );
  const readCalls: string[] = [];

  const secretManager: SecretManager = {
    async readSecretVersion(resourceName: string) {
      readCalls.push(resourceName);
      const val = secrets.get(resourceName);
      if (!val) throw new Error('SECRET_MANAGER_ACCESS_FAILED');
      return val;
    },
    async addSecretVersion() {
      throw new Error('School runtime job must never write secrets.');
    }
  };

  const store = new InMemorySchoolPaymentRuntimeStore();
  const authVerifier = createAuthVerifier();
  const service = new SchoolPaymentRuntimeService({
    adapters: options.adapters ?? {},
    secretManager,
    identityResolver: new SchoolPaymentRuntimeIdentityResolver(registry),
    authVerifier,
    store,
    sleep: async () => {},
    random: () => 0,
    onLog: options.onLog
  });

  return { registry, secrets, readCalls, store, authVerifier, service };
}

// ============================================================================
// 1. FUNCTIONAL TESTS
// ============================================================================

test('functional: verifies transaction and syncs payment status for authorized school', async () => {
  const fetchMock: typeof fetch = async url => {
    assert.equal(
      String(url),
      'https://api.paystack.co/transaction/verify/ref-alpha-001'
    );
    return new Response(
      JSON.stringify({
        status: true,
        data: {
          reference: 'ref-alpha-001',
          id: 998877,
          amount: 500_000,
          currency: 'NGN',
          status: 'success'
        }
      }),
      { status: 200 }
    );
  };

  const harness = createHarness({
    adapters: { paystack: new PaystackRuntimeAdapter(fetchMock) }
  });
  seedTx(harness.store);

  const req = buildRequest({ operation: 'sync_payment_status' });
  const res = await harness.service.execute(req, harness.authVerifier.sign(req));

  assert.equal(res.status, 'completed');
  assert.equal(res.verification?.status, 'settled');
  assert.equal(res.verification?.providerTransactionId, '998877');
  assert.equal(res.attempts, 1);

  const updated = harness.store.getTransactionSnapshot('ref-alpha-001');
  assert.equal(updated?.status, 'settled');
  assert.equal(updated?.settlementId, '998877');
  assert.ok(updated?.reconciledAt);
});

test('functional: retries transient 429/503 errors with bounded backoff and succeeds', async () => {
  let calls = 0;
  const fetchMock: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response('{}', { status: 429 });
    if (calls === 2) return new Response('{}', { status: 503 });
    return new Response(
      JSON.stringify({
        status: true,
        data: {
          reference: 'ref-alpha-001',
          id: 123,
          amount: 500_000,
          currency: 'NGN',
          status: 'success'
        }
      }),
      { status: 200 }
    );
  };

  const harness = createHarness({
    adapters: { paystack: new PaystackRuntimeAdapter(fetchMock) }
  });
  const req = buildRequest({
    retryPolicy: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20, jitterRatio: 0.1 }
  });
  const res = await harness.service.execute(req, harness.authVerifier.sign(req));

  assert.equal(calls, 3);
  assert.equal(res.attempts, 3);
  assert.equal(res.verification?.status, 'settled');
});

test('functional: stops immediately on non-retryable 401 provider rejection', async () => {
  let calls = 0;
  const fetchMock: typeof fetch = async () => {
    calls += 1;
    return new Response('{}', { status: 401 });
  };

  const harness = createHarness({
    adapters: { paystack: new PaystackRuntimeAdapter(fetchMock) }
  });
  const req = buildRequest({ retryPolicy: { maxAttempts: 4 } });

  await assert.rejects(
    harness.service.execute(req, harness.authVerifier.sign(req)),
    /HTTP 401/
  );
  assert.equal(calls, 1);
});

test('functional: provider-specific adapters handle Paystack, Flutterwave, OPay, Interswitch, and bank_transfer fail-closed', async () => {
  const ctx = {
    signal: AbortSignal.timeout(5000),
    idempotencyKey: 'idem-adapter-test',
    correlationId: 'corr-adapter-test'
  };

  // Paystack standalone verifySettlement explicitly unsupported
  const paystack = new PaystackRuntimeAdapter(async () => new Response('{}', { status: 200 }));
  await assert.rejects(
    paystack.verifySettlement(),
    (err: unknown) =>
      err instanceof SchoolPaymentAdapterError && err.code === 'UNSUPPORTED_PROVIDER_OPERATION'
  );

  // Flutterwave requires numeric transaction ID and verifies via v3 endpoint
  const flw = new FlutterwaveRuntimeAdapter(async url => {
    assert.ok(String(url).includes('https://api.flutterwave.com/v3/transactions/555444/verify'));
    return new Response(
      JSON.stringify({
        status: 'success',
        data: { id: 555444, tx_ref: 'flw-ref-1', amount: 5000, currency: 'NGN', status: 'successful' }
      }),
      { status: 200 }
    );
  });
  await assert.rejects(
    flw.verifyTransaction({ reference: 'flw-ref-1', providerTransactionId: 'not-numeric' }, { secretKey: 'FLWSECK_TEST-xxx' }, ctx),
    /numeric Flutterwave transaction ID/
  );
  const flwRes = await flw.verifyTransaction(
    { reference: 'flw-ref-1', providerTransactionId: '555444' },
    { secretKey: 'FLWSECK_TEST-xxx' },
    ctx
  );
  assert.equal(flwRes.status, 'settled');
  assert.equal(flwRes.amountMinor, 500_000);

  // OPay verify & health
  const opay = new OPayRuntimeAdapter(async url => {
    if (String(url).includes('/cashier/status')) {
      return new Response(
        JSON.stringify({
          code: '00000',
          data: { reference: 'opay-ref-1', orderNo: 'ord-9', amount: { total: 250_000, currency: 'NGN' }, status: 'SUCCESS' }
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ code: '00000', data: {} }), { status: 200 });
  });
  const opayRes = await opay.verifyTransaction(
    { reference: 'opay-ref-1' },
    { merchantId: 'M123', publicKey: 'opay_pub', privateKey: 'opay_priv' },
    ctx
  );
  assert.equal(opayRes.status, 'settled');
  assert.equal((await opay.healthCheck({ merchantId: 'M123', privateKey: 'opay_priv' }, ctx)).healthy, true);

  // Interswitch requires expectedAmountMinor & exchanges OAuth token
  const isw = new InterswitchRuntimeAdapter(async url => {
    if (String(url).includes('passport.interswitchng.com')) {
      return new Response(JSON.stringify({ access_token: 'isw-token' }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        MerchantReference: 'isw-ref-1',
        PaymentId: 'ISW-PAY-1',
        Amount: 100_000,
        CurrencyCode: '566',
        ResponseCode: '00'
      }),
      { status: 200 }
    );
  });
  await assert.rejects(
    isw.verifyTransaction({ reference: 'isw-ref-1' }, { clientId: 'c', clientSecret: 's', merchantCode: 'm' }, ctx),
    /expectedAmountMinor/
  );
  const iswRes = await isw.verifyTransaction(
    { reference: 'isw-ref-1', expectedAmountMinor: 100_000 },
    { clientId: 'c', clientSecret: 's', merchantCode: 'm' },
    ctx
  );
  assert.equal(iswRes.status, 'settled');
  assert.equal(iswRes.currency, 'NGN');

  // Bank transfer fails closed (no invented API endpoints)
  const bank = new BankTransferRuntimeAdapter();
  assert.equal(bank.supportedOperations.length, 0);
  await assert.rejects(bank.verifyTransaction(), /No approved bank-transfer runtime API/);
});

test('functional: reconciliation respects controlled batchSize and reports partial/complete pagination', async () => {
  const fetchMock: typeof fetch = async url => {
    const ref = String(url).split('/').pop()!;
    return new Response(
      JSON.stringify({
        status: true,
        data: { reference: ref, id: `id-${ref}`, amount: 500_000, currency: 'NGN', status: 'success' }
      }),
      { status: 200 }
    );
  };

  const harness = createHarness({
    adapters: { paystack: new PaystackRuntimeAdapter(fetchMock) }
  });
  seedTx(harness.store, { transactionId: 'tx-1', paymentReference: 'ref-1' });
  seedTx(harness.store, { transactionId: 'tx-2', paymentReference: 'ref-2' });
  seedTx(harness.store, { transactionId: 'tx-3', paymentReference: 'ref-3' });
  // Other school transaction must NEVER appear in School A's reconciliation
  seedTx(harness.store, {
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    schoolInstanceId: INSTANCE_B,
    transactionId: 'tx-b-1',
    paymentReference: 'ref-b-1'
  });

  const req1 = buildRequest({
    operationId: 'op-recon-1',
    idempotencyKey: 'idem-recon-1',
    operation: 'reconcile_transactions',
    paymentReference: undefined,
    batchSize: 2
  });
  const res1 = await harness.service.execute(req1, harness.authVerifier.sign(req1));
  assert.equal(res1.status, 'partial');
  assert.equal(res1.reconciliation?.processedCount, 2);
  assert.equal(res1.reconciliation?.completed, false);
  assert.equal(res1.reconciliation?.nextCursor, 'tx-2');

  const req2 = buildRequest({
    operationId: 'op-recon-2',
    idempotencyKey: 'idem-recon-2',
    operation: 'reconcile_transactions',
    paymentReference: undefined,
    batchSize: 2
  });
  const res2 = await harness.service.execute(req2, harness.authVerifier.sign(req2));
  assert.equal(res2.status, 'completed');
  assert.equal(res2.reconciliation?.processedCount, 1);
  assert.equal(res2.reconciliation?.items[0].transactionId, 'tx-3');
  assert.equal(res2.reconciliation?.completed, true);
  assert.equal(harness.store.getTransactionSnapshot('ref-b-1')?.status, 'pending');
});

// ============================================================================
// 2. SECURITY TESTS
// ============================================================================

test('security: denies cross-school secret access and provisioning intake secrets', async () => {
  const harness = createHarness({
    adapters: createSchoolPaymentRuntimeAdapters(async () => new Response('{}', { status: 200 }))
  });

  const crossTenantReq = buildRequest({
    credentialSecretVersion: secretVersionFor(TENANT_B, 'paystack', 1)
  });
  await assert.rejects(
    harness.service.execute(crossTenantReq, harness.authVerifier.sign(crossTenantReq)),
    /does not match the authorized project, tenant, and provider/
  );

  const intakeReq = buildRequest({
    credentialSecretVersion: `projects/${PROJECT_ID}/secrets/curriculum-payment-intake-${TENANT_A}-paystack/versions/1`
  });
  await assert.rejects(
    harness.service.execute(intakeReq, harness.authVerifier.sign(intakeReq)),
    /intake secrets/
  );
  assert.equal(harness.readCalls.length, 0);
});

test('security: denies cross-school transaction access', async () => {
  const harness = createHarness({
    adapters: createSchoolPaymentRuntimeAdapters(async () => new Response('{}', { status: 200 }))
  });
  seedTx(harness.store, {
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    schoolInstanceId: INSTANCE_B,
    paymentReference: 'ref-belongs-to-beta'
  });

  const req = buildRequest({ paymentReference: 'ref-belongs-to-beta' });
  await assert.rejects(
    harness.service.execute(req, harness.authVerifier.sign(req)),
    /does not belong to the authorized tenant, school instance/
  );
  assert.equal(harness.readCalls.length, 0);
});

test('security: rejects invalid/expired execution authorization and invalid identity', async () => {
  const harness = createHarness({
    adapters: createSchoolPaymentRuntimeAdapters(async () => new Response('{}', { status: 200 }))
  });

  const req = buildRequest();
  await assert.rejects(
    harness.service.execute(req, 'f'.repeat(64)),
    /signature verification failed/
  );

  const expiredReq = buildRequest({
    executionContext: {
      correlationId: 'corr-exp',
      triggeredBy: 'scheduler',
      executionAttempt: 1,
      logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
      runtimeServiceAccountEmail: SA_A,
      projectId: PROJECT_ID,
      authorizationId: 'auth-exp',
      authorizedAt: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() - 10_000).toISOString()
    }
  });
  await assert.rejects(
    harness.service.execute(expiredReq, harness.authVerifier.sign(expiredReq)),
    /expired/
  );

  const unboundReq = buildRequest({
    executionContext: {
      ...req.executionContext,
      runtimeServiceAccountEmail: SA_B
    }
  });
  await assert.rejects(
    harness.service.execute(unboundReq, harness.authVerifier.sign(unboundReq)),
    /exclusively match the target school instance/
  );
});

test('security: handles missing credentials and picks up rotated secret versions without caching', async () => {
  const seenAuthHeaders: string[] = [];
  const fetchMock: typeof fetch = async (_url, init) => {
    seenAuthHeaders.push(new Headers(init?.headers).get('authorization') || '');
    return new Response(
      JSON.stringify({
        status: true,
        data: { reference: 'ref-alpha-001', id: 1, amount: 500_000, currency: 'NGN', status: 'success' }
      }),
      { status: 200 }
    );
  };

  const harness = createHarness({
    adapters: { paystack: new PaystackRuntimeAdapter(fetchMock) }
  });

  // Missing secret version
  const missingReq = buildRequest({
    operationId: 'op-missing',
    idempotencyKey: 'idem-missing',
    credentialSecretVersion: secretVersionFor(TENANT_A, 'paystack', 99)
  });
  await assert.rejects(
    harness.service.execute(missingReq, harness.authVerifier.sign(missingReq)),
    /credential secret could not be retrieved/
  );

  // Version 1
  const reqV1 = buildRequest({ operationId: 'op-v1', idempotencyKey: 'idem-v1' });
  await harness.service.execute(reqV1, harness.authVerifier.sign(reqV1));

  // Rotate to Version 2 without code change
  const v2 = secretVersionFor(TENANT_A, 'paystack', 2);
  harness.secrets.set(v2, JSON.stringify({ secretKey: 'sk_test_rotated_key_version_22222' }));
  const reqV2 = buildRequest({
    operationId: 'op-v2',
    idempotencyKey: 'idem-v2',
    credentialSecretVersion: v2
  });
  await harness.service.execute(reqV2, harness.authVerifier.sign(reqV2));

  assert.deepEqual(seenAuthHeaders, [
    `Bearer ${TEST_SECRET_VALUE}`,
    'Bearer sk_test_rotated_key_version_22222'
  ]);
});

test('security: never leaks raw secrets in logs, audit events, results, or thrown errors', async () => {
  const logs: string[] = [];
  const leakyAdapter: SchoolPaymentRuntimeProviderAdapter = {
    provider: 'paystack',
    supportedOperations: ['verify_transaction'],
    async verifyTransaction() {
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REJECTED',
        'non_retryable',
        `Upstream failed using Bearer ${TEST_SECRET_VALUE}`
      );
    },
    async verifySettlement() {
      throw new Error('unsupported');
    },
    async healthCheck() {
      throw new Error('unsupported');
    }
  };

  const harness = createHarness({
    adapters: { paystack: leakyAdapter },
    onLog: entry => logs.push(JSON.stringify(entry))
  });
  const req = buildRequest();

  let caughtMessage = '';
  try {
    await harness.service.execute(req, harness.authVerifier.sign(req));
  } catch (err) {
    caughtMessage = err instanceof Error ? err.message : '';
  }

  assert.equal(caughtMessage.includes(TEST_SECRET_VALUE), false);
  assert.equal(logs.join(' ').includes(TEST_SECRET_VALUE), false);
  assert.equal(JSON.stringify(harness.store.auditEvents).includes(TEST_SECRET_VALUE), false);
  assert.equal(redactSecrets(`key=${TEST_SECRET_VALUE}`).includes(TEST_SECRET_VALUE), false);
});

test('security: standalone entrypoint refuses PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY and missing durable store', async () => {
  assert.throws(
    () => assertNoProvisionerSigningKey({ PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY: 'should-be-rejected' }),
    /must not receive PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY/
  );

  const req = buildRequest();
  const auth = createAuthVerifier().sign(req);
  const baseEnv: NodeJS.ProcessEnv = {
    SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON: JSON.stringify(req),
    SCHOOL_PAYMENT_RUNTIME_AUTH_TOKEN: auth,
    SCHOOL_PAYMENT_RUNTIME_AUTH_SECRET: AUTH_SECRET,
    GCP_PROJECT_ID: PROJECT_ID,
    SCHOOL_TENANT_ID: TENANT_A,
    SCHOOL_ID: SCHOOL_A,
    SCHOOL_INSTANCE_ID: INSTANCE_A,
    SCHOOL_RUNTIME_SA_EMAIL: SA_A
  };

  await assert.rejects(
    runSchoolPaymentRuntimeJob({
      ...baseEnv,
      PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY: 'forbidden-key'
    }),
    /PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY/
  );

  await assert.rejects(
    runSchoolPaymentRuntimeJob(baseEnv),
    /No durable school payment runtime store is configured/
  );
});

// ============================================================================
// 3. RELIABILITY TESTS
// ============================================================================

test('reliability: duplicate idempotencyKey replays without calling provider and rejects cross-school reuse', async () => {
  let providerCalls = 0;
  const fetchMock: typeof fetch = async () => {
    providerCalls += 1;
    return new Response(
      JSON.stringify({
        status: true,
        data: { reference: 'ref-alpha-001', id: 42, amount: 500_000, currency: 'NGN', status: 'success' }
      }),
      { status: 200 }
    );
  };

  const harness = createHarness({
    adapters: { paystack: new PaystackRuntimeAdapter(fetchMock) }
  });
  const req = buildRequest({ idempotencyKey: 'shared-idem-001' });
  const token = harness.authVerifier.sign(req);

  const first = await harness.service.execute(req, token);
  const second = await harness.service.execute(req, token);
  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'idempotent_replay');
  assert.equal(providerCalls, 1);

  const crossSchoolReq = buildRequest({
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    schoolInstanceId: INSTANCE_B,
    idempotencyKey: 'shared-idem-001'
  });
  await assert.rejects(
    harness.service.execute(crossSchoolReq, harness.authVerifier.sign(crossSchoolReq)),
    /Idempotency key is already bound/
  );
});

test('reliability: retry_failed_payment verifies provider state first and handles ambiguous timeout without double-charging', async () => {
  let verifyCalls = 0;
  let retryCalls = 0;
  const adapter: SchoolPaymentRuntimeProviderAdapter = {
    provider: 'paystack',
    supportedOperations: ['verify_transaction', 'retry_failed_payment'],
    async verifyTransaction(input) {
      verifyCalls += 1;
      // First check says failed; post-timeout check discovers provider settled it!
      const status = verifyCalls === 1 ? 'failed' : 'settled';
      return {
        reference: input.reference,
        providerTransactionId: 'tx-timeout-settled',
        amountMinor: 500_000,
        currency: 'NGN',
        status,
        providerStatus: status === 'settled' ? 'success' : 'failed',
        settlementId: status === 'settled' ? 'settle-99' : undefined,
        verifiedAt: new Date().toISOString()
      };
    },
    async retryFailedPayment() {
      retryCalls += 1;
      throw new SchoolPaymentAdapterError(
        'PROVIDER_REQUEST_TIMEOUT',
        'ambiguous_provider_timeout',
        'Provider timed out after dispatch.'
      );
    },
    async verifySettlement() {
      throw new Error('unsupported');
    },
    async healthCheck() {
      throw new Error('unsupported');
    }
  };

  const harness = createHarness({ adapters: { paystack: adapter } });
  seedTx(harness.store, { status: 'failed' });

  const req = buildRequest({ operation: 'retry_failed_payment' });
  const res = await harness.service.execute(req, harness.authVerifier.sign(req));

  assert.equal(verifyCalls, 2);
  assert.equal(retryCalls, 1);
  assert.equal(res.verifiedBeforeRetry, true);
  assert.equal(res.verification?.status, 'settled');
  assert.equal(harness.store.getTransactionSnapshot('ref-alpha-001')?.status, 'settled');
});

test('reliability: retry_failed_payment refuses blind retry when transaction is pending or already settled', async () => {
  let retryCalled = false;
  let reportedStatus: 'settled' | 'pending' = 'settled';
  const adapter: SchoolPaymentRuntimeProviderAdapter = {
    provider: 'paystack',
    supportedOperations: ['verify_transaction', 'retry_failed_payment'],
    async verifyTransaction(input) {
      return {
        reference: input.reference,
        providerTransactionId: 'tx-check',
        amountMinor: 500_000,
        currency: 'NGN',
        status: reportedStatus,
        providerStatus: reportedStatus,
        verifiedAt: new Date().toISOString()
      };
    },
    async retryFailedPayment() {
      retryCalled = true;
      throw new Error('Must never be invoked');
    },
    async verifySettlement() {
      throw new Error('unsupported');
    },
    async healthCheck() {
      throw new Error('unsupported');
    }
  };

  const harness = createHarness({ adapters: { paystack: adapter } });
  seedTx(harness.store, { status: 'failed' });

  const settledReq = buildRequest({
    operationId: 'op-already-settled',
    idempotencyKey: 'idem-already-settled',
    operation: 'retry_failed_payment'
  });
  const settledRes = await harness.service.execute(settledReq, harness.authVerifier.sign(settledReq));
  assert.equal(retryCalled, false);
  assert.equal(settledRes.verification?.status, 'settled');

  reportedStatus = 'pending';
  const pendingReq = buildRequest({
    operationId: 'op-still-pending',
    idempotencyKey: 'idem-still-pending',
    operation: 'retry_failed_payment'
  });
  await assert.rejects(
    harness.service.execute(pendingReq, harness.authVerifier.sign(pendingReq)),
    /still pending/
  );
  assert.equal(retryCalled, false);
});

test('reliability: execution lock prevents concurrent operations on same transaction and releases afterwards', async () => {
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
  const gate = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });

  const adapter: SchoolPaymentRuntimeProviderAdapter = {
    provider: 'paystack',
    supportedOperations: ['verify_transaction'],
    async verifyTransaction(input) {
      await gate;
      return {
        reference: input.reference,
        providerTransactionId: 'tx-lock',
        amountMinor: 500_000,
        currency: 'NGN',
        status: 'settled',
        providerStatus: 'success',
        verifiedAt: new Date().toISOString()
      };
    },
    async verifySettlement() {
      throw new Error('unsupported');
    },
    async healthCheck() {
      throw new Error('unsupported');
    }
  };

  const harness = createHarness({ adapters: { paystack: adapter } });
  const req1 = buildRequest({ operationId: 'op-lock-1', idempotencyKey: 'idem-lock-1' });
  const req2 = buildRequest({ operationId: 'op-lock-2', idempotencyKey: 'idem-lock-2' });

  const p1 = harness.service.execute(req1, harness.authVerifier.sign(req1));
  await firstStarted;
  await new Promise(resolve => setTimeout(resolve, 15));

  await assert.rejects(
    harness.service.execute(req2, harness.authVerifier.sign(req2)),
    /already active/
  );

  releaseFirst();
  await p1;

  // Lock must now be released — subsequent execution succeeds
  const res2 = await harness.service.execute(req2, harness.authVerifier.sign(req2));
  assert.equal(res2.status, 'completed');
});

test('reliability: reconciliation recovers cleanly after partial batch item failure', async () => {
  let failTx2Once = true;
  const fetchMock: typeof fetch = async url => {
    const ref = String(url).split('/').pop()!;
    if (ref === 'ref-2' && failTx2Once) {
      failTx2Once = false;
      return new Response('{}', { status: 500 });
    }
    return new Response(
      JSON.stringify({
        status: true,
        data: { reference: ref, id: `id-${ref}`, amount: 500_000, currency: 'NGN', status: 'success' }
      }),
      { status: 200 }
    );
  };

  const harness = createHarness({
    adapters: { paystack: new PaystackRuntimeAdapter(fetchMock) }
  });
  seedTx(harness.store, { transactionId: 'tx-1', paymentReference: 'ref-1' });
  seedTx(harness.store, { transactionId: 'tx-2', paymentReference: 'ref-2' });

  const req1 = buildRequest({
    operationId: 'op-partial-1',
    idempotencyKey: 'idem-partial-1',
    operation: 'reconcile_transactions',
    paymentReference: undefined,
    batchSize: 10
  });
  const res1 = await harness.service.execute(req1, harness.authVerifier.sign(req1));
  assert.equal(res1.status, 'partial');
  assert.equal(res1.reconciliation?.errorCount, 1);
  assert.equal(res1.reconciliation?.nextCursor, 'tx-1');

  const req2 = buildRequest({
    operationId: 'op-partial-2',
    idempotencyKey: 'idem-partial-2',
    operation: 'reconcile_transactions',
    paymentReference: undefined,
    batchSize: 10
  });
  const res2 = await harness.service.execute(req2, harness.authVerifier.sign(req2));
  assert.equal(res2.status, 'completed');
  assert.equal(res2.reconciliation?.processedCount, 1);
  assert.equal(res2.reconciliation?.items[0].transactionId, 'tx-2');
});

// ============================================================================
// 4. ARCHITECTURE & GOVERNANCE TESTS
// ============================================================================

test('architecture: rejects central provisioner, billing, deployer, frontend, and shared service accounts', () => {
  const forbidden = [
    `payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `payment-prov-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    `payment-provider-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    `backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `cf-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `scme-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `billing-payments-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `vertex-express@${PROJECT_ID}.iam.gserviceaccount.com`,
    `123456-compute@developer.gserviceaccount.com`,
    `123456@cloudbuild.gserviceaccount.com`
  ];

  for (const email of forbidden) {
    assert.throws(
      () => assertDedicatedSchoolRuntimeServiceAccount(email, PROJECT_ID),
      /forbidden|shared identity/,
      `${email} must be rejected`
    );
  }

  // Binding one SA to two different schools must fail closed
  const registry = new InMemorySchoolIdentityBindingRegistry();
  registry.register({
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    schoolInstanceId: INSTANCE_A,
    projectId: PROJECT_ID,
    serviceAccountEmail: SA_A,
    active: true
  });
  assert.throws(
    () =>
      registry.register({
        tenantId: TENANT_B,
        schoolId: SCHOOL_B,
        schoolInstanceId: INSTANCE_B,
        projectId: PROJECT_ID,
        serviceAccountEmail: SA_A,
        active: true
      }),
    /already bound to a different school/
  );
});

test('architecture: preserves workload separation, IAM registry validity, Dockerfile, and template invariants', () => {
  // Existing central provisioner identity remains intact
  const provRow = PRODUCTION_IDENTITY_OWNERSHIP_MATRIX.find(r =>
    r.serviceAccountEmail.startsWith('payment-prov-job-runtime@')
  );
  assert.ok(provRow);
  assert.equal(provRow?.canonicalManifestPath, 'deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml');

  // Logical pattern enforces unique per-school SA and zero provisioner key
  assert.equal(SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD_PATTERN.sharedAcrossSchoolsAllowed, false);
  assert.ok(
    SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD_PATTERN.forbiddenSecrets.includes(
      'PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY'
    )
  );
  assert.equal(SCHOOL_PAYMENT_RUNTIME_PER_SCHOOL_IAM_TEMPLATE.status, 'TEMPLATE_ONLY_UNPROVISIONED');

  // Existing IAM specification registry remains completely valid
  const iamAudit = validateIamSpecificationRegistry();
  assert.equal(iamAudit.valid, true, iamAudit.violations.join('; '));

  // Container Dockerfile and template manifest stay clean & non-root
  const stripComments = (text: string) =>
    text
      .split('\n')
      .filter(line => !line.trimStart().startsWith('#'))
      .join('\n');

  const dockerfile = fs.readFileSync(
    path.join(process.cwd(), 'apps/school-payment-provider-runtime/Dockerfile'),
    'utf8'
  );
  const dockerfileActive = stripComments(dockerfile);
  assert.ok(dockerfileActive.includes('USER node'));
  assert.ok(dockerfileActive.includes('dist/school-payment-runtime.mjs'));
  assert.equal(dockerfileActive.includes('PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY'), false);

  const template = fs.readFileSync(
    path.join(process.cwd(), 'deploy/cloud-run/school-payment-provider-runtime-job.template.yaml'),
    'utf8'
  );
  const templateActive = stripComments(template);
  assert.ok(template.includes('TEMPLATE ONLY'));
  assert.ok(templateActive.includes('serviceAccount: <SCHOOL_RUNTIME_SA_EMAIL>'));
  assert.ok(templateActive.includes('@sha256:REPLACE_WITH_IMMUTABLE_DIGEST'));
  assert.equal(templateActive.includes('PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY'), false);
  assert.equal(templateActive.includes('payment-prov-job-runtime'), false);
});
