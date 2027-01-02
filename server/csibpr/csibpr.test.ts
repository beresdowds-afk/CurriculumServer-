import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createCsibprApp } from '../../apps/school-instance-billing-payments-runtime/server';
import { CANONICAL_MIGRATION_REGISTRY } from '../../packages/shared-types/src/canonicalMigrationRegistry';
import {
  CSIBPR_API_PREFIX,
  CSIBPR_CONTRACT_VERSION,
  CSIBPR_LOGICAL_WORKLOAD,
  type CsibprAuthorizedProviderRecord,
  type CsibprProviderCode,
  type CsibprSchoolInstanceIdentity
} from '../../packages/shared-types/src/csibpr';
import { SchoolBillingPaymentsPanel } from '../../src/components/SchoolBillingPaymentsPanel';
import { createAuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { F20AccountingPort, F20JournalPostRequest } from '../payroll/payrollF20Bridge';
import type { PaymentProviderCredentialBundle } from '../security/googleRuntimeAuth';
import { ServerTenantTokenService } from '../tenantTokenService';
import {
  CSIBPR_PROVIDER_CAPABILITIES,
  CsibprProviderAdapterRegistry,
  FlutterwaveCsibprAdapter,
  PaystackCsibprAdapter,
  StripeCsibprAdapter
} from './csibprProviderAdapters';
import { InMemoryCsibprRepository } from './csibprRepository';
import {
  CsibprError,
  CsibprService,
  type CsibprProviderConfigPort
} from './csibprService';

const TEST_IDENTITY: CsibprSchoolInstanceIdentity = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  schoolId: '22222222-2222-4222-8222-222222222222',
  schoolInstanceId: 'inst-greenfield-001',
  schoolSlug: 'greenfield-academy',
  projectId: 'curious-subject-477114-e4',
  region: 'europe-west1',
  runtimeServiceAccountEmail: 'csibpr-greenfield@curious-subject-477114-e4.iam.gserviceaccount.com',
  databaseArchitecture: 'central_supabase_rls',
  providerEnvironment: 'sandbox'
};

const TEST_SECRET_PAYSTACK = 'sk_test_greenfield_paystack_000111222';
const TEST_SECRET_FLW = 'FLWSECK_TEST-greenfield-flw-000111222';
const TEST_HASH_FLW = 'flw-webhook-hash-greenfield-999';
const TEST_SECRET_STRIPE = 'sk_test_greenfield_stripe_000111222';
const TEST_WHSEC_STRIPE = 'whsec_greenfield_stripe_secret_999';

function makePrincipal(tenantId = TEST_IDENTITY.tenantId, role = 'school_bursar') {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_flow',
      schoolName: 'Greenfield Academy',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'central_supabase_rls',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'csibpr-test',
      audience: 'school_finance',
      role,
      issuedAt: now,
      expiresAt: now + 3600,
      tokenSignature: 'test-sig',
      permissions: Object.values(PERMISSIONS),
      userId: `user-${role}`,
      applicationInstanceId: TEST_IDENTITY.schoolInstanceId
    }
  });
}

function makeActor(
  principal = makePrincipal(),
  roleCode = 'school_bursar',
  permissions: readonly string[] = [
    PERMISSIONS.payrollView,
    PERMISSIONS.payrollPrepare,
    PERMISSIONS.payrollFinalize,
    PERMISSIONS.payrollPaymentView,
    PERMISSIONS.payrollPaymentInitiate,
    PERMISSIONS.payrollPaymentAuthorize,
    PERMISSIONS.payrollReconcile,
    PERMISSIONS.payrollReportsView,
    PERMISSIONS.bursaryFeesManage,
    PERMISSIONS.schoolFinanceAccountingPost,
    PERMISSIONS.schoolFinanceAccountingRead
  ]
) {
  return createAuthorizedPrincipal({
    tenant: principal,
    userId: `user-${roleCode}`,
    sessionId: `sess-${roleCode}`,
    grants: [{ roleCode, permissions, scopes: [] }]
  });
}

function makeConfigPort(
  providers: readonly CsibprAuthorizedProviderRecord[],
  credsByProvider: Partial<Record<CsibprProviderCode, PaymentProviderCredentialBundle>>
): CsibprProviderConfigPort {
  return {
    listAuthorizedProviders: async () => providers,
    leaseServerSideCredentials: async (_identity, code) => credsByProvider[code] ?? null
  };
}

class StubF20Port implements F20AccountingPort {
  public available = true;
  public posted: F20JournalPostRequest[] = [];

  async isAvailableForSchool(): Promise<boolean> {
    return this.available;
  }

