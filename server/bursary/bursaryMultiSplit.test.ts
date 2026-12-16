import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { FeatureLifecycleService } from '../features/featureLifecycleService';
import {
  BursaryEngineError,
  BursaryPspMultiSplitService,
  computeDeterministicSplitDistribution,
  validateAllocationBeneficiaries
} from './bursaryService';
import {
  FlutterwaveBursaryAdapter,
  OPayBursaryAdapter,
  PaystackBursaryAdapter,
  PspGatewayError
} from './pspPaymentAdapters';
import {
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from '../features/reusableFeaturesTestHelpers';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_ID = 'aaaa1111-1111-4111-8111-111111111111';
const SCHOOL_ID = '33333333-3333-4333-8333-333333333333';
const STUDENT_ID = '44444444-4444-4444-8444-444444444444';

test('allocation rule validation and deterministic multi-beneficiary split math preserve minor-unit invariants', () => {
  assert.throws(
    () => validateAllocationBeneficiaries('percentage_bps', [
      { beneficiaryCode: 'SCH', beneficiaryName: 'School', shareBps: 7000 },
      { beneficiaryCode: 'PTA', beneficiaryName: 'PTA', shareBps: 2000 }
    ]),
    (err: unknown) => err instanceof BursaryEngineError && err.code === 'VALIDATION_ERROR'
  );

  const lines = computeDeterministicSplitDistribution(10001, 'percentage_bps', [
    { beneficiaryCode: 'SCH', beneficiaryName: 'School', shareBps: 8500, subaccountCode: 'ACCT_SCH' },
    { beneficiaryCode: 'PTA', beneficiaryName: 'PTA', shareBps: 1500, subaccountCode: 'ACCT_PTA' }
  ]);
  assert.equal(lines.reduce((s, l) => s + l.allocatedMinor, 0), 10001);
  assert.equal(lines[0].allocatedMinor, 8500);
  assert.equal(lines[1].allocatedMinor, 1501);

  const flatLines = computeDeterministicSplitDistribution(50000, 'flat_minor_with_residual', [
    { beneficiaryCode: 'ICT', beneficiaryName: 'ICT Levy', flatMinor: 12000 },
    { beneficiaryCode: 'SCH', beneficiaryName: 'Main School', isResidual: true }
  ]);
  assert.equal(flatLines[0].allocatedMinor, 12000);
  assert.equal(flatLines[1].allocatedMinor, 38000);
});

test('OPay honestly rejects external single-request multi-split when requireExternalSplit=true while Paystack/Flutterwave build external splits', async () => {
  const opay = new OPayBursaryAdapter(() => 'opay_sec_123', () => 'opay_merch_123');
  assert.equal(opay.supportsExternalMultiSplit, false);

  await assert.rejects(
    () => opay.initializeCheckout({
      provider: 'opay',
      reference: 'REF-OPAY-1',
      amountMinor: 100000,
      currency: 'NGN',
      customerEmail: 'parent@school.test',
      splitLines: [
        { beneficiaryCode: 'SCH', shareBps: 8500, allocatedMinor: 85000 },
        { beneficiaryCode: 'PTA', shareBps: 1500, allocatedMinor: 15000 }
      ],
      requireExternalSplit: true
    }),
    (err: unknown) => err instanceof PspGatewayError && err.code === 'UNSUPPORTED_EXTERNAL_PSP_SPLIT' && err.httpStatus === 422
  );

  let capturedPaystackBody: { split?: { subaccounts?: unknown[] }; [key: string]: unknown } | null = null;
  const paystack = new PaystackBursaryAdapter(
    () => 'sk_test_paystack_secret',
    (async (_url: unknown, init?: RequestInit) => {
      capturedPaystackBody = JSON.parse(String(init?.body));
      return {
        ok: true,
        json: async () => ({ status: true, data: { authorization_url: 'https://checkout.paystack.com/xyz', access_code: 'ac_xyz' } })
      } as unknown as Response;
    }) as typeof fetch
  );
  assert.equal(paystack.supportsExternalMultiSplit, true);
  const psRes = await paystack.initializeCheckout({
    provider: 'paystack',
    reference: 'REF-PS-1',
    amountMinor: 100000,
    currency: 'NGN',
    customerEmail: 'parent@school.test',
    splitLines: [
      { beneficiaryCode: 'SCH', subaccountCode: 'ACCT_1', shareBps: 8500, allocatedMinor: 85000 },
      { beneficiaryCode: 'PTA', subaccountCode: 'ACCT_2', shareBps: 1500, allocatedMinor: 15000 }
    ],
    requireExternalSplit: true
  });
  assert.equal(psRes.splitExecutionMode, 'external_psp_multi_split');
  assert.equal((capturedPaystackBody as { split?: { subaccounts?: unknown[] } } | null)?.split?.subaccounts?.length, 2);

  let capturedFlwBody: { subaccounts?: unknown[]; [key: string]: unknown } | null = null;
  const flw = new FlutterwaveBursaryAdapter(
    () => 'FLWSECK_TEST_123',
    () => 'flw_wh_hash_123',
    (async (_url: unknown, init?: RequestInit) => {
      capturedFlwBody = JSON.parse(String(init?.body));
      return {
        ok: true,
        json: async () => ({ status: 'success', data: { link: 'https://checkout.flutterwave.com/pay/abc' } })
      } as unknown as Response;
    }) as typeof fetch
  );
  const flwRes = await flw.initializeCheckout({
    provider: 'flutterwave',
    reference: 'REF-FLW-1',
    amountMinor: 100000,
    currency: 'NGN',
    customerEmail: 'parent@school.test',
    splitLines: [
      { beneficiaryCode: 'SCH', subaccountCode: 'RS_1', shareBps: 8500, allocatedMinor: 85000 },
      { beneficiaryCode: 'PTA', subaccountCode: 'RS_2', shareBps: 1500, allocatedMinor: 15000 }
    ],
    requireExternalSplit: true
  });
  assert.equal(flwRes.splitExecutionMode, 'external_psp_multi_split');
  assert.equal((capturedFlwBody as { subaccounts?: unknown[] } | null)?.subaccounts?.length, 2);
});

test('full Bursary PSP Multi-Split flow: maker-checker, idempotent checkout, HMAC webhook, dead-letter retry, balanced double-entry ledger, reconciliation & refund', async () => {
  const { pool, state } = createMockReusableFeaturesPool();
  await new FeatureLifecycleService(pool).provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_ID,
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    selectedFeatures: ['bursary_psp_multi_split']
  });

  const paystackSecret = 'sk_test_bursary_webhook_hmac_secret';
  const paystackAdapter = new PaystackBursaryAdapter(
    () => paystackSecret,
    (async () => ({
      ok: true,
      json: async () => ({ status: true, data: { authorization_url: 'https://checkout.paystack.com/ok', access_code: 'ac_ok' } })
    })) as unknown as typeof fetch
  );

  const service = new BursaryPspMultiSplitService(pool, {
    paystack: paystackAdapter,
    flutterwave: new FlutterwaveBursaryAdapter(() => '', () => ''),
    opay: new OPayBursaryAdapter(() => '', () => '')
  });

  const bursar = buildTestTenantPrincipal(TENANT_ID, '55555555-5555-4555-8555-555555555551', 'bursar');
  const proprietor = buildTestTenantPrincipal(TENANT_ID, '55555555-5555-4555-8555-555555555552', 'proprietor');

  // 1. Issue student invoice -> posts balanced invoice_issued double-entry journal
  const invoice = await service.issueStudentInvoice(bursar, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    studentId: STUDENT_ID,
    academicSession: '2026/2027',
    term: 'First Term',
    currency: 'NGN',
    dueDate: '2026-12-31',
    items: [{ itemCode: 'TUIT-01', description: 'Tuition Fee', quantity: 1, unitAmountMinor: 1000000 }]
  });
  assert.equal(invoice.grossAmountMinor, 1000000);
  assert.equal(state.ledgerJournals.length, 1);
  assert.equal(state.ledgerJournals[0].total_debit_minor, state.ledgerJournals[0].total_credit_minor);

  // 2. Create allocation rule -> maker-checker prevents creator self-approval
  const rule = await service.createAllocationRule(bursar, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    ruleName: 'Tuition 85/15 Split',
    provider: 'paystack',
    splitMode: 'percentage_bps',
    beneficiaries: [
      { beneficiaryCode: 'SCH', beneficiaryName: 'School Operations', subaccountCode: 'ACCT_SCH', shareBps: 8500 },
      { beneficiaryCode: 'PTA', beneficiaryName: 'PTA Fund', subaccountCode: 'ACCT_PTA', shareBps: 1500 }
    ]
  });
  assert.equal(rule.status, 'pending_proprietor_approval');

  await assert.rejects(
    () => service.approveAllocationRule(bursar, {
      applicationInstanceId: INSTANCE_ID,
      schoolId: SCHOOL_ID,
      ruleId: rule.id,
      decision: 'approved'
    }),
    (err: unknown) => err instanceof BursaryEngineError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  // Proprietor approves rule
  const approvedRule = await service.approveAllocationRule(proprietor, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    ruleId: rule.id,
    decision: 'approved'
  });
  assert.equal(approvedRule.status, 'approved');

  // 3. Initialize payment + idempotent replay
  const pay1 = await service.initializePayment(bursar, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    invoiceId: invoice.invoiceId,
    allocationRuleId: rule.id,
    amountMinor: 1000000,
    customerEmail: 'parent@school.test',
    idempotencyKey: 'pay-key-1'
  });
  assert.equal(pay1.idempotentReplay, false);

  const payReplay = await service.initializePayment(bursar, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    invoiceId: invoice.invoiceId,
    allocationRuleId: rule.id,
    amountMinor: 1000000,
    customerEmail: 'parent@school.test',
    idempotencyKey: 'pay-key-1'
  });
  assert.equal(payReplay.idempotentReplay, true);
  assert.equal(payReplay.reference, pay1.reference);

  // 4. Webhook rejects invalid HMAC signature (401)
  const webhookPayload = { event: 'charge.success', data: { id: 901, reference: pay1.reference } };
  const rawBody = JSON.stringify(webhookPayload);
  await assert.rejects(
    () => service.ingestVerifiedWebhook(bursar, {
      schoolId: SCHOOL_ID,
      provider: 'paystack',
      externalEventId: '901',
      eventType: 'charge.success',
      reference: pay1.reference,
      rawBody,
      headers: { 'x-paystack-signature': 'deadbeef' },
      payload: webhookPayload
    }),
    (err: unknown) => err instanceof PspGatewayError && err.code === 'INVALID_SIGNATURE' && err.httpStatus === 401
  );

  // 5. Unknown reference webhook dead-letters cleanly
  const unknownPayload = { event: 'charge.success', data: { id: 902, reference: 'BRS-UNKNOWN' } };
  const unknownRaw = JSON.stringify(unknownPayload);
  const unknownSig = createHmac('sha512', paystackSecret).update(unknownRaw).digest('hex');
  const dlResult = await service.ingestVerifiedWebhook(bursar, {
    schoolId: SCHOOL_ID,
    provider: 'paystack',
    externalEventId: '902',
    eventType: 'charge.success',
    reference: 'BRS-UNKNOWN',
    rawBody: unknownRaw,
    headers: { 'x-paystack-signature': unknownSig },
    payload: unknownPayload
  });
  assert.equal(dlResult.status, 'dead_lettered');
  assert.equal(state.webhookDeadLetters.length, 1);

  // 6. Valid HMAC webhook settles payment, posts balanced split journal, and issues receipt; duplicate ignored
  const validSig = createHmac('sha512', paystackSecret).update(rawBody).digest('hex');
  const settled = await service.ingestVerifiedWebhook(bursar, {
    schoolId: SCHOOL_ID,
    provider: 'paystack',
    externalEventId: '901',
    eventType: 'charge.success',
    reference: pay1.reference,
    rawBody,
    headers: { 'x-paystack-signature': validSig },
    payload: webhookPayload
  });
  assert.equal(settled.status, 'processed');
  assert.equal((settled as { invoiceStatus?: string }).invoiceStatus, 'paid');
  assert.equal(state.receipts.length, 1);

  const duplicate = await service.ingestVerifiedWebhook(bursar, {
    schoolId: SCHOOL_ID,
    provider: 'paystack',
    externalEventId: '901',
    eventType: 'charge.success',
    reference: pay1.reference,
    rawBody,
    headers: { 'x-paystack-signature': validSig },
    payload: webhookPayload
  });
  assert.equal(duplicate.status, 'ignored_duplicate');

  // 7. Reconciliation detects discrepancy
  const recMismatch = await service.runReconciliation(bursar, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    provider: 'paystack',
    periodStart: '2026-01-01',
    periodEnd: '2026-12-31',
    settledMinor: 950000
  });
  assert.equal(recMismatch.status, 'discrepancy_flagged');
  assert.equal(recMismatch.discrepancyMinor, -50000);

  // 8. Refund reverses invoice and posts balanced reversal journal
  const refund = await service.issueRefund(proprietor, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    transactionId: pay1.transactionId,
    amountMinor: 1000000,
    reason: 'Duplicate parent transfer verified'
  });
  assert.equal(refund.status, 'settled');
  assert.equal(state.ledgerJournals.length, 3);
  for (const j of state.ledgerJournals) {
    assert.equal(j.total_debit_minor, j.total_credit_minor);
  }
});
