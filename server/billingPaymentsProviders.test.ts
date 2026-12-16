import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mock, test } from 'node:test';
import {
  assertLiveKeyNotUsedInSandbox,
  assertTestKeyNotUsedInLive,
  evaluateLivePaymentReadiness,
  getPaymentEnvironmentMode,
  initializeProviderPayment,
  isLivePaymentsEnabled,
  normalizeProviderWebhook,
  ProviderIntegrationError,
  refundProviderPayment,
  requirePaymentsEnabled,
  testProviderConnectivity,
  verifyProviderPayment,
  verifyProviderRefundStatus,
  verifyProviderWebhookSignature,
  verifySandboxProviderPayment
} from './billingPaymentsProviders';

const SECRET_NAMES = [
  'BILLING_PAYMENTS_ENABLED',
  'BILLING_PAYMENTS_ENV',
  'BILLING_PAYMENTS_LIVE_ENABLED',
  'BILLING_PAYMENTS_PRODUCTION_ACTIVATED',
  'BILLING_PAYMENTS_CREDENTIALS_VERIFIED',
  'BILLING_PAYMENTS_CONNECTIVITY_VERIFIED',
  'BILLING_PAYMENTS_WEBHOOK_VERIFIED',
  'BILLING_PAYMENTS_CALLBACK_AND_REFUND_VERIFIED',
  'BILLING_PAYMENTS_RECONCILIATION_VERIFIED',
  'BILLING_PAYMENTS_SANDBOX_ENABLED',
  'PAYSTACK_SANDBOX_SECRET_KEY',
  'FLUTTERWAVE_SANDBOX_SECRET_KEY',
  'BILLING_PAYMENTS_PUBLIC_WEBHOOK_BASE_URL',
  'PAYSTACK_SECRET_KEY',
  'FLUTTERWAVE_SECRET_KEY',
  'FLUTTERWAVE_WEBHOOK_SECRET_HASH',
  'OPAY_SECRET_KEY',
  'INTERSWITCH_WEBHOOK_SECRET',
  'BANK_TRANSFER_WEBHOOK_SECRET'
] as const;

const FULL_PRODUCTION_LIVE_ENV = {
  BILLING_PAYMENTS_ENV: 'production',
  BILLING_PAYMENTS_LIVE_ENABLED: 'true',
  BILLING_PAYMENTS_PRODUCTION_ACTIVATED: 'true',
  BILLING_PAYMENTS_CREDENTIALS_VERIFIED: 'true',
  BILLING_PAYMENTS_CONNECTIVITY_VERIFIED: 'true',
  BILLING_PAYMENTS_WEBHOOK_VERIFIED: 'true',
  BILLING_PAYMENTS_CALLBACK_AND_REFUND_VERIFIED: 'true',
  BILLING_PAYMENTS_RECONCILIATION_VERIFIED: 'true',
  BILLING_PAYMENTS_PUBLIC_WEBHOOK_BASE_URL: 'https://api.example.test',
  PAYSTACK_SECRET_KEY: 'sk_live_mock_only_never_real',
  FLUTTERWAVE_SECRET_KEY: 'FLWSECK-mock_live_key_only',
  FLUTTERWAVE_WEBHOOK_SECRET_HASH: 'flw-webhook-hash-mock'
} as const;