  async postIdempotentJournalEntry(input: F20JournalPostRequest): Promise<{ readonly journalEntryId: string }> {
    if (!this.available) {
      throw new Error('F20 ledger database temporarily unavailable');
    }
    const existingIdx = this.posted.findIndex(p => p.idempotencyKey === input.idempotencyKey);
    if (existingIdx >= 0) {
      return {
        journalEntryId: `f20-je-${existingIdx + 1}`
      };
    }
    const totalDr = input.lines.reduce((s, l) => s + l.debitMinor, 0);
    const totalCr = input.lines.reduce((s, l) => s + l.creditMinor, 0);
    assert.equal(totalDr, totalCr, 'F20 journal lines must always be strictly balanced');
    this.posted.push(input);
    const idx = this.posted.length;
    return {
      journalEntryId: `f20-je-${idx}`
    };
  }
}

function buildDefaultProviders(): CsibprAuthorizedProviderRecord[] {
  return [
    {
      providerCode: 'paystack',
      displayName: 'Paystack',
      enabled: true,
      isPrimary: true,
      fallbackPriority: 1,
      credentialStatus: 'active',
      secretVersionRef: `projects/curious-subject-477114-e4/secrets/school-${TEST_IDENTITY.tenantId}-paystack/versions/1`,
      webhookEndpointPath: `${CSIBPR_API_PREFIX}/webhooks/paystack`,
      capabilities: CSIBPR_PROVIDER_CAPABILITIES.paystack
    },
    {
      providerCode: 'flutterwave',
      displayName: 'Flutterwave',
      enabled: true,
      isPrimary: false,
      fallbackPriority: 2,
      credentialStatus: 'active',
      secretVersionRef: `projects/curious-subject-477114-e4/secrets/school-${TEST_IDENTITY.tenantId}-flutterwave/versions/1`,
      webhookEndpointPath: `${CSIBPR_API_PREFIX}/webhooks/flutterwave`,
      capabilities: CSIBPR_PROVIDER_CAPABILITIES.flutterwave
    },
    {
      providerCode: 'stripe',
      displayName: 'Stripe',
      enabled: true,
      isPrimary: false,
      fallbackPriority: 3,
      credentialStatus: 'active',
      secretVersionRef: `projects/curious-subject-477114-e4/secrets/school-${TEST_IDENTITY.tenantId}-stripe/versions/1`,
      webhookEndpointPath: `${CSIBPR_API_PREFIX}/webhooks/stripe`,
      capabilities: CSIBPR_PROVIDER_CAPABILITIES.stripe
    },
    {
      providerCode: 'opay',
      displayName: 'OPay',
      enabled: true,
      isPrimary: false,
      fallbackPriority: 4,
      credentialStatus: 'active',
      secretVersionRef: `projects/curious-subject-477114-e4/secrets/school-${TEST_IDENTITY.tenantId}-opay/versions/1`,
      webhookEndpointPath: `${CSIBPR_API_PREFIX}/webhooks/opay`,
      capabilities: CSIBPR_PROVIDER_CAPABILITIES.opay
    }
  ];
}

function buildDefaultCreds(): Partial<Record<CsibprProviderCode, PaymentProviderCredentialBundle>> {
  return {
    paystack: {
      provider: 'paystack',
      secretKey: TEST_SECRET_PAYSTACK,
      webhookSecret: TEST_SECRET_PAYSTACK,
      environment: 'sandbox'
    },
    flutterwave: {
      provider: 'flutterwave',
      secretKey: TEST_SECRET_FLW,
      webhookSecret: TEST_HASH_FLW,
      environment: 'sandbox'
    },
    stripe: {
      provider: 'stripe',
      secretKey: TEST_SECRET_STRIPE,
      webhookSecret: TEST_WHSEC_STRIPE,
      environment: 'sandbox'
    },
    opay: {
      provider: 'opay',
      secretKey: 'opay_test_secret_000',
      environment: 'sandbox'
    }
  };
}

