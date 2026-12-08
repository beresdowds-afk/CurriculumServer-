import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
  BillingRemediationEngine,
  BillingRemediationError,
  type PaymentProviderGateway
} from './billingRemediationEngine';
import {
  evaluateLivePaymentReadiness,
  normalizeProviderWebhook,
  ProviderIntegrationError,
  type BillingPaymentProvider,
  type VerifiedProviderPayment
} from '../billingPaymentsProviders';

const MOCK_WEBHOOK_SECRET = 'mock_paystack_test_secret_only';

function signPaystack(rawBody: Buffer): string {
  return createHmac('sha512', MOCK_WEBHOOK_SECRET).update(rawBody).digest('hex');
}

function createMockGateway(overrides?: Partial<{
  initShouldTimeout: boolean;
  verifyStatus: 'settled' | 'failed' | 'pending';
  verifyAmountOverride: number;
  verifyCurrencyOverride: string;
  verifyReferenceOverride: string;
  refundShouldFail: boolean;
  providerAuthFail: boolean;
}>): PaymentProviderGateway {
  let seq = 1;
  return {
    async initializePayment(provider, input) {
      if (overrides?.providerAuthFail) {
        throw new ProviderIntegrationError('Provider authentication failed.', 'PROVIDER_REJECTED');
      }
      if (overrides?.initShouldTimeout) {
        throw new ProviderIntegrationError(`${provider} request timed out.`, 'PROVIDER_UNAVAILABLE');
      }
      return {
        authorizationUrl: `https://checkout.mock.test/${provider}/${input.reference}`,
        providerTransactionId: `prov_tx_${seq++}`
      };
    },
    async verifyPayment(_provider, reference, amountExpectedMinor, providerTransactionId): Promise<VerifiedProviderPayment> {
      if (overrides?.providerAuthFail) {
        throw new ProviderIntegrationError('Provider authentication failed.', 'PROVIDER_REJECTED');
      }
      return {
        reference: overrides?.verifyReferenceOverride ?? reference,
        providerTransactionId: providerTransactionId || `prov_tx_${seq++}`,
        amountMinor: overrides?.verifyAmountOverride ?? amountExpectedMinor,
        currency: overrides?.verifyCurrencyOverride ?? 'NGN',
        status: overrides?.verifyStatus ?? 'settled',
        providerStatus: overrides?.verifyStatus === 'failed' ? 'failed' : overrides?.verifyStatus === 'pending' ? 'pending' : 'success',
        settlementId: `stl_${reference}_${seq++}`
      };
    },
    verifyWebhookSignature(provider, rawBody, headers) {
      if (provider === 'paystack') {
        const expected = signPaystack(rawBody);
        return headers['x-paystack-signature'] === expected;
      }
      return headers['verif-hash'] === 'mock_flw_hash';
    },
    normalizeWebhook: (provider: BillingPaymentProvider, payload: unknown) =>
      normalizeProviderWebhook(provider, payload),
    async refundPayment(_provider, _providerTransactionId, _amountMinor, _currency, _reason) {
      if (overrides?.refundShouldFail) {
        throw new ProviderIntegrationError('Provider refund rejected.', 'PROVIDER_REJECTED');
      }
      return {
        providerRefundId: `rf_mock_${seq++}`,
        providerRefundStatus: 'processed'
      };
    },
    async verifyRefundStatus(_provider, providerRefundId) {
      return {
        providerRefundId,
        providerRefundStatus: overrides?.refundShouldFail ? 'failed' : 'processed'
      };
    },
    evaluateReadiness: () => evaluateLivePaymentReadiness({})
  };
}

// =============================================================================
// 1. ONE-TIME SOFTWARE ACQUISITION TESTS (7 REQUIRED SCENARIOS)
// =============================================================================