function withEnv(values: Partial<Record<typeof SECRET_NAMES[number], string>>, operation: () => void | Promise<void>) {
  const previous = Object.fromEntries(SECRET_NAMES.map(name => [name, process.env[name]]));
  for (const name of SECRET_NAMES) delete process.env[name];
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return Promise.resolve(operation()).finally(() => {
    for (const name of SECRET_NAMES) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
}

function signature(algorithm: string, key: string, body: Buffer): string {
  return createHmac(algorithm, key).update(body).digest('hex');
}

test('provider webhooks verify the exact raw payload using provider-specific authentication', async () => {
  const body = Buffer.from('{"event":"charge.success","data":{"reference":"cs_ref","amount":4500}}');
  await withEnv({
    PAYSTACK_SECRET_KEY: 'paystack-test-secret',
    FLUTTERWAVE_WEBHOOK_SECRET_HASH: 'flutterwave-test-hash',
    OPAY_SECRET_KEY: 'opay-test-secret',
    INTERSWITCH_WEBHOOK_SECRET: 'interswitch-test-secret',
    BANK_TRANSFER_WEBHOOK_SECRET: 'approved-bank-test-secret'
  }, () => {
    assert.equal(verifyProviderWebhookSignature('paystack', body, {
      'x-paystack-signature': signature('sha512', 'paystack-test-secret', body)
    }), true);
    assert.equal(verifyProviderWebhookSignature('flutterwave', body, {
      'verif-hash': 'flutterwave-test-hash'
    }), true);
    assert.equal(verifyProviderWebhookSignature('opay', body, {
      sha512: signature('sha3-512', 'opay-test-secret', body)
    }), true);
    assert.equal(verifyProviderWebhookSignature('interswitch', body, {
      'x-interswitch-signature': signature('sha512', 'interswitch-test-secret', body)
    }), true);
    assert.equal(verifyProviderWebhookSignature('bank_transfer', body, {
      'x-bank-transfer-signature': signature('sha256', 'approved-bank-test-secret', body)
    }), true);
    assert.equal(verifyProviderWebhookSignature('paystack', Buffer.from(`${body.toString()} `), {
      'x-paystack-signature': signature('sha512', 'paystack-test-secret', body)
    }), false);
  });
});

test('provider callback amount units are normalized without inventing defaults', () => {
  const paystack = normalizeProviderWebhook('paystack', {
    event: 'charge.success',
    data: { id: 8, reference: 'cs_1', amount: 12500, currency: 'NGN', status: 'success' }
  });
  const flutterwave = normalizeProviderWebhook('flutterwave', {
    event: 'charge.completed',
    data: { id: 9, tx_ref: 'cs_2', amount: '125.00', currency: 'NGN', status: 'successful' }
  });
  assert.equal(paystack.amountMinor, 12500);
  assert.equal(flutterwave.amountMinor, 12500);
  assert.equal(paystack.status, 'settled');
  assert.equal(normalizeProviderWebhook('paystack', {
    data: { reference: 'cs_3', amount: 12500, currency: 'NGN', status: 'failed' }
  }).status, 'failed');
  assert.throws(() => normalizeProviderWebhook('paystack', {
    data: { reference: 'cs_3', amount: 'not-money', status: 'success' }
  }), ProviderIntegrationError);
});

test('payment initialization and refunds remain disabled even if the environment flag is set', async () => {
  const previousFetch = globalThis.fetch;
  const fetchMock = mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(String(input), 'https://api.paystack.co/transaction/initialize');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer paystack-test-secret');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.amount, 12500);
    assert.equal(body.reference, 'cs_ref_123');
    return new Response(JSON.stringify({
      status: true,
      data: { authorization_url: 'https://checkout.paystack.com/provider-response', reference: 'cs_ref_123' }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  try {
    await withEnv({
      BILLING_PAYMENTS_ENABLED: 'true',
      BILLING_PAYMENTS_PUBLIC_WEBHOOK_BASE_URL: 'https://api.example.test',
      PAYSTACK_SECRET_KEY: 'paystack-test-secret'
    }, async () => {
      await assert.rejects(initializeProviderPayment('paystack', {
        reference: 'cs_ref_123',
        amountMinor: 12500,
        currency: 'NGN',
        email: 'payer@example.test',
        description: 'School subscription',
        tenantId: 'tenant-uuid',
        invoiceNumber: 'INV-1',
        callbackUrl: 'https://app.example.test/payment-return'
      }), ProviderIntegrationError);
      await assert.rejects(refundProviderPayment('paystack', '123', 12500, 'NGN', 'test refund'), ProviderIntegrationError);
      assert.equal(fetchMock.mock.callCount(), 0);
    });
  } finally {
    fetchMock.mock.restore();
    globalThis.fetch = previousFetch;
  }
});

test('payment initialization remains disabled until staging approval is explicitly enabled', async () => {
  await withEnv({
    BILLING_PAYMENTS_ENABLED: 'false',
    BILLING_PAYMENTS_PUBLIC_WEBHOOK_BASE_URL: 'https://api.example.test',
    PAYSTACK_SECRET_KEY: 'paystack-test-secret'
  }, async () => {
    await assert.rejects(
      initializeProviderPayment('paystack', {
        reference: 'cs_ref_123',
        amountMinor: 12500,
        currency: 'NGN',
        email: 'payer@example.test',
        description: 'School subscription',
        tenantId: 'tenant-uuid',
        invoiceNumber: 'INV-1',
        callbackUrl: 'https://app.example.test/payment-return'
      }),
      error => error instanceof ProviderIntegrationError && error.code === 'PROVIDER_NOT_CONFIGURED'
    );
  });
});

test('Paystack verification rejects provider-declared failure and classifies outages', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    status: false,
    data: { reference: 'cs_ref', id: 1, amount: 12500, currency: 'NGN', status: 'success' }
  }), { status: 200 }));
  try {
    await withEnv({ PAYSTACK_SECRET_KEY: 'paystack-test-secret' }, async () => {
      await assert.rejects(verifyProviderPayment('paystack', 'cs_ref', 12500),
        error => error instanceof ProviderIntegrationError && error.code === 'PROVIDER_REJECTED');
      fetchMock.mock.mockImplementation(async () => { throw new Error('network unavailable'); });
      await assert.rejects(verifyProviderPayment('paystack', 'cs_ref', 12500),
        error => error instanceof ProviderIntegrationError && error.code === 'PROVIDER_UNAVAILABLE');
    });
  } finally {
    fetchMock.mock.restore();
  }
});