function createMockFetch(handlers: {
  paystackInitStatus?: number;
  paystackVerifyAmountMinor?: number;
  paystackVerifyCurrency?: string;
  paystackVerifyStatus?: string;
  flwVerifyStatus?: string;
  flwVerifyAmountMajor?: number;
  stripeVerifyStatus?: string;
  stripeVerifyAmountMinor?: number;
  callLog?: string[];
}): typeof fetch {
  return (async (urlInput: string | URL | Request, init?: RequestInit) => {
    const url = String(urlInput);
    handlers.callLog?.push(`${init?.method || 'GET'} ${url}`);

    if (url.includes('api.paystack.co/transaction/initialize')) {
      const status = handlers.paystackInitStatus ?? 200;
      if (status !== 200) {
        return new Response(JSON.stringify({ status: false, message: 'Temporary gateway outage' }), { status });
      }
      const parsed = JSON.parse(String(init?.body || '{}')) as { reference?: string };
      return new Response(
        JSON.stringify({
          status: true,
          data: {
            authorization_url: `https://checkout.paystack.com/${parsed.reference}`,
            access_code: `acc_${parsed.reference}`,
            reference: parsed.reference
          }
        }),
        { status: 200 }
      );
    }

    if (url.includes('api.paystack.co/transaction/verify/')) {
      const ref = decodeURIComponent(url.split('/transaction/verify/')[1] || '');
      return new Response(
        JSON.stringify({
          status: true,
          data: {
            id: 990011,
            reference: ref,
            status: handlers.paystackVerifyStatus ?? 'success',
            amount: handlers.paystackVerifyAmountMinor ?? 15000000,
            currency: handlers.paystackVerifyCurrency ?? 'NGN',
            fees: 20000,
            paid_at: '2027-01-02T10:00:00.000Z'
          }
        }),
        { status: 200 }
      );
    }

    if (url.includes('api.paystack.co/refund')) {
      return new Response(
        JSON.stringify({
          status: true,
          data: { id: 551122, status: 'processed' }
        }),
        { status: 200 }
      );
    }

    if (url.includes('api.flutterwave.com/v3/payments')) {
      return new Response(
        JSON.stringify({
          status: 'success',
          data: { link: 'https://checkout.flutterwave.com/v3/hosted/pay/flw-test-link' }
        }),
        { status: 200 }
      );
    }

    if (url.includes('api.flutterwave.com/v3/transactions/verify_by_reference')) {
      return new Response(
        JSON.stringify({
          status: 'success',
          data: {
            id: 882233,
            status: handlers.flwVerifyStatus ?? 'successful',
            amount: handlers.flwVerifyAmountMajor ?? 150000,
            currency: 'NGN',
            app_fee: 1500,
            created_at: '2027-01-02T10:05:00.000Z'
          }
        }),
        { status: 200 }
      );
    }

    if (url.includes('api.stripe.com/v1/checkout/sessions') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({
          id: 'cs_test_stripe_session_123',
          url: 'https://checkout.stripe.com/c/pay/cs_test_stripe_session_123',
          payment_intent: 'pi_test_123'
        }),
        { status: 200 }
      );
    }

    if (url.includes('api.stripe.com/v1/checkout/sessions?')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'cs_test_stripe_session_123',
              payment_status: handlers.stripeVerifyStatus ?? 'paid',
              amount_total: handlers.stripeVerifyAmountMinor ?? 15000000,
              currency: 'ngn',
              payment_intent: 'pi_test_123',
              created: Math.floor(Date.now() / 1000)
            }
          ]
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ error: `Unhandled mock URL: ${url}` }), { status: 404 });
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------
// 1. Dedicated School Identity & IAM Hardening
// ---------------------------------------------------------------------------
test('CSIBPR refuses startup on shared service accounts or when provisioner signing key is present', () => {
  const repo = new InMemoryCsibprRepository();
  const configPort = makeConfigPort(buildDefaultProviders(), buildDefaultCreds());
  const f20 = new StubF20Port();

  assert.throws(
    () =>
      new CsibprService({
        identity: {
          ...TEST_IDENTITY,
          runtimeServiceAccountEmail: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com'
        },
        repository: repo,
        providerConfigPort: configPort,
        f20AccountingPort: f20,
        env: {}
      }),
    /central|shared identity|cannot run/i
  );

  assert.throws(
    () =>
      new CsibprService({
        identity: TEST_IDENTITY,
        repository: repo,
        providerConfigPort: configPort,
        f20AccountingPort: f20,
        env: { PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY: 'forbidden-cipa-key' }
      }),
    /PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY/i
  );
});

// ---------------------------------------------------------------------------
// 2. Cross-School / Cross-Tenant Isolation
// ---------------------------------------------------------------------------
test('CSIBPR blocks cross-tenant access with 403 SCHOOL_INSTANCE_IDENTITY_MISMATCH', async () => {
  const service = new CsibprService({
    identity: TEST_IDENTITY,
    repository: new InMemoryCsibprRepository(),
    providerConfigPort: makeConfigPort(buildDefaultProviders(), buildDefaultCreds()),
    f20AccountingPort: new StubF20Port(),
    env: {}
  });

  const intruderPrincipal = makePrincipal('99999999-9999-4999-8999-999999999999', 'school_bursar');
  const intruderActor = makeActor(intruderPrincipal);

  await assert.rejects(
    () => service.listInvoices(intruderPrincipal, intruderActor),
    (err: unknown) => err instanceof CsibprError && err.httpStatus === 403 && err.code === 'SCHOOL_INSTANCE_IDENTITY_MISMATCH'
  );
});

