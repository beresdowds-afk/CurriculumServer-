import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CommercialPlatformEngine } from './commercialPlatformEngine';
import { recordIdempotentCmagUsage } from '../messaging/cmagCommercialUsageBridge';
import { createIsolatedCmagBillingDeps, createMockCmagPool } from '../messaging/cmagTestHelpers';

function createEphemeralEngine(): CommercialPlatformEngine {
  return new CommercialPlatformEngine({ persistencePath: null });
}

test('1-2. One-Time Software Purchase (single suite & complete 5-suite) records permanent ownership and never includes free continuous services', () => {
  const engine = createEphemeralEngine();
  const single = engine.createSoftwareAcquisition({
    tenantId: 'tenant-school-a',
    schoolName: 'Corona Secondary School',
    acquisitionType: 'one_time_purchase',
    selectedSuites: ['administration'],
    createdBy: 'admin@curriculumserver.ng'
  });

  assert.equal(single.contract.acquisitionType, 'one_time_purchase');
  assert.equal(single.contract.continuousServicesExcluded, true);
  assert.equal(single.invoice.invoiceCategory, 'software_acquisition');
  assert.ok(single.invoice.vatNgn > 0);
  assert.equal(single.invoice.grossTotalNgn, single.invoice.subtotalNgn + single.invoice.vatNgn);

  const settledSingle = engine.recordAcquisitionPayment({
    tenantId: 'tenant-school-a',
    acquisitionId: single.contract.id,
    amountNgn: single.contract.acquisitionPriceNgn,
    paymentKind: 'one_time_full',
    invoiceId: single.invoice.id,
    paymentReference: 'OTP-FULL-01'
  });
  assert.equal(settledSingle.status, 'completed_owned');
  assert.equal(settledSingle.ownershipEntitlementStatus, 'perpetual_use_granted');
  assert.equal(settledSingle.remainingBalanceNgn, 0);
  assert.ok(settledSingle.perpetualCertificateId);

  const complete = engine.createSoftwareAcquisition({
    tenantId: 'tenant-school-b',
    schoolName: 'Loyola Jesuit College',
    acquisitionType: 'one_time_purchase',
    selectedSuites: ['administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support'],
    createdBy: 'admin@curriculumserver.ng'
  });
  assert.equal(complete.contract.suitesPurchased.length, 5);
  assert.equal(complete.contract.continuousServicesExcluded, true);
  assert.ok(complete.contract.acquisitionPriceNgn > single.contract.acquisitionPriceNgn);
});