test('Part K kill-switch: live payments fail closed when BILLING_PAYMENTS_LIVE_ENABLED is missing, false, empty, or invalid', () => {
  assert.equal(isLivePaymentsEnabled({}), false);
  assert.equal(isLivePaymentsEnabled({ BILLING_PAYMENTS_LIVE_ENABLED: 'false' }), false);
  assert.equal(isLivePaymentsEnabled({ BILLING_PAYMENTS_LIVE_ENABLED: '' }), false);
  assert.equal(isLivePaymentsEnabled({ BILLING_PAYMENTS_LIVE_ENABLED: 'TRUE' }), false);
  assert.equal(isLivePaymentsEnabled({ BILLING_PAYMENTS_LIVE_ENABLED: '1' }), false);
  assert.equal(isLivePaymentsEnabled({ BILLING_PAYMENTS_LIVE_ENABLED: 'yes' }), false);

  for (const val of [undefined, 'false', '', 'TRUE', '1', 'yes']) {
    assert.throws(
      () => requirePaymentsEnabled(val === undefined ? {} : { BILLING_PAYMENTS_LIVE_ENABLED: val }),
      error => error instanceof ProviderIntegrationError && error.code === 'PROVIDER_NOT_CONFIGURED'
    );
  }
});

test('Phase 5 readiness gate: BILLING_PAYMENTS_LIVE_ENABLED=true alone fails closed without all production prerequisites', () => {
  const report = evaluateLivePaymentReadiness({
    BILLING_PAYMENTS_LIVE_ENABLED: 'true',
    PAYSTACK_SECRET_KEY: 'sk_live_mock_only_never_real'
  });
  assert.equal(report.ready, false);
  assert.equal(report.environmentMode, 'development');
  assert.ok(report.missingPrerequisites.includes('BILLING_PAYMENTS_ENV=production'));
  assert.ok(report.missingPrerequisites.includes('BILLING_PAYMENTS_PRODUCTION_ACTIVATED=true'));
  assert.ok(report.missingPrerequisites.includes('BILLING_PAYMENTS_WEBHOOK_VERIFIED=true'));
  assert.throws(
    () => requirePaymentsEnabled({ BILLING_PAYMENTS_LIVE_ENABLED: 'true' }),
    error => error instanceof ProviderIntegrationError && error.code === 'PROVIDER_NOT_CONFIGURED'
  );
});