// ---------------------------------------------------------------------------
// 3. Multi-Provider Routing, Fallback on Retryable Outage & Honest Capability Gating
// ---------------------------------------------------------------------------
test('CSIBPR routes primary provider, falls back on 503 outage, and blocks unsupported capabilities', async () => {
  const callLog: string[] = [];
  const mockFetch = createMockFetch({ paystackInitStatus: 503, callLog });
  const registry = new CsibprProviderAdapterRegistry([
    new PaystackCsibprAdapter(mockFetch),
    new FlutterwaveCsibprAdapter(mockFetch),
    new StripeCsibprAdapter(mockFetch)
  ]);

  const service = new CsibprService({
    identity: TEST_IDENTITY,
    repository: new InMemoryCsibprRepository(),
    providerConfigPort: makeConfigPort(buildDefaultProviders(), buildDefaultCreds()),
    adapterRegistry: registry,
    f20AccountingPort: new StubF20Port(),
    env: {}
  });

  const principal = makePrincipal();
  const actor = makeActor(principal);

  const result = await service.initiatePaymentCollection(principal, actor, {
    amountMinor: 15000000,
    payerEmail: 'parent@greenfield.edu.ng',
    payerName: 'Mrs. Adebayo',
    idempotencyKey: 'fallback-collect-001'
  });

  assert.equal(result.fallbackUsed, true);
  assert.equal(result.transaction.providerCode, 'flutterwave');
  assert.equal(result.transaction.status, 'initialized');
  assert.equal(result.transaction.providerVerified, false);
  assert.ok(result.transaction.checkoutUrl?.includes('checkout.flutterwave.com'));

  await assert.rejects(
    () =>
      service.initiatePaymentCollection(principal, actor, {
        amountMinor: 500000,
        payerEmail: 'parent@greenfield.edu.ng',
        payerName: 'Mrs. Adebayo',
        providerCode: 'interswitch',
        idempotencyKey: 'unauth-provider-001'
      }),
    (err: unknown) => err instanceof CsibprError && err.httpStatus === 403 && err.code === 'PROVIDER_NOT_AUTHORIZED'
  );

  await assert.rejects(
    () =>
      service.initiatePaymentCollection(principal, actor, {
        amountMinor: 500000,
        payerEmail: 'parent@greenfield.edu.ng',
        payerName: 'Mrs. Adebayo',
        providerCode: 'opay',
        allowFallback: false,
        idempotencyKey: 'opay-unsupported-001'
      }),
    (err: unknown) =>
      err instanceof CsibprError &&
      (err.httpStatus === 422 || err.httpStatus === 400) &&
      /does not support automated checkout/i.test(err.message)
  );

  assert.equal(CSIBPR_PROVIDER_CAPABILITIES.stripe.supportsSingleDisbursement, false);
});