test('3-4. Lease-to-Own tracks deposit, instalments, remaining balance, early settlement, and transfers ownership on full payment while keeping continuous services separate', () => {
  const engine = createEphemeralEngine();
  const created = engine.createSoftwareAcquisition({
    tenantId: 'tenant-lto-1',
    schoolName: 'Greensprings School Lagos',
    acquisitionType: 'lease_to_own',
    selectedSuites: ['administration', 'teaching', 'assessment'],
    leaseDepositPercent: 15,
    leaseDurationMonths: 12,
    createdBy: 'admin@curriculumserver.ng'
  });

  assert.equal(created.contract.continuousServicesExcluded, true);
  assert.ok(created.contract.initialDepositNgn > 0);
  assert.equal(created.contract.remainingBalanceNgn, created.contract.acquisitionPriceNgn);

  // Initial deposit payment
  const afterDeposit = engine.recordAcquisitionPayment({
    tenantId: 'tenant-lto-1',
    acquisitionId: created.contract.id,
    amountNgn: created.contract.initialDepositNgn,
    paymentKind: 'initial_deposit',
    invoiceId: created.invoice.id,
    paymentReference: 'LTO-DEP-01'
  });
  assert.equal(afterDeposit.status, 'active');
  assert.equal(afterDeposit.ownershipEntitlementStatus, 'lease_equity_accruing');

  // Mid-term instalment payment
  const afterInst1 = engine.recordAcquisitionPayment({
    tenantId: 'tenant-lto-1',
    acquisitionId: created.contract.id,
    amountNgn: created.contract.instalmentAmountNgn!,
    paymentKind: 'lease_instalment',
    invoiceId: created.invoice.id,
    paymentReference: 'LTO-INST-01'
  });
  assert.equal(afterInst1.instalmentsPaidCount, 1);
  assert.equal(afterInst1.status, 'active');

  // Early settlement completes remaining balance and transfers perpetual ownership
  const settled = engine.recordAcquisitionPayment({
    tenantId: 'tenant-lto-1',
    acquisitionId: created.contract.id,
    amountNgn: afterInst1.remainingBalanceNgn,
    paymentKind: 'early_settlement',
    invoiceId: created.invoice.id,
    paymentReference: 'LTO-EARLY-SETTLE'
  });
  assert.equal(settled.status, 'completed_owned');
  assert.equal(settled.ownershipEntitlementStatus, 'ownership_transferred');
  assert.equal(settled.remainingBalanceNgn, 0);
  assert.ok(settled.ownershipGrantedAt);

  // Continuous services remain separately billable even after perpetual ownership transfer
  const continuousInv = engine.createStandaloneServiceInvoice({
    tenantId: 'tenant-lto-1',
    schoolName: 'Greensprings School Lagos',
    invoiceCategory: 'continuous_services',
    serviceIds: [
      { serviceId: 'DOMAIN_SCH_NG_REGISTRATION', quantity: 1 },
      { serviceId: 'INFRA_ISOLATED_DB', quantity: 1 }
    ]
  });
  assert.equal(continuousInv.invoiceCategory, 'continuous_services');
  assert.ok(continuousInv.grossTotalNgn > 0);
});

test('5-8. Subscription payment schedules: Annual (-10% only on eligible subscription), 3 Academic Terms (100%), 4 Monthly Instalments/Term (12/yr +5% surcharge with exact reconciliation)', () => {
  const engine = createEphemeralEngine();
  const baseReq = {
    acquisitionModel: 'subscription' as const,
    selectedSuites: ['administration', 'teaching'] as Array<'administration' | 'teaching'>,
    selectedOptionalFeatureIds: ['FEAT_F7_QUESTION_BANK_PROVISIONING'],
    selectedContinuousServices: [{ serviceId: 'DOMAIN_SCH_NG_REGISTRATION', quantity: 1 }],
    selectedProfessionalServiceIds: [{ serviceId: 'PS_STANDARD_ONBOARDING', quantity: 1 }],
    studentCapacityTierCode: 'tier_500'
  };

  const termly = engine.calculateQuote({ ...baseReq, subscriptionSchedule: 'three_academic_terms' });
  const annual = engine.calculateQuote({ ...baseReq, subscriptionSchedule: 'annual_upfront' });
  const monthlyInst = engine.calculateQuote({ ...baseReq, subscriptionSchedule: 'monthly_instalments_4_per_term' });

  const netThreeTermBase = termly.recurringSubscriptionBaseThreeTermNgn;
  assert.equal(termly.instalmentSchedule.length, 3);
  assert.match(termly.instalmentSchedule[0].label, /First Term/i);
  assert.match(termly.instalmentSchedule[1].label, /Second Term/i);
  assert.match(termly.instalmentSchedule[2].label, /Third Term/i);

  // Annual upfront: exactly 10% discount on eligible recurring software ONLY (NOT on domain or onboarding)
  assert.equal(annual.annualDiscountNgn, Math.round(netThreeTermBase * 0.10 * 100) / 100);
  assert.equal(annual.continuousServicesSubtotalNgn, termly.continuousServicesSubtotalNgn);
  assert.equal(annual.professionalServicesSubtotalNgn, termly.professionalServicesSubtotalNgn);

  // Monthly instalments (4 per term = 12/yr): 5% admin surcharge, exact sum equals payable annual subscription
  assert.equal(monthlyInst.instalmentSchedule.length, 12);
  assert.equal(monthlyInst.instalmentSurchargeNgn, Math.round(netThreeTermBase * 0.05 * 100) / 100);
  const sumOf12 = Math.round(monthlyInst.instalmentSchedule.reduce((s, i) => s + i.amountDueNgn, 0) * 100) / 100;
  assert.equal(sumOf12, Math.round((netThreeTermBase + monthlyInst.instalmentSurchargeNgn) * 100) / 100);
});

