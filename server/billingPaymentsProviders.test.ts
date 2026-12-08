import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mock, test } from 'node:test';
import {
  assertLiveKeyNotUsedInSandbox,
  assertTestKeyNotUsedInLive,
  initializeProviderPayment,
  isLivePaymentsEnabled,
  normalizeProviderWebhook,
  ProviderIntegrationError,
  refundProviderPayment,
  requirePaymentsEnabled,
  verifyProviderPayment,
  verifyProviderWebhookSignature,
  verifySandboxProviderPayment
} from './billingPaymentsProviders';

const SECRET_NAMES = [
  'BILLING_PAYMENTS_ENABLED',
  'BILLING_PAYMENTS_LIVE_ENABLED',
  'BILLING_PAYMENTS_SANDBOX_ENABLED',
  'PAYSTACK_SANDBOX_SECRET_KEY',
  'BILLING_PAYMENTS_PUBLIC_WEBHOOK_BASE_URL',
  'PAYSTACK_SECRET_KEY',
  'FLUTTERWAVE_WEBHOOK_SECRET_HASH',
  'OPAY_SECRET_KEY',
  'INTERSWITCH_WEBHOOK_SECRET',
  'BANK_TRANSFER_WEBHOOK_SECRET'
] as const;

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

test('Part K kill-switch: explicit BILLING_PAYMENTS_LIVE_ENABLED=true enables live initialization with live keys and rejects test keys', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    status: true,
    data: { authorization_url: 'https://checkout.paystack.com/live-session', reference: 'cs_live_1' }
  }), { status: 200 }));
  try {
    await withEnv({
      BILLING_PAYMENTS_LIVE_ENABLED: 'true',
      BILLING_PAYMENTS_PUBLIC_WEBHOOK_BASE_URL: 'https://api.example.test',
      PAYSTACK_SECRET_KEY: 'sk_live_mock_only_never_real'
    }, async () => {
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
    });

    await withEnv({
      BILLING_PAYMENTS_LIVE_ENABLED: 'true',
      BILLING_PAYMENTS_PUBLIC_WEBHOOK_BASE_URL: 'https://api.example.test',
      PAYSTACK_SECRET_KEY: 'sk_test_should_be_rejected_in_live'
    }, async () => {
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
        error => error instanceof ProviderIntegrationError && error.code === 'PROVIDER_REJECTED'
      );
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