// ---------------------------------------------------------------------------
// 4 & 5. F21.1 Invoice + Idempotent Collection + Independent Verification + Mismatch Guard
// ---------------------------------------------------------------------------
test('CSIBPR enforces idempotency, independent verification, invoice settlement, and amount mismatch blocking', async () => {
  const callLog: string[] = [];
  const mockFetch = createMockFetch({ paystackVerifyAmountMinor: 15000000, callLog });
  const registry = new CsibprProviderAdapterRegistry([
    new PaystackCsibprAdapter(mockFetch),
    new FlutterwaveCsibprAdapter(mockFetch),
    new StripeCsibprAdapter(mockFetch)
  ]);
  const f20 = new StubF20Port();
  const service = new CsibprService({
    identity: TEST_IDENTITY,
    repository: new InMemoryCsibprRepository(),
    providerConfigPort: makeConfigPort(buildDefaultProviders(), buildDefaultCreds()),
    adapterRegistry: registry,
    f20AccountingPort: f20,
    env: {}
  });

  const principal = makePrincipal();
  const actor = makeActor(principal);

  const created = await service.createInvoice(principal, actor, {
    payerType: 'parent_guardian',
    payerReferenceId: 'student-1042',
    payerName: 'Chidi Okonkwo',
    payerEmail: 'okonkwo.family@example.com',
    dueDate: '2027-02-01',
    lineItems: [
      { description: 'Term 2 Tuition', category: 'tuition_fee', quantity: 1, unitAmountMinor: 12000000 },
      { description: 'School Bus Levy', category: 'transport_fee', quantity: 1, unitAmountMinor: 3000000 }
    ]
  });
  const invoice = created.invoice;

  assert.equal(invoice.totalAmountMinor, 15000000);
  assert.equal(invoice.balanceDueMinor, 15000000);
  assert.equal(invoice.status, 'issued');
  assert.equal(f20.posted.length, 1); // invoice_issued posted

  const init1 = await service.initiatePaymentCollection(principal, actor, {
    invoiceId: invoice.id,
    amountMinor: 15000000,
    payerEmail: 'okonkwo.family@example.com',
    payerName: 'Chidi Okonkwo',
    idempotencyKey: 'inv-pay-idemp-001'
  });
  assert.equal(init1.idempotentReplay, false);
  assert.equal(init1.transaction.status, 'initialized');

  const initCallsBefore = callLog.filter(c => c.includes('/transaction/initialize')).length;
  const init2 = await service.initiatePaymentCollection(principal, actor, {
    invoiceId: invoice.id,
    amountMinor: 15000000,
    payerEmail: 'okonkwo.family@example.com',
    payerName: 'Chidi Okonkwo',
    idempotencyKey: 'inv-pay-idemp-001'
  });
  assert.equal(init2.idempotentReplay, true);
  assert.equal(init2.transaction.id, init1.transaction.id);
  assert.equal(callLog.filter(c => c.includes('/transaction/initialize')).length, initCallsBefore);

  const verified = await service.verifyPaymentTransaction(
    principal,
    actor,
    init1.transaction.transactionReference
  );
  assert.equal(verified.transaction.status, 'succeeded');
  assert.equal(verified.transaction.providerVerified, true);
  assert.equal(verified.invoice?.status, 'paid');
  assert.equal(verified.invoice?.balanceDueMinor, 0);
  assert.equal(f20.posted.length, 2); // invoice_issued + payment_settled

  await assert.rejects(
    () => service.voidInvoice(principal, actor, invoice.id, 'Accidental click'),
    (err: unknown) => err instanceof CsibprError && err.httpStatus === 409
  );

  // Amount mismatch from provider blocks settlement & marks disputed
  const mismatchFetch = createMockFetch({ paystackVerifyAmountMinor: 1000000 });
  const mismatchService = new CsibprService({
    identity: TEST_IDENTITY,
    repository: new InMemoryCsibprRepository(),
    providerConfigPort: makeConfigPort(buildDefaultProviders(), buildDefaultCreds()),
    adapterRegistry: new CsibprProviderAdapterRegistry([new PaystackCsibprAdapter(mismatchFetch)]),
    f20AccountingPort: new StubF20Port(),
    env: {}
  });
  const initMismatch = await mismatchService.initiatePaymentCollection(principal, actor, {
    amountMinor: 5000000,
    payerEmail: 'parent@example.com',
    payerName: 'Mismatch Parent',
    idempotencyKey: 'mismatch-001'
  });
  await assert.rejects(
    () => mismatchService.verifyPaymentTransaction(principal, actor, initMismatch.transaction.transactionReference),
    (err: unknown) => err instanceof CsibprError && err.httpStatus === 409 && err.code === 'AMOUNT_OR_CURRENCY_MISMATCH'
  );
  const txsAfterMismatch = await mismatchService.listTransactions(principal, actor);
  assert.equal(txsAfterMismatch[0].status, 'disputed');
});

// ---------------------------------------------------------------------------
// 6. Signed Webhook Verification (Paystack, Flutterwave, Stripe) & Idempotent Deduplication
// ---------------------------------------------------------------------------
test('CSIBPR verifies Paystack/Flutterwave/Stripe raw-body webhooks, rejects invalid signatures, and deduplicates replays', async () => {
  const mockFetch = createMockFetch({
    paystackVerifyAmountMinor: 15000000,
    stripeVerifyAmountMinor: 15000000
  });
  const service = new CsibprService({
    identity: TEST_IDENTITY,
    repository: new InMemoryCsibprRepository(),
    providerConfigPort: makeConfigPort(buildDefaultProviders(), buildDefaultCreds()),
    adapterRegistry: new CsibprProviderAdapterRegistry([
      new PaystackCsibprAdapter(mockFetch),
      new FlutterwaveCsibprAdapter(mockFetch),
      new StripeCsibprAdapter(mockFetch)
    ]),
    f20AccountingPort: new StubF20Port(),
    env: {}
  });

  const principal = makePrincipal();
  const actor = makeActor(principal);

  const txInit = await service.initiatePaymentCollection(principal, actor, {
    amountMinor: 15000000,
    payerEmail: 'guardian@example.com',
    payerName: 'Mrs. Bello',
    providerCode: 'paystack',
    idempotencyKey: 'wh-paystack-001'
  });

  const paystackPayload = JSON.stringify({
    event: 'charge.success',
    data: {
      id: 774411,
      reference: txInit.transaction.transactionReference,
      amount: 15000000,
      currency: 'NGN',
      status: 'success'
    }
  });

  await assert.rejects(
    () =>
      service.processProviderWebhook({
        providerCode: 'paystack',
        rawBody: paystackPayload,
        headers: { 'x-paystack-signature': 'deadbeef0000' }
      }),
    (err: unknown) => err instanceof CsibprError && err.httpStatus === 401 && err.code === 'WEBHOOK_SIGNATURE_INVALID'
  );

  const validPaystackSig = createHmac('sha512', TEST_SECRET_PAYSTACK)
    .update(paystackPayload, 'utf8')
    .digest('hex');

  const wh1 = await service.processProviderWebhook({
    providerCode: 'paystack',
    rawBody: paystackPayload,
    headers: { 'x-paystack-signature': validPaystackSig }
  });
  assert.equal(wh1.accepted, true);
  assert.equal(wh1.duplicateIgnored, false);
  assert.equal(wh1.verifiedTransaction?.status, 'succeeded');

  const wh2 = await service.processProviderWebhook({
    providerCode: 'paystack',
    rawBody: paystackPayload,
    headers: { 'x-paystack-signature': validPaystackSig }
  });
  assert.equal(wh2.accepted, true);
  assert.equal(wh2.duplicateIgnored, true);

  const flwPayload = JSON.stringify({
    event: 'charge.completed',
    data: { id: 882233, tx_ref: 'non-existent-ref', amount: 150000, currency: 'NGN', status: 'successful' }
  });
  const flwOk = await service.processProviderWebhook({
    providerCode: 'flutterwave',
    rawBody: flwPayload,
    headers: { 'verif-hash': TEST_HASH_FLW }
  });
  assert.equal(flwOk.accepted, true);

  const stripePayload = JSON.stringify({
    id: 'evt_test_stripe_001',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_1', client_reference_id: 'non-existent-ref', amount_total: 15000000, currency: 'ngn' } }
  });
  const staleTs = Math.floor(Date.now() / 1000) - 900;
  const staleSig = createHmac('sha256', TEST_WHSEC_STRIPE)
    .update(`${staleTs}.${stripePayload}`, 'utf8')
    .digest('hex');
  await assert.rejects(
    () =>
      service.processProviderWebhook({
        providerCode: 'stripe',
        rawBody: stripePayload,
        headers: { 'stripe-signature': `t=${staleTs},v1=${staleSig}` }
      }),
    (err: unknown) => err instanceof CsibprError && err.httpStatus === 401
  );

  const freshTs = Math.floor(Date.now() / 1000);
  const freshSig = createHmac('sha256', TEST_WHSEC_STRIPE)
    .update(`${freshTs}.${stripePayload}`, 'utf8')
    .digest('hex');
  const stripeOk = await service.processProviderWebhook({
    providerCode: 'stripe',
    rawBody: stripePayload,
    headers: { 'stripe-signature': `t=${freshTs},v1=${freshSig}` }
  });
  assert.equal(stripeOk.accepted, true);
});