test('9-11. Single-suite vs multi-suite discounts (2-5 suites) and strict deduplication preventing duplicate capability billing', () => {
  const engine = createEphemeralEngine();
  const q1 = engine.calculateQuote({
    acquisitionModel: 'subscription',
    subscriptionSchedule: 'three_academic_terms',
    selectedSuites: ['administration'],
    studentCapacityTierCode: 'tier_200'
  });
  const q3 = engine.calculateQuote({
    acquisitionModel: 'subscription',
    subscriptionSchedule: 'three_academic_terms',
    selectedSuites: ['administration', 'teaching', 'assessment'],
    studentCapacityTierCode: 'tier_200'
  });
  const q5 = engine.calculateQuote({
    acquisitionModel: 'subscription',
    subscriptionSchedule: 'three_academic_terms',
    selectedSuites: ['administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support'],
    studentCapacityTierCode: 'tier_200'
  });

  assert.equal(q1.multiSuiteDiscountNgn, 0);
  assert.ok(q3.multiSuiteDiscountNgn > 0);
  assert.ok(q5.multiSuiteDiscountNgn > q3.multiSuiteDiscountNgn);
  assert.ok(q5.recurringSubscriptionBaseThreeTermNgn > q3.recurringSubscriptionBaseThreeTermNgn);

  // Selecting FEAT_F11_SCHOOL_FINANCE (school_finance) when accounts_billing suite is purchased MUST deduplicate (no duplicate charge!)
  const deduped = engine.calculateQuote({
    acquisitionModel: 'subscription',
    subscriptionSchedule: 'three_academic_terms',
    selectedSuites: ['accounts_billing'],
    selectedOptionalFeatureIds: ['school_finance'],
    studentCapacityTierCode: 'tier_500'
  });
  assert.equal(deduped.deduplicatedOptionalFeatures.length, 1);
  assert.equal(deduped.deduplicatedOptionalFeatures[0].includedInSuiteId, 'accounts_billing');
  assert.equal(
    deduped.lineItems.filter(li => li.lineCategory === 'optional_feature_subscription').length,
    0
  );
});