test('One-Time Acquisition: invoice creation, payment init, premature ownership prevention, duplicate webhook, and verified ownership transfer', async () => {
  const engine = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockGateway()
  });

  // (1) Invoice creation with discount & VAT
  const { acquisition, obligation, invoice } = engine.createOneTimeSoftwareAcquisition({
    tenantId: 'tenant-acq-1',
    schoolId: 'school-acq-1',
    schoolName: 'Kings Academy Lagos',
    packageName: 'Full Institutional Outright Licence',
    suitesPurchased: ['administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support'],
    basePriceMinor: 600_000_000, // ₦6,000,000
    discountMinor: 50_000_000,   // ₦500,000
    vatRateBps: 750,
    createdBy: 'proprietor@kings.edu.ng'
  });

  assert.equal(obligation.obligationCategory, 'software_acquisition');
  assert.equal(obligation.status, 'open');
  assert.equal(invoice.amountMinor, 591_250_000); // (6,000,000 - 500,000) * 1.075
  assert.equal(acquisition.activationStatus, 'inactive');
  assert.equal(acquisition.ownershipStatus, 'unpaid');
  assert.equal(acquisition.perpetualCertificateId, undefined);

  // (2) Payment initialization — NEVER transfers ownership
  const init = await engine.initializePayment({
    tenantId: 'tenant-acq-1',
    obligationId: obligation.id,
    provider: 'paystack',
    customerEmail: 'bursar@kings.edu.ng',
    idempotencyKey: 'acq-init-key-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  assert.equal(init.transaction.status, 'pending');
  assert.equal(init.transaction.amountMinor, obligation.amountMinor);

  let summary = engine.getTenantBillingSummary('tenant-acq-1', 'tenant-acq-1');
  assert.equal(summary.acquisitions[0].ownershipStatus, 'pending_settlement');
  assert.equal(summary.acquisitions[0].activationStatus, 'inactive');
  assert.equal(summary.ownershipRecords.length, 0);

  // (6a) Premature ownership prevention: browser checkout return / client callback NEVER transfers ownership
  const returnRes = engine.handleClientCheckoutReturn({
    tenantId: 'tenant-acq-1',
    reference: init.transaction.reference,
    claimedStatus: 'success'
  });
  assert.equal(returnRes.ownershipTransferred, false);
  summary = engine.getTenantBillingSummary('tenant-acq-1', 'tenant-acq-1');
  assert.equal(summary.acquisitions[0].ownershipStatus, 'pending_settlement');
  assert.equal(summary.ownershipRecords.length, 0);

  // (6b) Premature ownership prevention: unsigned / forged webhook NEVER transfers ownership
  const webhookPayload = Buffer.from(JSON.stringify({
    event: 'charge.success',
    data: {
      id: 9001,
      reference: init.transaction.reference,
      amount: obligation.amountMinor,
      currency: 'NGN',
      status: 'success'
    }
  }));
  await assert.rejects(
    engine.processProviderWebhook({
      provider: 'paystack',
      rawBody: webhookPayload,
      headers: { 'x-paystack-signature': 'forged-signature' }
    }),
    err => err instanceof BillingRemediationError && err.code === 'INVALID_WEBHOOK_SIGNATURE'
  );
  summary = engine.getTenantBillingSummary('tenant-acq-1', 'tenant-acq-1');
  assert.equal(summary.acquisitions[0].ownershipStatus, 'pending_settlement');
  assert.equal(summary.ownershipRecords.length, 0);

  // (3 & 7) Authenticated webhook + independent provider verification -> full settlement + receipt + ownership transfer
  const settled = await engine.processProviderWebhook({
    provider: 'paystack',
    rawBody: webhookPayload,
    headers: { 'x-paystack-signature': signPaystack(webhookPayload) }
  });
  assert.equal(settled.alreadyProcessed, false);
  assert.equal(settled.status, 'settled');
  assert.ok(settled.receipt?.receiptNumber.startsWith('RCP-'));
  assert.ok(settled.ownershipRecord?.certificateNumber.startsWith('CERT-CS-ACQ-'));

  summary = engine.getTenantBillingSummary('tenant-acq-1', 'tenant-acq-1');
  assert.equal(summary.acquisitions[0].ownershipStatus, 'ownership_transferred');
  assert.equal(summary.acquisitions[0].activationStatus, 'active');
  assert.equal(summary.acquisitions[0].contractStatus, 'completed_owned');
  assert.equal(summary.ownershipRecords.length, 1);
  assert.equal(summary.receipts.length, 1);
  assert.equal(summary.ledger.length, 1);
  assert.equal(summary.netLedgerMinor, obligation.amountMinor);

  // (5) Duplicate webhook is idempotent — zero duplicate receipts or ledger entries
  const duplicate = await engine.processProviderWebhook({
    provider: 'paystack',
    rawBody: webhookPayload,
    headers: { 'x-paystack-signature': signPaystack(webhookPayload) }
  });
  assert.equal(duplicate.alreadyProcessed, true);
  summary = engine.getTenantBillingSummary('tenant-acq-1', 'tenant-acq-1');
  assert.equal(summary.receipts.length, 1);
  assert.equal(summary.ledger.length, 1);
  assert.equal(summary.ownershipRecords.length, 1);
});