// ---------------------------------------------------------------------------
// 7, 8 & 9. Refunds (Principal without Bursar), Reconciliation & F20 Outbox Recovery
// ---------------------------------------------------------------------------
test('CSIBPR executes authorized refunds, reconciles provider discrepancies, and recovers F20 accounting outbox', async () => {
  const mockFetch = createMockFetch({ paystackVerifyAmountMinor: 10000000 });
  const f20 = new StubF20Port();
  const service = new CsibprService({
    identity: TEST_IDENTITY,
    repository: new InMemoryCsibprRepository(),
    providerConfigPort: makeConfigPort(buildDefaultProviders(), buildDefaultCreds()),
    adapterRegistry: new CsibprProviderAdapterRegistry([new PaystackCsibprAdapter(mockFetch)]),
    f20AccountingPort: f20,
    env: {}
  });

  const principal = makePrincipal(TEST_IDENTITY.tenantId, 'principal');
  const principalActor = makeActor(principal, 'principal', [
    PERMISSIONS.payrollFinalize,
    PERMISSIONS.payrollPaymentInitiate,
    PERMISSIONS.payrollPaymentAuthorize,
    PERMISSIONS.payrollReconcile,
    PERMISSIONS.payrollReportsView,
    PERMISSIONS.payrollView
  ]);

  const tx1 = await service.initiatePaymentCollection(principal, principalActor, {
    amountMinor: 10000000,
    payerEmail: 'parent@school.ng',
    payerName: 'Mr. Yusuf',
    providerCode: 'paystack',
    idempotencyKey: 'f20-outage-pay-001'
  });

  // Simulate F20 outage during verification -> payment settles, outbox queues f20_unavailable
  f20.available = false;
  const verifiedDuringOutage = await service.verifyPaymentTransaction(
    principal,
    principalActor,
    tx1.transaction.transactionReference
  );
  assert.equal(verifiedDuringOutage.transaction.status, 'succeeded');
  assert.equal(verifiedDuringOutage.f20OutboxEvent?.status, 'f20_unavailable');

  // F20 recovers -> retry posts balanced journal
  f20.available = true;
  const retried = await service.retryPendingF20Outbox(principal, principalActor);
  assert.equal(retried.filter(e => e.status === 'posted').length, 1);
  assert.equal(f20.posted.length, 1);

  // Principal refunds NGN 40,000 (4,000,000 kobo)
  const refundRes = await service.initiateRefund(principal, principalActor, {
    transactionId: tx1.transaction.id,
    amountMinor: 4000000,
    reason: 'Partial fee adjustment approved by Principal',
    idempotencyKey: 'refund-principal-001'
  });
  assert.equal(refundRes.transaction.status, 'partially_refunded');
  assert.equal(refundRes.transaction.refundedAmountMinor, 4000000);
  assert.equal(f20.posted.length, 2);

  // Over-refund rejected
  await assert.rejects(
    () =>
      service.initiateRefund(principal, principalActor, {
        transactionId: tx1.transaction.id,
        amountMinor: 9000000,
        reason: 'Too much',
        idempotencyKey: 'refund-too-much-001'
      }),
    (err: unknown) =>
      err instanceof CsibprError &&
      (err.httpStatus === 400 || err.httpStatus === 409) &&
      /exceeds eligible refundable balance/i.test(err.message)
  );

  // Create a second unverified tx and reconcile -> auto-updates from provider
  await service.initiatePaymentCollection(principal, principalActor, {
    amountMinor: 10000000,
    payerEmail: 'parent2@school.ng',
    payerName: 'Mrs. Eze',
    providerCode: 'paystack',
    idempotencyKey: 'recon-stale-001'
  });

  const reconSummary = await service.runReconciliation(principal, principalActor, {
    providerCode: 'paystack'
  });
  assert.ok(reconSummary.checkedCount >= 2);
  assert.equal(reconSummary.autoUpdatedCount, 1);

  const report = await service.getBillingSummaryReport(principal, principalActor);
  assert.equal(report.totalCollectedMinor, 20000000);
  assert.equal(report.totalRefundedMinor, 4000000);
});