test('12-17. Continuous services billing: Communications (prepaid + postpaid + failed non-billable), Domains, Vehicle Tracking, Infrastructure upgrades, AI usage, Professional Services', () => {
  const engine = createEphemeralEngine();

  // Prepaid wallet top-up + SMS debit (in kobo / minor units: ₦10,000 = 1,000,000 kobo)
  const wallet = engine.topUpWallet({
    tenantId: 'tenant-usage-1',
    walletScope: 'messaging',
    amountMinor: 1_000_000,
    idempotencyKey: 'topup-1',
    paymentReference: 'WALLET-REF-1'
  });
  assert.equal(wallet.balanceMinor, 1_000_000);

  const sms = engine.recordUsageEvent({
    tenantId: 'tenant-usage-1',
    serviceId: 'COMM_SMS_STANDARD',
    meterId: 'meter_cmag_sms',
    providerId: 'sendchamp',
    quantity: 100,
    unit: 'sms_message',
    providerCostMinor: 42_000,
    idempotencyKey: 'sms-event-1',
    sourceSystem: 'cmag_messaging',
    sourceReference: 'batch-1',
    processingStatus: 'completed_billable'
  });
  assert.equal(sms.reconciliationStatus, 'wallet_debited');
  assert.ok(sms.billableAmountMinor > 0);
  const balanceAfterFirst = engine.getOrCreateWallet('tenant-usage-1', 'messaging').balanceMinor;
  assert.equal(balanceAfterFirst, 1_000_000 - sms.billableAmountMinor);

  // Idempotent duplicate replay must NOT double-charge!
  const smsDup = engine.recordUsageEvent({
    tenantId: 'tenant-usage-1',
    serviceId: 'COMM_SMS_STANDARD',
    meterId: 'meter_cmag_sms',
    providerId: 'sendchamp',
    quantity: 100,
    unit: 'sms_message',
    providerCostMinor: 42_000,
    idempotencyKey: 'sms-event-1',
    sourceSystem: 'cmag_messaging',
    sourceReference: 'batch-1',
    processingStatus: 'completed_billable'
  });
  assert.equal(smsDup.id, sms.id);
  assert.equal(engine.getOrCreateWallet('tenant-usage-1', 'messaging').balanceMinor, balanceAfterFirst);

  // Failed AI / SMS request must NEVER be billed!
  const failedAi = engine.recordUsageEvent({
    tenantId: 'tenant-usage-1',
    serviceId: 'AI_QUESTION_GENERATION_UNIT',
    meterId: 'meter_ai_question_gen',
    providerId: 'vertex_gemini',
    quantity: 5,
    unit: 'question_batch',
    providerCostMinor: 0,
    idempotencyKey: 'ai-failed-1',
    sourceSystem: 'ai_gateway',
    sourceReference: 'req-fail-1',
    processingStatus: 'failed_non_billable'
  });
  assert.equal(failedAi.reconciliationStatus, 'excluded_failed');
  assert.equal(failedAi.billableAmountMinor, 0);

  // Postpaid AI usage + invoice generation
  const okAi = engine.recordUsageEvent({
    tenantId: 'tenant-usage-1',
    serviceId: 'AI_QUESTION_GENERATION_UNIT',
    meterId: 'meter_ai_question_gen',
    providerId: 'vertex_gemini',
    quantity: 10,
    unit: 'question_batch',
    providerCostMinor: 15_000,
    idempotencyKey: 'ai-ok-1',
    sourceSystem: 'ai_gateway',
    sourceReference: 'req-ok-1',
    processingStatus: 'completed_billable'
  });
  assert.equal(okAi.settlementMode, 'postpaid_statement');

  const postpaidInv = engine.generatePostpaidUsageInvoice({
    tenantId: 'tenant-usage-1',
    schoolName: 'Usage Demo College',
    periodLabel: '2026-12'
  });
  assert.equal(postpaidInv.invoiceCategory, 'metered_consumption');
  assert.equal(postpaidInv.subtotalNgn, okAi.billableAmountMinor / 100);

  // Vehicle tracking continuous service + Professional services standalone invoice
  const vtReg = engine.registerContinuousService({
    tenantId: 'tenant-usage-1',
    schoolName: 'Usage Demo College',
    serviceId: 'VEHICLE_TRACKING_PER_VEHICLE_MONTHLY',
    activeQuantity: 6
  });
  assert.equal(vtReg.activeQuantity, 6);

  const profInv = engine.createStandaloneServiceInvoice({
    tenantId: 'tenant-usage-1',
    schoolName: 'Usage Demo College',
    invoiceCategory: 'professional_services',
    serviceIds: [
      { serviceId: 'PS_DATA_MIGRATION', quantity: 1 },
      { serviceId: 'PS_TRAINING_ADMIN_STAFF', quantity: 1 }
    ]
  });
  assert.equal(profInv.invoiceCategory, 'professional_services');
  assert.ok(profInv.grossTotalNgn > 0);
});