test('Phase 5 readiness gate: full production prerequisites enable live initialization and refunds for Paystack & Flutterwave, while rejecting test keys', async () => {
  let lastUrl = '';
  const fetchMock = mock.method(globalThis, 'fetch', async (input: unknown) => {
    lastUrl = String(input);
    if (lastUrl.includes('/transaction/initialize')) {
      return new Response(JSON.stringify({
        status: true,
        data: { authorization_url: 'https://checkout.paystack.com/live-session', reference: 'cs_live_1' }
      }), { status: 200 });
    }
    if (lastUrl.includes('flutterwave.com/v3/transactions/') && lastUrl.endsWith('/refund')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: { id: 778899, status: 'completed' }
      }), { status: 200 });
    }
    if (lastUrl.includes('flutterwave.com/v3/refunds/')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: { id: 778899, status: 'completed' }
      }), { status: 200 });
    }
    if (lastUrl.includes('paystack.co/integration/payment_session_timeout')) {
      return new Response(JSON.stringify({ status: true, data: { payment_session_timeout: 300 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ status: true, data: { id: 'rf_1', status: 'processed' } }), { status: 200 });
  });
  try {
    await withEnv(FULL_PRODUCTION_LIVE_ENV, async () => {
      assert.equal(getPaymentEnvironmentMode(), 'production');
      assert.equal(isLivePaymentsEnabled(), true);
      const result = await initializeProviderPayment('paystack', {
        reference: 'cs_live_1',
        amountMinor: 500000,
        currency: 'NGN',
        email: 'bursar@school.edu.ng',
        description: 'Academic Term Subscription',
        tenantId: 'tenant-1',
        invoiceNumber: 'INV-LIVE-1',
        callbackUrl: 'https://app.example.test/return'
      });
      assert.equal(result.authorizationUrl, 'https://checkout.paystack.com/live-session');

      const flwRefund = await refundProviderPayment('flutterwave', 'flw_tx_991', 250000, 'NGN', 'Approved partial refund');
      assert.equal(flwRefund.providerRefundId, '778899');
      assert.equal(flwRefund.providerRefundStatus, 'processed');

      const verifiedRefund = await verifyProviderRefundStatus('flutterwave', '778899', 'live');
      assert.equal(verifiedRefund.providerRefundStatus, 'processed');
    });

    await withEnv({
      ...FULL_PRODUCTION_LIVE_ENV,
      PAYSTACK_SECRET_KEY: 'sk_test_should_be_rejected_in_live',
      FLUTTERWAVE_SECRET_KEY: ''
    }, async () => {
      assert.equal(isLivePaymentsEnabled(), false);
      await assert.rejects(
        initializeProviderPayment('paystack', {
          reference: 'cs_live_2',
          amountMinor: 500000,
          currency: 'NGN',
          email: 'bursar@school.edu.ng',
          description: 'Academic Term Subscription',
          tenantId: 'tenant-1',
          invoiceNumber: 'INV-LIVE-2',
          callbackUrl: 'https://app.example.test/return'
        }),
        error => error instanceof ProviderIntegrationError && error.code === 'PROVIDER_NOT_CONFIGURED'
      );
    });

    await withEnv({
      BILLING_PAYMENTS_ENV: 'sandbox',
      BILLING_PAYMENTS_SANDBOX_ENABLED: 'true',
      PAYSTACK_SANDBOX_SECRET_KEY: 'sk_test_connectivity_mock'
    }, async () => {
      assert.equal(getPaymentEnvironmentMode(), 'sandbox');
      const conn = await testProviderConnectivity('paystack', 'sandbox');
      assert.equal(conn.connected, true);
      assert.equal(conn.mode, 'sandbox');
    });
  } finally {
    fetchMock.mock.restore();
  }
});

test('Part K kill-switch: sandbox verification works while live execution stays disabled, and rejects live keys in sandbox', async () => {
  assert.throws(() => assertLiveKeyNotUsedInSandbox('sk_live_abc'), ProviderIntegrationError);
  assert.throws(() => assertTestKeyNotUsedInLive('sk_test_abc'), ProviderIntegrationError);

  const fetchMock = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    status: true,
    data: { id: 99, reference: 'sbx_ref_1', amount: 1500000, currency: 'NGN', status: 'success' }
  }), { status: 200 }));
  try {
    await withEnv({
      BILLING_PAYMENTS_LIVE_ENABLED: 'false',
      BILLING_PAYMENTS_SANDBOX_ENABLED: 'true',
      PAYSTACK_SANDBOX_SECRET_KEY: 'sk_test_sandbox_verification_key'
    }, async () => {
      const verified = await verifySandboxProviderPayment('paystack', 'sbx_ref_1', 1500000);
      assert.equal(verified.executionMode, 'sandbox');
      assert.equal(verified.status, 'settled');
      assert.equal(verified.amountMinor, 1500000);
    });

    await withEnv({
      BILLING_PAYMENTS_LIVE_ENABLED: 'false',
      BILLING_PAYMENTS_SANDBOX_ENABLED: 'true',
      PAYSTACK_SANDBOX_SECRET_KEY: 'sk_live_must_never_run_in_sandbox'
    }, async () => {
      await assert.rejects(
        verifySandboxProviderPayment('paystack', 'sbx_ref_2', 1500000),
        error => error instanceof ProviderIntegrationError && error.code === 'PROVIDER_REJECTED'
      );
    });
  } finally {
    fetchMock.mock.restore();
  }
});