// ---------------------------------------------------------------------------
// 10. Standalone Dedicated Cloud Run HTTP Server (createCsibprApp)
// ---------------------------------------------------------------------------
test('CSIBPR standalone Cloud Run Express app enforces healthz, readyz, school token auth, OIDC service auth, and raw-body webhooks', async () => {
  const mockFetch = createMockFetch({ paystackVerifyAmountMinor: 7500000 });
  const service = new CsibprService({
    identity: TEST_IDENTITY,
    repository: new InMemoryCsibprRepository(),
    providerConfigPort: makeConfigPort(buildDefaultProviders(), buildDefaultCreds()),
    adapterRegistry: new CsibprProviderAdapterRegistry([new PaystackCsibprAdapter(mockFetch)]),
    f20AccountingPort: new StubF20Port(),
    env: {}
  });

  const handle = createCsibprApp({
    service,
    pool: null,
    env: {
      CSIBPR_SERVICE_AUDIENCE: 'https://csibpr-greenfield.run.app',
      CSIBPR_ALLOWED_SERVICE_CALLERS: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com'
    },
    verifyServiceToken: async token => {
      if (token === 'valid-oidc-token') {
        return {
          email: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
          subject: 'sub-backend',
          audience: 'https://csibpr-greenfield.run.app',
          issuer: 'https://accounts.google.com',
          expiresAt: Math.floor(Date.now() / 1000) + 300
        };
      }
      if (token === 'rogue-oidc-token') {
        return {
          email: 'rogue@evil.example.com',
          subject: 'sub-rogue',
          audience: 'https://csibpr-greenfield.run.app',
          issuer: 'https://accounts.google.com',
          expiresAt: Math.floor(Date.now() / 1000) + 300
        };
      }
      return undefined;
    }
  });

  const server = handle.app.listen(0);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Probes
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const readyRes = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);
    const readyJson = (await readyRes.json()) as { ready: boolean; schoolInstance: { schoolId: string } };
    assert.equal(readyJson.ready, true);
    assert.equal(readyJson.schoolInstance.schoolId, TEST_IDENTITY.schoolId);
    assert.ok(!JSON.stringify(readyJson).includes(TEST_SECRET_PAYSTACK));

    // 2. Unauthenticated rejected with 401
    const unauthRes = await fetch(`${baseUrl}${CSIBPR_API_PREFIX}/invoices`);
    assert.equal(unauthRes.status, 401);

    // 3. Unauthorized Google OIDC caller rejected with 401
    const rogueRes = await fetch(`${baseUrl}${CSIBPR_API_PREFIX}/invoices`, {
      headers: { authorization: 'Bearer rogue-oidc-token' }
    });
    assert.equal(rogueRes.status, 401);

    // 4. Valid School Tenant Token creates invoice
    const tenantToken = ServerTenantTokenService.issueTenantToken(
      {
        id: TEST_IDENTITY.tenantId,
        appId: 'app_curriculum_flow',
        schoolName: 'Greenfield Academy',
        subscriptionTier: 'enterprise',
        status: 'active'
      },
      'school_bursar',
      3600,
      'bursar@greenfield.edu.ng',
      'bursar-001',
      'sess-001',
      TEST_IDENTITY.schoolInstanceId
    );

    const createInvRes = await fetch(`${baseUrl}${CSIBPR_API_PREFIX}/invoices`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tenantToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        payerType: 'parent_guardian',
        payerReferenceId: 'student-555',
        payerName: 'Amaka Obi',
        payerEmail: 'amaka@example.com',
        dueDate: '2027-03-01',
        lineItems: [
          { description: 'WAEC Registration Fee', category: 'examination_fee', quantity: 1, unitAmountMinor: 7500000 }
        ]
      })
    });
    assert.equal(createInvRes.status, 201);
    const invJson = (await createInvRes.json()) as { invoice: { id: string } };

    // 5. Valid OIDC caller initiates collection
    const collectRes = await fetch(`${baseUrl}${CSIBPR_API_PREFIX}/payments/collect`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-oidc-token',
        'content-type': 'application/json',
        'x-csibpr-tenant-id': TEST_IDENTITY.tenantId,
        'x-csibpr-actor-user-id': 'bursar-001',
        'x-csibpr-actor-role': 'school_bursar'
      },
      body: JSON.stringify({
        invoiceId: invJson.invoice.id,
        amountMinor: 7500000,
        payerEmail: 'amaka@example.com',
        payerName: 'Amaka Obi',
        idempotencyKey: 'http-collect-001'
      })
    });
    assert.equal(collectRes.status, 201);
    const collectJson = (await collectRes.json()) as { transaction: { transactionReference: string } };

    // 6. Signed Paystack raw-body HTTP webhook verifies and settles
    const rawWebhook = JSON.stringify({
      event: 'charge.success',
      data: { id: 440099, reference: collectJson.transaction.transactionReference, amount: 7500000, currency: 'NGN', status: 'success' }
    });
    const sig = createHmac('sha512', TEST_SECRET_PAYSTACK).update(rawWebhook, 'utf8').digest('hex');
    const whRes = await fetch(`${baseUrl}${CSIBPR_API_PREFIX}/webhooks/paystack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-paystack-signature': sig },
      body: rawWebhook
    });
    assert.equal(whRes.status, 200);
    const whJson = (await whRes.json()) as { verifiedTransaction?: { status: string } };
    assert.equal(whJson.verifiedTransaction?.status, 'succeeded');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// ---------------------------------------------------------------------------
// 11. Migration 118 Security Invariants, Canonical Registry & Administrative Suite UI SSR
// ---------------------------------------------------------------------------
test('Migration 118 enforces Forced RLS & append-only triggers, is registered canonically, and CSIBPR UI renders cleanly', () => {
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'src/db/migrations/118_csibpr_school_billing_payments_runtime.sql'),
    'utf8'
  );
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON TABLE school_finance\.csibpr_invoices FROM PUBLIC/);
  assert.match(sql, /production\.is_verified_tenant_context\(tenant_id\)/);
  assert.match(sql, /prevent_csibpr_append_only_mutation/);
  assert.ok(!sql.includes('secret_key'), 'Migration 118 must never store raw provider secret keys');

  const regEntry = CANONICAL_MIGRATION_REGISTRY.find(m => m.version === 118);
  assert.ok(regEntry, 'Migration 118 must be registered in CANONICAL_MIGRATION_REGISTRY');
  assert.equal(regEntry.standaloneSchoolSafe, true);

  const html = renderToStaticMarkup(
    React.createElement(SchoolBillingPaymentsPanel, {
      schoolId: TEST_IDENTITY.schoolId,
      schoolName: 'Greenfield Academy',
      currentUserRole: 'school_bursar',
      initialProviders: buildDefaultProviders(),
      initialReadiness: {
        service: CSIBPR_LOGICAL_WORKLOAD,
        contractVersion: CSIBPR_CONTRACT_VERSION,
        ready: true,
        identityLocked: true,
        schoolInstance: {
          tenantId: TEST_IDENTITY.tenantId,
          schoolId: TEST_IDENTITY.schoolId,
          schoolInstanceId: TEST_IDENTITY.schoolInstanceId,
          schoolSlug: TEST_IDENTITY.schoolSlug,
          runtimeServiceAccountEmail: TEST_IDENTITY.runtimeServiceAccountEmail,
          databaseArchitecture: TEST_IDENTITY.databaseArchitecture,
          providerEnvironment: TEST_IDENTITY.providerEnvironment
        },
        checks: {
          boundaryClean: true,
          identityVerified: true,
          databaseReachable: true,
          providerRegistryLoaded: true,
          f20AccountingBridgeConfigured: true
        },
        authorizedProviders: buildDefaultProviders(),
        blockingReasons: [],
        checkedAt: '2027-01-02T10:00:00.000Z'
      }
    })
  );

  assert.match(html, /School Billing &amp; Payments Runtime \(CSIBPR/);
  assert.match(html, /Paystack/);
  assert.match(html, /Flutterwave/);
  assert.match(html, /Stripe/);
  assert.ok(!html.includes(TEST_SECRET_PAYSTACK), 'Rendered UI must never leak provider secrets');
});