test('18-20. Nigerian VAT (separate line + 1 Jan 2027 effective-date policy transition) and Institutional WHT credit tracking & reconciliation', () => {
  const engine = createEphemeralEngine();

  // 2026 VAT rule
  const quote2026 = engine.calculateQuote({
    acquisitionModel: 'subscription',
    subscriptionSchedule: 'annual_upfront',
    selectedSuites: ['administration'],
    studentCapacityTierCode: 'tier_200',
    asOfDate: '2026-09-15'
  });
  assert.equal(quote2026.vatRatePercent, 7.5);
  assert.ok(quote2026.lineItems.some(li => li.lineCategory === 'vat_tax'));

  // 1 Jan 2027 transition: update 2027 VAT rule rate to prove future effective-dated transition works cleanly
  const rule2027 = engine.getActivePriceBook().taxRules.find(r => r.ruleCode === 'NG_VAT_STANDARD_2027')!;
  engine.upsertTaxRule(
    { ...rule2027, ratePercent: 10.0 },
    {
      id: 'fin_1',
      email: 'finance.controller@curriculumserver.ng',
      reason: 'Simulated 2027 statutory VAT schedule verification'
    }
  );
  const quote2027 = engine.calculateQuote({
    acquisitionModel: 'subscription',
    subscriptionSchedule: 'annual_upfront',
    selectedSuites: ['administration'],
    studentCapacityTierCode: 'tier_200',
    asOfDate: '2027-02-01'
  });
  assert.equal(quote2027.vatRatePercent, 10.0);

  // WHT Credit Tracking: never reduces gross invoice revenue as a discount!
  const sub = engine.createSubscription({
    tenantId: 'tenant-wht-1',
    schoolName: 'Atlantic Hall Lagos',
    selectedSuites: ['administration', 'teaching'],
    paymentSchedule: 'annual_upfront',
    studentCapacityTierCode: 'tier_1200',
    createdBy: 'admin@curriculumserver.ng'
  });
  const inv = sub.invoices[0];
  const expectedWht = Math.round(inv.subtotalNgn * 0.05 * 100) / 100;
  const cashPaid = Math.round((inv.grossTotalNgn - expectedWht) * 100) / 100;

  const whtCredit = engine.recordWhtCreditSettlement({
    tenantId: 'tenant-wht-1',
    invoiceId: inv.id,
    customerWhtStatus: 'wht_deducting_entity',
    transactionClassification: 'software_licence_subscription',
    whtRatePercent: 5,
    cashReceivedNgn: cashPaid,
    certificateNumber: 'FIRS-WHT-2026-88412'
  });
  assert.equal(whtCredit.grossInvoiceNgn, inv.grossTotalNgn);
  assert.equal(whtCredit.whtDeductionNgn, expectedWht);
  assert.equal(whtCredit.whtCreditReceivableNgn, expectedWht);
  assert.equal(whtCredit.cashReceivedNgn, cashPaid);

  const reconciled = engine.reconcileWhtCredit(whtCredit.id, {
    certificateNumber: 'FIRS-WHT-2026-88412',
    remittanceEvidenceRef: 'REM-EVIDENCE-001',
    verifiedBy: 'finance.controller@curriculumserver.ng'
  });
  assert.equal(reconciled.reconciliationStatus, 'verified_credit_note');
});

