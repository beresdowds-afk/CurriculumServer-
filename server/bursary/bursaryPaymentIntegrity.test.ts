import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import express from 'express';
import { test } from 'node:test';
import { FeatureLifecycleService } from '../features/featureLifecycleService';
import {
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from '../features/reusableFeaturesTestHelpers';
import { BursaryEngineError, BursaryPspMultiSplitService } from './bursaryService';
import {
  FlutterwaveBursaryAdapter,
  OPayBursaryAdapter,
  PaystackBursaryAdapter
} from './pspPaymentAdapters';
import { createBursaryRouter } from './routes';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = 'aaaa1111-1111-4111-8111-111111111111';
const SCHOOL_A = '33333333-3333-4333-8333-333333333333';
const STUDENT_A = '44444444-4444-4444-8444-444444444444';

test('WP-E CS-PROD-07: blocks tenant spoofing on routes & webhooks, enforces signature-first verification, prevents double-crediting across different event IDs, enforces amount/currency match & cumulative refund cap', async () => {
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'test-only-bursary-integrity-secret-at-least-32-chars';

  try {
    const { pool, state } = createMockReusableFeaturesPool();
    await new FeatureLifecycleService(pool).provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
      tenantId: TENANT_A,
      applicationInstanceId: INSTANCE_A,
      schoolId: SCHOOL_A,
      selectedFeatures: ['bursary_psp_multi_split']
    });

    const paystackSecret = 'sk_test_bursary_p1_webhook_secret';
    const adapters = {
      paystack: new PaystackBursaryAdapter(
        () => paystackSecret,
        (async () => ({
          ok: true,
          json: async () => ({ status: true, data: { authorization_url: 'https://checkout.paystack.com/p1', access_code: 'ac_p1' } })
        })) as unknown as typeof fetch
      ),
      flutterwave: new FlutterwaveBursaryAdapter(() => '', () => ''),
      opay: new OPayBursaryAdapter(() => '', () => '')
    };

    const service = new BursaryPspMultiSplitService(pool, adapters);
    const bursarA = buildTestTenantPrincipal(TENANT_A, '55555555-5555-4555-8555-555555555551', 'bursar');
    const proprietorA = buildTestTenantPrincipal(TENANT_A, '55555555-5555-4555-8555-555555555552', 'proprietor');

    const invoice = await service.issueStudentInvoice(bursarA, {
      applicationInstanceId: INSTANCE_A,
      schoolId: SCHOOL_A,
      studentId: STUDENT_A,
      academicSession: '2026/2027',
      term: 'First Term',
      currency: 'NGN',
      dueDate: '2026-12-31',
      items: [{ itemCode: 'TUI', description: 'Tuition', quantity: 1, unitAmountMinor: 100000 }]
    });
    const rule = await service.createAllocationRule(bursarA, {
      applicationInstanceId: INSTANCE_A,
      schoolId: SCHOOL_A,
      ruleName: 'Main Split',
      provider: 'paystack',
      splitMode: 'percentage_bps',
      beneficiaries: [{ beneficiaryCode: 'SCH', beneficiaryName: 'School', shareBps: 10000, subaccountCode: 'ACCT_1' }]
    });
    await service.approveAllocationRule(proprietorA, {
      applicationInstanceId: INSTANCE_A,
      schoolId: SCHOOL_A,
      ruleId: rule.id,
      decision: 'approved'
    });
    const pay = await service.initializePayment(bursarA, {
      applicationInstanceId: INSTANCE_A,
      schoolId: SCHOOL_A,
      invoiceId: invoice.invoiceId,
      allocationRuleId: rule.id,
      amountMinor: 100000,
      customerEmail: 'parent@school.test',
      idempotencyKey: 'p1-pay-001'
    });

    // Mount Express router with rawBody capture and authenticated middleware injecting bursarA
    const app = express();
    app.use(express.json({
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      }
    }));
    const router = createBursaryRouter({
      getPool: () => pool,
      adapters,
      authorizationMiddleware: {
        requirePermission: () => (req, _res, next) => {
          req.trustedTenantContext = bursarA;
          next();
        }
      }
    });
    app.use('/api/v1', router);

    const server = await new Promise<import('node:http').Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as import('node:net').AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const sign = (body: string) => createHmac('sha512', paystackSecret).update(body).digest('hex');

    try {
      // 1. Authenticated route rejects client-supplied X-Tenant-ID spoofing (403)
      const spoofRouteRes = await fetch(`${baseUrl}/bursary/overview`, {
        headers: { 'x-tenant-id': TENANT_B, 'x-application-instance-id': INSTANCE_A }
      });
      assert.equal(spoofRouteRes.status, 403);
      assert.equal(((await spoofRouteRes.json()) as { code: string }).code, 'TENANT_SPOOFING_REJECTED');

      // 2. Public webhook rejects untrusted X-Tenant-ID header (403)
      const legitBody = JSON.stringify({
        id: 'evt-001',
        event: 'charge.success',
        data: { id: 'evt-001', reference: pay.reference, amount: 100000, currency: 'NGN' }
      });
      const headerSpoofWebhook = await fetch(`${baseUrl}/bursary/webhooks/paystack`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-id': TENANT_B,
          'x-paystack-signature': sign(legitBody)
        },
        body: legitBody
      });
      assert.equal(headerSpoofWebhook.status, 403);
      assert.equal(((await headerSpoofWebhook.json()) as { code: string }).code, 'UNTRUSTED_TENANT_HEADER_REJECTED');

      // 3. Invalid webhook signature is rejected FIRST with 401 before DB attribution
      const badSigRes = await fetch(`${baseUrl}/bursary/webhooks/paystack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': '0'.repeat(128) },
        body: legitBody
      });
      assert.equal(badSigRes.status, 401);

      // 4. Cross-tenant payment replay / metadata spoofing is rejected with 403 CROSS_TENANT_PAYMENT_MISMATCH
      const crossTenantMetaBody = JSON.stringify({
        id: 'evt-meta-spoof',
        event: 'charge.success',
        data: {
          id: 'evt-meta-spoof',
          reference: pay.reference,
          amount: 100000,
          currency: 'NGN',
          metadata: { tenantId: TENANT_B, schoolId: SCHOOL_A }
        }
      });
      const crossTenantRes = await fetch(`${baseUrl}/bursary/webhooks/paystack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sign(crossTenantMetaBody) },
        body: crossTenantMetaBody
      });
      assert.equal(crossTenantRes.status, 403);
      assert.equal(((await crossTenantRes.json()) as { code: string }).code, 'CROSS_TENANT_PAYMENT_MISMATCH');

      // 5. Underpayment amount tampering is rejected with 409 PAYMENT_AMOUNT_MISMATCH
      const underpayBody = JSON.stringify({
        id: 'evt-underpay',
        event: 'charge.success',
        data: { id: 'evt-underpay', reference: pay.reference, amount: 100, currency: 'NGN' }
      });
      const underpayRes = await fetch(`${baseUrl}/bursary/webhooks/paystack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sign(underpayBody) },
        body: underpayBody
      });
      assert.equal(underpayRes.status, 409);
      assert.equal(((await underpayRes.json()) as { code: string }).code, 'PAYMENT_AMOUNT_MISMATCH');

      // 6. Legitimate signed webhook WITHOUT any X-Tenant-ID header settles via DB-derived tenantId!
      const okWebhookRes = await fetch(`${baseUrl}/bursary/webhooks/paystack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sign(legitBody) },
        body: legitBody
      });
      assert.equal(okWebhookRes.status, 200);
      const okJson = (await okWebhookRes.json()) as { status: string; invoiceStatus: string };
      assert.equal(okJson.status, 'processed');
      assert.equal(okJson.invoiceStatus, 'paid');
      assert.equal(state.studentInvoices[0].paid_amount_minor, 100000);

      // 7. CRITICAL: Replay with a DIFFERENT externalEventId ('evt-002') MUST NOT double-credit the invoice!
      const secondEventBody = JSON.stringify({
        id: 'evt-002-retry-new-id',
        event: 'charge.success',
        data: { id: 'evt-002-retry-new-id', reference: pay.reference, amount: 100000, currency: 'NGN' }
      });
      const replayNewIdRes = await fetch(`${baseUrl}/bursary/webhooks/paystack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sign(secondEventBody) },
        body: secondEventBody
      });
      assert.equal(replayNewIdRes.status, 200);
      assert.equal(((await replayNewIdRes.json()) as { status: string }).status, 'already_settled');
      assert.equal(state.studentInvoices[0].paid_amount_minor, 100000, 'Invoice must NEVER be double-credited!');

      // 8. CRITICAL: Cumulative over-refund across partial refunds is BLOCKED (60k + 50k > 100k)!
      const partial1 = await service.issueRefund(proprietorA, {
        applicationInstanceId: INSTANCE_A,
        schoolId: SCHOOL_A,
        transactionId: pay.transactionId,
        amountMinor: 60000,
        reason: 'Partial fee adjustment 1'
      });
      assert.equal(partial1.status, 'settled');

      await assert.rejects(
        () => service.issueRefund(proprietorA, {
          applicationInstanceId: INSTANCE_A,
          schoolId: SCHOOL_A,
          transactionId: pay.transactionId,
          amountMinor: 50000,
          reason: 'Over-refund attempt exceeding cumulative cap'
        }),
        (err: unknown) => err instanceof BursaryEngineError && err.code === 'REFUND_EXCEEDS_ELIGIBLE_AMOUNT' && err.httpStatus === 409
      );

      // Remaining 40k succeeds and transitions transaction to 'refunded'
      const partial2 = await service.issueRefund(proprietorA, {
        applicationInstanceId: INSTANCE_A,
        schoolId: SCHOOL_A,
        transactionId: pay.transactionId,
        amountMinor: 40000,
        reason: 'Final remaining partial refund'
      });
      assert.equal(partial2.status, 'settled');
      assert.equal(state.pspTransactions[0].status, 'refunded');

      // Further refund on fully refunded transaction is blocked (409)
      await assert.rejects(
        () => service.issueRefund(proprietorA, {
          applicationInstanceId: INSTANCE_A,
          schoolId: SCHOOL_A,
          transactionId: pay.transactionId,
          amountMinor: 1000,
          reason: 'Attempt refund after fully refunded'
        }),
        (err: unknown) => err instanceof BursaryEngineError && err.code === 'CONFLICT' && err.httpStatus === 409
      );
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }
});