test('One-Time Acquisition: failed payment settlement does not mark invoice paid or transfer ownership', async () => {
  const engine = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockGateway({ verifyStatus: 'failed' })
  });

  const { obligation } = engine.createOneTimeSoftwareAcquisition({
    tenantId: 'tenant-acq-fail',
    schoolId: 'school-acq-fail',
    schoolName: 'Unity College',
    packageName: 'Core Suite Outright',
    suitesPurchased: ['administration'],
    basePriceMinor: 150_000_000,
    vatRateBps: 0,
    createdBy: 'owner@unity.edu.ng'
  });

  const init = await engine.initializePayment({
    tenantId: 'tenant-acq-fail',
    obligationId: obligation.id,
    provider: 'paystack',
    customerEmail: 'owner@unity.edu.ng',
    idempotencyKey: 'acq-fail-init-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });

  const result = await engine.verifyAndSettlePayment({
    tenantId: 'tenant-acq-fail',
    reference: init.transaction.reference
  });
  assert.equal(result.status, 'failed');

  const summary = engine.getTenantBillingSummary('tenant-acq-fail', 'tenant-acq-fail');
  assert.equal(summary.acquisitions[0].ownershipStatus, 'pending_settlement');
  assert.equal(summary.acquisitions[0].activationStatus, 'inactive');
  assert.equal(summary.ownershipRecords.length, 0);
  assert.equal(summary.receipts.length, 0);
  assert.equal(summary.obligations[0].status, 'open');
});

// =============================================================================
// 2. LEASE-TO-OWN BILLING ENGINE TESTS (10 REQUIRED SCENARIOS + PHASE 6 SEPARATION)
// =============================================================================