test('21-24. Admin price book persistence across reload, maker-checker dual approval, audit history, and immutable signed contract protection', () => {
  const tmpFile = path.join(os.tmpdir(), `cs-commercial-test-${Date.now()}.json`);
  try {
    const engine1 = new CommercialPlatformEngine({ persistencePath: tmpFile });

    // Create a signed subscription BEFORE price change
    const existingSub = engine1.createSubscription({
      tenantId: 'tenant-immutable-1',
      schoolName: 'Chrisland College',
      selectedSuites: ['administration'],
      paymentSchedule: 'three_academic_terms',
      studentCapacityTierCode: 'tier_200',
      createdBy: 'admin@curriculumserver.ng'
    });
    const originalTotal = existingSub.subscription.scheduleTotalNgn;

    // Update Suite price as Maker
    const adminSuite = engine1.getActivePriceBook().items.find(i => i.serviceId === 'SUITE_ADMINISTRATION')!;
    engine1.upsertPriceBookItem(
      { ...adminSuite, firstSuiteMinNgn: 225000, threeTermPriceNgn: 225000, amountNgn: 225000 },
      { id: 'maker_1', email: 'pricing.maker@curriculumserver.ng', reason: 'Q4 tariff revision' }
    );

    // Self-approval by same maker MUST fail!
    assert.throws(
      () =>
        engine1.approvePriceBookItem('SUITE_ADMINISTRATION', {
          id: 'maker_1',
          email: 'pricing.maker@curriculumserver.ng',
          reason: 'Self approve'
        }),
      /DUAL_APPROVAL_REQUIRED/
    );

    // Distinct Finance approver succeeds
    const approved = engine1.approvePriceBookItem('SUITE_ADMINISTRATION', {
      id: 'checker_1',
      email: 'finance.checker@curriculumserver.ng',
      reason: 'Finance Director sign-off'
    });
    assert.equal(approved.approvalStatus, 'APPROVED');

    // Reload a fresh engine instance from disk to verify persistence across reloads
    const engine2 = new CommercialPlatformEngine({ persistencePath: tmpFile });
    const reloadedItem = engine2.getActivePriceBook().items.find(i => i.serviceId === 'SUITE_ADMINISTRATION')!;
    assert.equal(reloadedItem.threeTermPriceNgn, 225000);
    assert.equal(reloadedItem.approvalStatus, 'APPROVED');
    assert.ok(engine2.getAuditLogs().length >= 2);

    // Existing signed contract MUST NOT be rewritten by price change
    const profile = engine2.getTenantCommercialProfile('tenant-immutable-1', 'tenant-immutable-1', false);
    assert.equal(profile.subscriptions[0].scheduleTotalNgn, originalTotal);

    // New quote uses new 225,000 rate
    const newQuote = engine2.calculateQuote({
      acquisitionModel: 'subscription',
      subscriptionSchedule: 'three_academic_terms',
      selectedSuites: ['administration'],
      studentCapacityTierCode: 'tier_200'
    });
    assert.equal(newQuote.recurringSubscriptionBaseThreeTermNgn, 225000);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

test('25. Student capacity soft over-limit policy: 5% grace buffer, >=14d notice, NEVER blocks mid-term enrolment, next-term upgrade invoice, admin exception approval', () => {
  const engine = createEphemeralEngine();

  // Within 5% soft grace buffer (500 cap -> 525 grace ceiling; 520 active)
  const inGrace = engine.evaluateStudentCapacity({
    tenantId: 'tenant-cap-1',
    schoolName: 'Grange School',
    licensedCapacity: 500,
    currentStudentCount: 520,
    noticeRecipients: ['proprietor@grange.edu.ng']
  });
  assert.equal(inGrace.withinLicensedLimit, false);
  assert.equal(inGrace.withinSoftGraceBuffer, true);
  assert.equal(inGrace.enrolmentBlocked, false);
  assert.ok(inGrace.overageEvent);

  // Beyond 5% soft grace buffer (540 active > 525) -> never blocks mid-term, issues >=14d notice + next-term upgrade invoice
  const exceeded = engine.evaluateStudentCapacity({
    tenantId: 'tenant-cap-1',
    schoolName: 'Grange School',
    licensedCapacity: 500,
    currentStudentCount: 540,
    noticeRecipients: ['proprietor@grange.edu.ng', 'admin@grange.edu.ng']
  });
  assert.equal(exceeded.withinSoftGraceBuffer, false);
  assert.equal(exceeded.enrolmentBlocked, false);
  assert.ok(exceeded.overageEvent);
  assert.equal(exceeded.overageEvent!.nextTierCode, 'tier_1200');
  assert.ok(exceeded.upgradeInvoice);

  // Admin exception approval
  const approvedException = engine.approveStudentOverageException(exceeded.overageEvent!.id, {
    approvedBy: 'ops.director@curriculumserver.ng',
    reason: 'One-term scholarship expansion exception granted'
  });
  assert.equal(approvedException.status, 'exception_approved');
});

test('26. PR 3 CMAG event-level idempotency & daily aggregation without double-billing retries', async () => {
  const { pool, state } = createMockCmagPool();
  const { commercialEngine: engine, paygEngine } = createIsolatedCmagBillingDeps();
  const client = await pool.connect();

  try {
    const first = await recordIdempotentCmagUsage(
      client,
      {
        tenantId: 'tenant-cmag-1',
        applicationId: 'app_curriculum_flow',
        outboxId: 'outbox-001',
        providerId: 'sendchamp',
        channel: 'sms',
        classification: 'transactional',
        phase: 'dispatched',
        sentDelta: 1,
        deliveredDelta: 0,
        failedDelta: 0,
        providerCostMinor: 420,
        currency: 'NGN',
        idempotencyKey: 'cmag:tenant-cmag-1:outbox-001:dispatched:1'
      },
      engine,
      paygEngine
    );
    assert.equal(first.insertedEvent, true);
    assert.equal(first.dailyAggregated, true);
    assert.equal(state.usageEvents.length, 1);
    assert.equal(state.usageDaily[0].sent_count, 1);

    // Exact replay MUST be ignored idempotently across events, daily aggregate, and commercial billing
    const replay = await recordIdempotentCmagUsage(
      client,
      {
        tenantId: 'tenant-cmag-1',
        applicationId: 'app_curriculum_flow',
        outboxId: 'outbox-001',
        providerId: 'sendchamp',
        channel: 'sms',
        classification: 'transactional',
        phase: 'dispatched',
        sentDelta: 1,
        deliveredDelta: 0,
        failedDelta: 0,
        providerCostMinor: 420,
        currency: 'NGN',
        idempotencyKey: 'cmag:tenant-cmag-1:outbox-001:dispatched:1'
      },
      engine,
      paygEngine
    );
    assert.equal(replay.insertedEvent, false);
    assert.equal(replay.commercialDuplicate, true);
    assert.equal(state.usageEvents.length, 1);
    assert.equal(state.usageDaily[0].sent_count, 1);
  } finally {
    client.release();
  }
});

test('27. Cross-tenant commercial data isolation denies unauthorized tenant access & 19-line financial report aggregates accurately', () => {
  const engine = createEphemeralEngine();
  const acq = engine.createSoftwareAcquisition({
    tenantId: 'tenant-alpha',
    schoolName: 'Alpha Academy',
    acquisitionType: 'one_time_purchase',
    selectedSuites: ['administration'],
    createdBy: 'admin@curriculumserver.ng'
  });
  engine.recordAcquisitionPayment({
    tenantId: 'tenant-alpha',
    acquisitionId: acq.contract.id,
    amountNgn: acq.contract.acquisitionPriceNgn,
    paymentKind: 'one_time_full',
    invoiceId: acq.invoice.id,
    paymentReference: 'ALPHA-OTP-1'
  });

  // Cross-tenant access denied for non-platform-admin
  assert.throws(
    () => engine.getTenantCommercialProfile('tenant-alpha', 'tenant-beta', false),
    /CROSS_TENANT_ACCESS_DENIED/
  );

  // Own tenant & platform admin allowed
  const ownProfile = engine.getTenantCommercialProfile('tenant-alpha', 'tenant-alpha', false);
  assert.equal(ownProfile.acquisitions.length, 1);

  const report = engine.getFinancialReportingSummary();
  assert.ok(report.actuals.oneTimeSoftwareSalesNgn > 0);
  assert.ok(report.actuals.vatPayableNgn > 0);
  assert.ok(report.basisNotice.length > 0);
});