test('Lease-to-Own: contract creation, idempotent schedule, partial payment, overpayment, equity accuracy, missed instalment, refund reversal, early settlement, final ownership & continuous service preservation', async () => {
  const engine = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockGateway()
  });

  // Register a separate continuous service (Phase 6 separation)
  const smsService = engine.registerContinuousService({
    tenantId: 'tenant-lto-1',
    schoolId: 'school-lto-1',
    serviceKind: 'sms',
    description: 'Bulk Termly Parent SMS Alerts',
    unitRateMinor: 500,
    quantity: 1000,
    renewalDate: '2026-09-01'
  });
  assert.equal(smsService.obligation.obligationCategory, 'continuous_service');

  // (1 & 2) Contract creation & automated instalment schedule generation
  const { contract, installments, depositObligation } = engine.createLeaseToOwnContract({
    tenantId: 'tenant-lto-1',
    schoolId: 'school-lto-1',
    schoolName: 'Emerald High School',
    packageName: 'Enterprise Lease-to-Own (6 Months)',
    suitesPurchased: ['administration', 'teaching', 'assessment'],
    totalBuyoutPriceMinor: 600_000_000, // ₦6,000,000
    initialDepositMinor: 120_000_000,   // ₦1,200,000 deposit
    amortizationPeriodMonths: 6,        // ₦800,000 x 6 months
    commencementDate: '2026-01-01',
    earlyBuyoutDiscountBps: 1000,       // 10%
    gracePeriodDays: 14,
    createdBy: 'proprietor@emerald.edu.ng'
  });

  assert.equal(installments.length, 6);
  assert.equal(contract.monthlyInstallmentMinor, 80_000_000);
  assert.equal(contract.outstandingBalanceMinor, 600_000_000);
  assert.equal(contract.accumulatedEquityMinor, 0);
  assert.ok(depositObligation);

  // (3) Duplicate schedule generation prevention
  const regenerated = engine.generateLeaseToOwnSchedule('tenant-lto-1', contract.id);
  assert.equal(regenerated.length, 6);
  assert.deepEqual(
    regenerated.map(i => i.installmentId),
    installments.map(i => i.installmentId)
  );

  // Settle initial deposit via verified payment
  const depInit = await engine.initializePayment({
    tenantId: 'tenant-lto-1',
    obligationId: depositObligation!.id,
    provider: 'paystack',
    customerEmail: 'bursar@emerald.edu.ng',
    idempotencyKey: 'lto-deposit-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  await engine.verifyAndSettlePayment({ tenantId: 'tenant-lto-1', reference: depInit.transaction.reference });

  // (4) Partial payment on Instalment #1 (₦300,000 out of ₦800,000)
  const partial1 = engine.issueLeaseInstallmentObligation({
    tenantId: 'tenant-lto-1',
    contractId: contract.id,
    installmentNumber: 1,
    requestedAmountMinor: 30_000_000
  });
  const p1Init = await engine.initializePayment({
    tenantId: 'tenant-lto-1',
    obligationId: partial1.obligation.id,
    provider: 'paystack',
    customerEmail: 'bursar@emerald.edu.ng',
    idempotencyKey: 'lto-inst1-partial-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  await engine.verifyAndSettlePayment({ tenantId: 'tenant-lto-1', reference: p1Init.transaction.reference });

  let summary = engine.getTenantBillingSummary('tenant-lto-1', 'tenant-lto-1');
  let inst1 = summary.leaseInstallments.find(i => i.installmentNumber === 1)!;
  assert.equal(inst1.status, 'partially_paid');
  assert.equal(inst1.amountPaidMinor, 30_000_000);
  assert.equal(inst1.outstandingMinor, 50_000_000);
  assert.equal(summary.acquisitions[0].verifiedAmountReceivedMinor, 150_000_000); // 1.2M + 0.3M
  assert.equal(summary.acquisitions[0].accumulatedEquityPercent, 25); // 1.5M / 6.0M = 25%

  // (5 & 6) Remaining balance of Instalment #1 + overpayment cascading into Instalment #2 (₦1,300,000 settles #1 remainder 500k + full #2 800k)
  const inst1RemainderAndOverpay = engine.issueLeaseInstallmentObligation({
    tenantId: 'tenant-lto-1',
    contractId: contract.id,
    installmentNumber: 1,
    requestedAmountMinor: 130_000_000
  });
  const p2Init = await engine.initializePayment({
    tenantId: 'tenant-lto-1',
    obligationId: inst1RemainderAndOverpay.obligation.id,
    provider: 'paystack',
    customerEmail: 'bursar@emerald.edu.ng',
    idempotencyKey: 'lto-inst1-overpay-002',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  await engine.verifyAndSettlePayment({ tenantId: 'tenant-lto-1', reference: p2Init.transaction.reference });

  summary = engine.getTenantBillingSummary('tenant-lto-1', 'tenant-lto-1');
  inst1 = summary.leaseInstallments.find(i => i.installmentNumber === 1)!;
  const inst2 = summary.leaseInstallments.find(i => i.installmentNumber === 2)!;
  assert.equal(inst1.status, 'paid');
  assert.equal(inst2.status, 'paid');
  assert.equal(summary.acquisitions[0].installmentsPaidCount, 2);
  assert.equal(summary.acquisitions[0].verifiedAmountReceivedMinor, 280_000_000); // ₦2,800,000
  assert.equal(summary.acquisitions[0].outstandingBalanceMinor, 320_000_000);     // ₦3,200,000

  // (9) Refund & Reversal on p2Init (refund ₦400,000) -> equity & instalment #2 accurately reversed, original receipt preserved
  const refundRes = await engine.processRefund({
    tenantId: 'tenant-lto-1',
    reference: p2Init.transaction.reference,
    amountMinor: 40_000_000,
    reason: 'Duplicate transfer correction approved by finance controller',
    idempotencyKey: 'lto-refund-001',
    authorizedBy: 'finance@curriculumserver.ng',
    isPlatformAdmin: true
  });
  assert.equal(refundRes.transactionStatus, 'partially_refunded');

  summary = engine.getTenantBillingSummary('tenant-lto-1', 'tenant-lto-1');
  assert.equal(summary.acquisitions[0].verifiedAmountReceivedMinor, 240_000_000); // 2.8M - 0.4M
  assert.equal(summary.acquisitions[0].outstandingBalanceMinor, 360_000_000);     // 3.6M remaining
  assert.equal(summary.acquisitions[0].accumulatedEquityPercent, 40);             // 2.4M / 6.0M = 40%
  assert.equal(summary.leaseInstallments.find(i => i.installmentNumber === 2)!.status, 'partially_paid');
  assert.equal(summary.receipts.length, 3); // All original receipts preserved!

  // (7) Missed instalment evaluation (as of 2026-04-05 -> Inst #2 & #3 overdue; Inst #2 past grace -> defaulted)
  const delinq = engine.evaluateLeaseDelinquencies('2026-04-05');
  assert.ok(delinq.overdueInstallments.length >= 2);
  assert.ok(delinq.contractsDefaulted.includes(contract.id));
  summary = engine.getTenantBillingSummary('tenant-lto-1', 'tenant-lto-1');
  assert.equal(summary.acquisitions[0].accumulatedEquityMinor, 240_000_000); // Equity NOT corrupted by delinquency!

  // (8 & 10) Early settlement with 10% discount (10% off ₦3,600,000 = ₦3,240,000) -> verified settlement transfers perpetual ownership
  const early = engine.createEarlySettlementObligation({
    tenantId: 'tenant-lto-1',
    contractId: contract.id,
    actorId: 'proprietor@emerald.edu.ng'
  });
  assert.equal(early.discountMinor, 36_000_000);
  assert.equal(early.earlySettlementAmountMinor, 324_000_000);

  const earlyInit = await engine.initializePayment({
    tenantId: 'tenant-lto-1',
    obligationId: early.obligation.id,
    provider: 'paystack',
    customerEmail: 'bursar@emerald.edu.ng',
    idempotencyKey: 'lto-early-buyout-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  const earlySettled = await engine.verifyAndSettlePayment({
    tenantId: 'tenant-lto-1',
    reference: earlyInit.transaction.reference
  });
  assert.equal(earlySettled.status, 'settled');
  assert.ok(earlySettled.ownershipRecord?.certificateNumber.startsWith('CERT-CS-LTO-'));

  summary = engine.getTenantBillingSummary('tenant-lto-1', 'tenant-lto-1');
  const finalContract = summary.acquisitions[0];
  assert.equal(finalContract.contractStatus, 'completed_owned');
  assert.equal(finalContract.ownershipStatus, 'ownership_transferred');
  assert.equal(finalContract.escrowSourceCodeReleaseStatus, 'released_to_client');
  assert.equal(finalContract.outstandingBalanceMinor, 0);
  assert.equal(finalContract.accumulatedEquityPercent, 100);
  assert.equal(summary.ownershipRecords.length, 1);

  // Phase 6 invariant: completing LTO ownership NEVER cancels continuous services!
  assert.equal(summary.continuousServices.length, 1);
  assert.equal(summary.continuousServices[0].status, 'active');
  assert.equal(summary.continuousServices[0].serviceKind, 'sms');
});

// =============================================================================
// 3. SUBSCRIPTION & RECURRING INVOICE ENGINE TESTS (8+ REQUIRED SCENARIOS)
// =============================================================================

test('Subscription Engine: monthly & annual generation, duplicate billing prevention, renewal, proration, failed payment, grace period, suspension, and reactivation', async () => {
  const engine = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockGateway()
  });

  // (1) Monthly subscription creation
  const monthly = engine.createSubscription({
    tenantId: 'tenant-sub-1',
    schoolId: 'school-sub-1',
    schoolName: 'Brightstar Schools',
    planName: 'Growth Monthly Plan',
    suites: ['administration', 'teaching'],
    interval: 'monthly',
    recurringAmountMinor: 10_000_000, // ₦100,000
    vatRateBps: 750,
    gracePeriodDays: 10,
    commencementDate: '2026-01-01',
    createdBy: 'admin@brightstar.edu.ng'
  });
  assert.equal(monthly.invoice.billingPeriodKey, 'monthly:2026-01');
  assert.equal(monthly.invoice.amountMinor, 10_750_000);

  // (2) Annual subscription creation
  const annual = engine.createSubscription({
    tenantId: 'tenant-sub-2',
    schoolId: 'school-sub-2',
    schoolName: 'Horizon Academy',
    planName: 'Annual Upfront Plan',
    suites: ['administration', 'teaching', 'assessment'],
    interval: 'annual',
    recurringAmountMinor: 100_000_000,
    vatRateBps: 750,
    gracePeriodDays: 14,
    commencementDate: '2026-01-01',
    createdBy: 'admin@horizon.edu.ng'
  });
  assert.equal(annual.invoice.billingPeriodKey, 'annual:2026');
  assert.equal(annual.invoice.amountMinor, 107_500_000);

  // Settle initial monthly invoice so subscription activates
  const init1 = await engine.initializePayment({
    tenantId: 'tenant-sub-1',
    obligationId: monthly.obligation.id,
    provider: 'paystack',
    customerEmail: 'bursar@brightstar.edu.ng',
    idempotencyKey: 'sub-m1-pay-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  await engine.verifyAndSettlePayment({ tenantId: 'tenant-sub-1', reference: init1.transaction.reference });
  assert.equal(
    engine.getTenantBillingSummary('tenant-sub-1', 'tenant-sub-1').subscriptions[0].status,
    'active'
  );

  // (4) Mid-month plan upgrade with deterministic proration (Jan 16 -> 16/31 days remaining)
  const upgrade = engine.changeSubscriptionPlanWithProration({
    tenantId: 'tenant-sub-1',
    subscriptionId: monthly.subscription.id,
    newPlanName: 'Pro Monthly Plan',
    newSuites: ['administration', 'teaching', 'assessment'],
    newRecurringAmountMinor: 20_000_000, // ₦200,000
    effectiveDate: '2026-01-16'
  });
  assert.ok(upgrade.prorationDeltaMinor > 0);
  assert.ok(upgrade.prorationInvoice);

  // (3 & 4) Scheduled renewal on 2026-02-01 + duplicate recurring billing prevention
  const run1 = engine.runRecurringBillingCycle('2026-02-01');
  assert.equal(run1.invoicesGenerated, 1);
  const run2Duplicate = engine.runRecurringBillingCycle('2026-02-01');
  assert.equal(run2Duplicate.invoicesGenerated, 0); // Zero duplicates!

  const febObligation = engine
    .getTenantBillingSummary('tenant-sub-1', 'tenant-sub-1')
    .obligations.find(o => o.billingPeriodKey === 'monthly:2026-02')!;
  assert.ok(febObligation);

  // (5 & 6) Failed payment (transient provider error) -> enters grace period, schedules retry, NEVER suspends immediately
  const failRes = engine.recordSubscriptionPaymentFailure({
    tenantId: 'tenant-sub-1',
    subscriptionId: monthly.subscription.id,
    obligationId: febObligation.id,
    failureCategory: 'transient_provider_error',
    providerErrorCode: 'GATEWAY_504',
    occurredAt: '2026-02-02T10:00:00.000Z'
  });
  assert.equal(failRes.immediatelySuspended, false);
  assert.equal(failRes.subscription.status, 'grace_period');
  assert.equal(failRes.retryAttempt.status, 'scheduled');
  assert.equal(failRes.retryAttempt.notificationSent, true);

  // During grace period (2026-02-06) -> still NOT suspended
  const duringGrace = engine.runRecurringBillingCycle('2026-02-06');
  assert.equal(duringGrace.suspensionsApplied, 0);
  assert.equal(
    engine.getTenantBillingSummary('tenant-sub-1', 'tenant-sub-1').subscriptions[0].status,
    'grace_period'
  );

  // (7) After grace expiry (2026-02-15 > 2026-02-12) -> suspended
  const afterGrace = engine.runRecurringBillingCycle('2026-02-15');
  assert.equal(afterGrace.suspensionsApplied, 1);
  assert.equal(
    engine.getTenantBillingSummary('tenant-sub-1', 'tenant-sub-1').subscriptions[0].status,
    'suspended'
  );

  // (8) Verified settlement of overdue obligation automatically reactivates subscription!
  const recoverInit = await engine.initializePayment({
    tenantId: 'tenant-sub-1',
    obligationId: febObligation.id,
    provider: 'paystack',
    customerEmail: 'bursar@brightstar.edu.ng',
    idempotencyKey: 'sub-m2-recover-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  await engine.verifyAndSettlePayment({ tenantId: 'tenant-sub-1', reference: recoverInit.transaction.reference });

  const recoveredSub = engine.getTenantBillingSummary('tenant-sub-1', 'tenant-sub-1').subscriptions[0];
  assert.equal(recoveredSub.status, 'active');
  assert.ok(recoveredSub.reactivatedAt);
});

// =============================================================================
// 4. PAYMENT, REFUND & SECURITY FAILURE TESTS (9 REQUIRED SCENARIOS)
// =============================================================================

test('Payment & Refund Integrity: auth failure, invalid webhook, amount/currency mismatch, duplicate tx, partial & full refunds, timeout, and reconciliation mismatch', async () => {
  // (1) Provider authentication failure
  const authFailEngine = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockGateway({ providerAuthFail: true })
  });
  const authOb = authFailEngine.createOneTimeSoftwareAcquisition({
    tenantId: 'tenant-sec-1',
    schoolId: 'school-sec-1',
    schoolName: 'Sec School',
    packageName: 'Core',
    suitesPurchased: ['administration'],
    basePriceMinor: 50_000_000,
    vatRateBps: 0,
    createdBy: 'admin@sec.edu.ng'
  }).obligation;
  await assert.rejects(
    authFailEngine.initializePayment({
      tenantId: 'tenant-sec-1',
      obligationId: authOb.id,
      provider: 'paystack',
      customerEmail: 'admin@sec.edu.ng',
      idempotencyKey: 'sec-auth-fail-001',
      callbackUrl: 'https://app.curriculumflow.com/return'
    }),
    err => err instanceof ProviderIntegrationError && err.code === 'PROVIDER_REJECTED'
  );

  // (8) Provider timeout
  const timeoutEngine = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockGateway({ initShouldTimeout: true })
  });
  const timeoutOb = timeoutEngine.createOneTimeSoftwareAcquisition({
    tenantId: 'tenant-sec-2',
    schoolId: 'school-sec-2',
    schoolName: 'Timeout School',
    packageName: 'Core',
    suitesPurchased: ['administration'],
    basePriceMinor: 50_000_000,
    vatRateBps: 0,
    createdBy: 'admin@timeout.edu.ng'
  }).obligation;
  await assert.rejects(
    timeoutEngine.initializePayment({
      tenantId: 'tenant-sec-2',
      obligationId: timeoutOb.id,
      provider: 'paystack',
      customerEmail: 'admin@timeout.edu.ng',
      idempotencyKey: 'sec-timeout-001',
      callbackUrl: 'https://app.curriculumflow.com/return'
    }),
    err => err instanceof ProviderIntegrationError && err.code === 'PROVIDER_UNAVAILABLE'
  );
  assert.equal(timeoutEngine.getTenantBillingSummary('tenant-sec-2', 'tenant-sec-2').transactions[0].status, 'failed');

  // (2, 3, 4, 5, 6, 7) Core security & refund scenarios
  const engine = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockGateway()
  });
  const { obligation } = engine.createOneTimeSoftwareAcquisition({
    tenantId: 'tenant-sec-3',
    schoolId: 'school-sec-3',
    schoolName: 'Integrity College',
    packageName: 'Full Suite',
    suitesPurchased: ['administration'],
    basePriceMinor: 100_000_000,
    vatRateBps: 0,
    createdBy: 'admin@integrity.edu.ng'
  });

  // (3) Reject client-supplied incorrect amount
  await assert.rejects(
    engine.initializePayment({
      tenantId: 'tenant-sec-3',
      obligationId: obligation.id,
      provider: 'paystack',
      customerEmail: 'admin@integrity.edu.ng',
      idempotencyKey: 'tampered-amt-001',
      callbackUrl: 'https://app.curriculumflow.com/return',
      clientSuppliedAmountMinor: 100 // Tampered!
    }),
    err => err instanceof BillingRemediationError && err.code === 'AMOUNT_MISMATCH'
  );

  // (4) Reject client-supplied incorrect currency
  await assert.rejects(
    engine.initializePayment({
      tenantId: 'tenant-sec-3',
      obligationId: obligation.id,
      provider: 'paystack',
      customerEmail: 'admin@integrity.edu.ng',
      idempotencyKey: 'tampered-curr-001',
      callbackUrl: 'https://app.curriculumflow.com/return',
      clientSuppliedCurrency: 'USD'
    }),
    err => err instanceof BillingRemediationError && err.code === 'CURRENCY_MISMATCH'
  );

  // Cross-tenant initialization rejected
  await assert.rejects(
    engine.initializePayment({
      tenantId: 'other-tenant-attacker',
      obligationId: obligation.id,
      provider: 'paystack',
      customerEmail: 'attacker@evil.test',
      idempotencyKey: 'cross-tenant-001',
      callbackUrl: 'https://app.curriculumflow.com/return'
    }),
    err => err instanceof BillingRemediationError && err.code === 'CROSS_TENANT_ACCESS_DENIED'
  );

  // (5) Duplicate transaction idempotency key returns identical transaction without double-creating
  const initA = await engine.initializePayment({
    tenantId: 'tenant-sec-3',
    obligationId: obligation.id,
    provider: 'paystack',
    customerEmail: 'admin@integrity.edu.ng',
    idempotencyKey: 'idemp-tx-key-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  const initB = await engine.initializePayment({
    tenantId: 'tenant-sec-3',
    obligationId: obligation.id,
    provider: 'paystack',
    customerEmail: 'admin@integrity.edu.ng',
    idempotencyKey: 'idemp-tx-key-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  assert.equal(initB.reusedIdempotent, true);
  assert.equal(initB.transaction.id, initA.transaction.id);

  // (3b) Webhook with wrong amount rejected
  const badAmtBody = Buffer.from(JSON.stringify({
    event: 'charge.success',
    data: { id: 501, reference: initA.transaction.reference, amount: 99_000_000, currency: 'NGN', status: 'success' }
  }));
  await assert.rejects(
    engine.processProviderWebhook({
      provider: 'paystack',
      rawBody: badAmtBody,
      headers: { 'x-paystack-signature': signPaystack(badAmtBody) }
    }),
    err => err instanceof BillingRemediationError && err.code === 'AMOUNT_MISMATCH'
  );

  // Settle transaction properly
  await engine.verifyAndSettlePayment({ tenantId: 'tenant-sec-3', reference: initA.transaction.reference });

  // (6) Partial refund (40%)
  const partialRefund = await engine.processRefund({
    tenantId: 'tenant-sec-3',
    reference: initA.transaction.reference,
    amountMinor: 40_000_000,
    reason: 'Approved partial adjustment refund',
    idempotencyKey: 'refund-part-001',
    authorizedBy: 'finance@curriculumserver.ng',
    isPlatformAdmin: true
  });
  assert.equal(partialRefund.transactionStatus, 'partially_refunded');

  // Over-refund attempt rejected (60M remaining, requesting 70M)
  await assert.rejects(
    engine.processRefund({
      tenantId: 'tenant-sec-3',
      reference: initA.transaction.reference,
      amountMinor: 70_000_000,
      reason: 'Attempted excess refund',
      idempotencyKey: 'refund-over-001',
      authorizedBy: 'finance@curriculumserver.ng',
      isPlatformAdmin: true
    }),
    err => err instanceof BillingRemediationError && err.code === 'REFUND_EXCEEDS_SETTLED_AMOUNT'
  );

  // (7) Full remaining refund (60%) -> status becomes 'refunded', original receipt preserved, net ledger = 0
  const finalRefund = await engine.processRefund({
    tenantId: 'tenant-sec-3',
    reference: initA.transaction.reference,
    amountMinor: 60_000_000,
    reason: 'Approved remaining full cancellation refund',
    idempotencyKey: 'refund-full-002',
    authorizedBy: 'finance@curriculumserver.ng',
    isPlatformAdmin: true
  });
  assert.equal(finalRefund.transactionStatus, 'refunded');

  const secSummary = engine.getTenantBillingSummary('tenant-sec-3', 'tenant-sec-3');
  assert.equal(secSummary.receipts.length, 1); // Original receipt preserved!
  assert.equal(secSummary.netLedgerMinor, 0);  // +100M - 40M - 60M = 0

  // (9) Reconciliation failure: provider verify returns mismatched amount/reference -> rejected cleanly
  const mismatchEngine = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockGateway({ verifyAmountOverride: 50_000_000 })
  });
  const misOb = mismatchEngine.createOneTimeSoftwareAcquisition({
    tenantId: 'tenant-sec-4',
    schoolId: 'school-sec-4',
    schoolName: 'Reconcile School',
    packageName: 'Core',
    suitesPurchased: ['administration'],
    basePriceMinor: 80_000_000,
    vatRateBps: 0,
    createdBy: 'admin@reconcile.edu.ng'
  }).obligation;
  const misInit = await mismatchEngine.initializePayment({
    tenantId: 'tenant-sec-4',
    obligationId: misOb.id,
    provider: 'paystack',
    customerEmail: 'admin@reconcile.edu.ng',
    idempotencyKey: 'reconcile-mis-001',
    callbackUrl: 'https://app.curriculumflow.com/return'
  });
  await assert.rejects(
    mismatchEngine.verifyAndSettlePayment({
      tenantId: 'tenant-sec-4',
      reference: misInit.transaction.reference
    }),
    err => err instanceof BillingRemediationError && err.code === 'AMOUNT_MISMATCH'
  );
  assert.equal(mismatchEngine.getTenantBillingSummary('tenant-sec-4', 'tenant-sec-4').ownershipRecords.length, 0);
});
