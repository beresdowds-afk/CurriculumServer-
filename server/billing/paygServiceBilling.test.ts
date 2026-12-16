import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BillingRemediationEngine,
  type PaymentProviderGateway
} from './billingRemediationEngine';
import { evaluateLivePaymentReadiness } from '../billingPaymentsProviders';
import {
  PaygServiceBillingEngine,
  type DomainRegistrarBillingGateway,
  type DomainRegistrarExecutionResult
} from './paygServiceBillingEngine';

/**
 * NOTE: All external payment provider (Paystack/Flutterwave) and domain registrar
 * calls in this suite use deterministic in-memory mocked adapters. Passing these
 * mocked automated tests verifies application billing logic and controls ONLY and
 * does NOT establish live provider or live registrar verification.
 */

function createMockPaymentGateway(options?: {
  forceVerifyStatus?: 'settled' | 'failed' | 'pending';
}): PaymentProviderGateway {
  const initialized = new Map<string, { amountMinor: number; currency: string; providerTxId: string }>();

  return {
    async initializePayment(provider, input) {
      const providerTxId = `${provider}_tx_${input.reference}`;
      initialized.set(input.reference, {
        amountMinor: input.amountMinor,
        currency: input.currency,
        providerTxId
      });
      return {
        provider,
        reference: input.reference,
        authorizationUrl: `https://mock-checkout.${provider}.test/${input.reference}`,
        providerTransactionId: providerTxId
      };
    },
    async verifyPayment(provider, reference, amountExpectedMinor, providerTransactionId) {
      const rec = initialized.get(reference);
      const status = options?.forceVerifyStatus ?? 'settled';
      return {
        provider,
        reference,
        providerTransactionId: providerTransactionId || rec?.providerTxId || `${provider}_tx_${reference}`,
        settlementId: `stl_${reference}`,
        amountMinor: rec?.amountMinor ?? amountExpectedMinor,
        currency: rec?.currency ?? 'NGN',
        status,
        providerStatus: status === 'settled' ? 'success' : status,
        verifiedAt: new Date().toISOString()
      };
    },
    verifyWebhookSignature() {
      return true;
    },
    normalizeWebhook(provider, payload: Record<string, unknown>) {
      return {
        provider,
        eventId: String(payload?.eventId || 'evt_mock'),
        eventType: 'charge.success',
        reference: String(payload?.reference || ''),
        providerTransactionId: String(payload?.providerTransactionId || 'tx_mock'),
        settlementId: `stl_${String(payload?.reference || 'mock')}`,
        amountMinor: Number(payload?.amountMinor || 0),
        currency: String(payload?.currency || 'NGN'),
        status: 'settled',
        providerStatus: 'success'
      };
    },
    async refundPayment(_provider, providerTransactionId, amountMinor, currency) {
      return {
        providerRefundId: `rfnd_${providerTransactionId}`,
        providerRefundStatus: 'processed',
        amountMinor,
        currency
      };
    },
    async verifyRefundStatus(_provider, providerRefundId) {
      return {
        providerRefundId,
        providerRefundStatus: 'processed',
        amountMinor: 0,
        currency: 'NGN'
      };
    },
    evaluateReadiness() {
      return evaluateLivePaymentReadiness();
    }
  };
}

function createMockRegistrarGateway(overrides?: {
  registerResult?: Partial<DomainRegistrarExecutionResult>;
  renewResult?: Partial<DomainRegistrarExecutionResult>;
}): DomainRegistrarBillingGateway {
  return {
    async registerDomain(input) {
      if (overrides?.registerResult) {
        return {
          confirmed: true,
          registrarConfirmationRef: `reg_${input.domainName}_001`,
          registeredAt: '2026-06-01',
          newExpiryDate: '2027-06-01',
          ...overrides.registerResult
        };
      }
      return {
        confirmed: true,
        registrarConfirmationRef: `reg_${input.domainName}_001`,
        registeredAt: '2026-06-01',
        newExpiryDate: '2027-06-01'
      };
    },
    async renewDomain(input) {
      if (overrides?.renewResult) {
        return {
          confirmed: true,
          registrarConfirmationRef: `ren_${input.domainName}_001`,
          newExpiryDate: '2028-06-01',
          ...overrides.renewResult
        };
      }
      return {
        confirmed: true,
        registrarConfirmationRef: `ren_${input.domainName}_001`,
        newExpiryDate: '2028-06-01'
      };
    }
  };
}

function createHarness(options?: {
  paymentStatus?: 'settled' | 'failed' | 'pending';
  registrar?: DomainRegistrarBillingGateway;
}) {
  const central = new BillingRemediationEngine({
    persistencePath: null,
    gateway: createMockPaymentGateway({ forceVerifyStatus: options?.paymentStatus ?? 'settled' })
  });
  const payg = new PaygServiceBillingEngine({
    persistencePath: null,
    centralBilling: central,
    registrarGateway: options?.registrar ?? createMockRegistrarGateway()
  });
  payg.registerTenantSchool('tenant-alpha', 'school-alpha');
  payg.registerTenantSchool('tenant-beta', 'school-beta');
  return { central, payg };
}

// =============================================================================
// 1. COMMUNICATION CONSUMPTION BILLING TESTS (8 SCENARIOS)
// =============================================================================

test('Communication: SMS ingestion, failed message exclusion, WhatsApp categories, deduplication, and tenant attribution', () => {
  const { payg } = createHarness();

  // 1a. SMS usage ingestion (local_ng = 600 kobo selling, 380 kobo provider cost)
  const sms1 = payg.ingestSmsUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'termii',
    providerMessageRef: 'termii-msg-001',
    sourceRecordRef: 'outbox-001',
    destinationCategory: 'local_ng',
    messageUnits: 10,
    deliveryStatus: 'delivered',
    usageTimestamp: '2026-06-10T10:00:00.000Z'
  });
  assert.equal(sms1.deduplicated, false);
  assert.equal(sms1.excludedAsFailed, false);
  assert.equal(sms1.event.customerSubtotalMinor, 6000); // 10 * 600
  assert.equal(sms1.event.providerTotalCostMinor, 3800); // 10 * 380
  assert.equal(sms1.event.vatMinor, 450); // 7.5% of 6000
  assert.equal(sms1.event.calculatedTotalMinor, 6450);

  // 1b. Duplicate provider event -> deduplicated cleanly with zero duplicate charge
  const smsDup = payg.ingestSmsUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'termii',
    providerMessageRef: 'termii-msg-001',
    sourceRecordRef: 'outbox-001',
    destinationCategory: 'local_ng',
    messageUnits: 10,
    deliveryStatus: 'delivered',
    usageTimestamp: '2026-06-10T10:00:00.000Z'
  });
  assert.equal(smsDup.deduplicated, true);
  assert.equal(smsDup.event.id, sms1.event.id);

  // 1c. Failed SMS message exclusion (never generates billable customer charge)
  const smsFailed = payg.ingestSmsUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'termii',
    providerMessageRef: 'termii-msg-failed-002',
    sourceRecordRef: 'outbox-002',
    destinationCategory: 'local_ng',
    messageUnits: 5,
    deliveryStatus: 'failed',
    usageTimestamp: '2026-06-10T11:00:00.000Z'
  });
  assert.equal(smsFailed.excludedAsFailed, true);
  assert.equal(smsFailed.event.verificationStatus, 'rejected');
  assert.equal(smsFailed.event.billingStatus, 'non_billable');
  assert.equal(smsFailed.event.calculatedTotalMinor, 0);

  // 1d. WhatsApp billable categories (utility = 1800, authentication = 2200, marketing = 4500)
  const waUtil = payg.ingestWhatsAppUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'meta_whatsapp',
    providerMessageRef: 'wamid-001',
    sourceRecordRef: 'outbox-wa-001',
    billingCategory: 'utility',
    providerBillingClassification: 'business_initiated_utility',
    conversationsCount: 4,
    deliveryStatus: 'delivered',
    usageTimestamp: '2026-06-10T12:00:00.000Z'
  });
  const waMkt = payg.ingestWhatsAppUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'meta_whatsapp',
    providerMessageRef: 'wamid-002',
    sourceRecordRef: 'outbox-wa-002',
    billingCategory: 'marketing',
    providerBillingClassification: 'business_initiated_marketing',
    conversationsCount: 2,
    deliveryStatus: 'delivered',
    usageTimestamp: '2026-06-10T12:05:00.000Z'
  });
  assert.equal(waUtil.event.customerSubtotalMinor, 7200);
  assert.equal(waMkt.event.customerSubtotalMinor, 9000);

  // 1e. Incorrect tenant attribution strictly rejected
  assert.throws(
    () =>
      payg.ingestSmsUsageEvent({
        tenantId: 'tenant-alpha',
        schoolId: 'school-beta', // belongs to tenant-beta, NOT tenant-alpha!
        provider: 'termii',
        providerMessageRef: 'termii-bad-tenant',
        sourceRecordRef: 'outbox-bad',
        destinationCategory: 'local_ng',
        messageUnits: 1,
        deliveryStatus: 'delivered',
        usageTimestamp: '2026-06-10T13:00:00.000Z'
      }),
    /INVALID_TENANT_ATTRIBUTION|not attributed/i
  );

  // 1f. Provider statement wholesale-cost & gross margin reconciliation
  const recon = payg.reconcileProviderCommunicationStatement({
    provider: 'termii',
    billingPeriod: '2026-06',
    currency: 'NGN',
    providerStatementRef: 'TERMII-STMT-2026-06',
    providerStatementTotalCostMinor: 3800
  });
  assert.equal(recon.reconciledCleanly, true);
  assert.equal(recon.customerSubtotalRevenueMinor, 6000);
  assert.equal(recon.grossMarginMinor, 2200);
});

test('Communication: Tariff version change applies only to future usage and never recalculates historical invoices', async () => {
  const { payg } = createHarness();

  payg.ingestSmsUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'termii',
    providerMessageRef: 'termii-june-1',
    sourceRecordRef: 'outbox-june-1',
    destinationCategory: 'local_ng',
    messageUnits: 100,
    deliveryStatus: 'delivered',
    usageTimestamp: '2026-06-15T10:00:00.000Z'
  });

  // Daily usage aggregation job
  const aggJob = await payg.runScheduledJob({
    jobType: 'daily_consumption_aggregation',
    asOfDate: '2026-06-15',
    tenantId: 'tenant-alpha'
  });
  assert.equal(aggJob.job.status, 'completed');
  assert.equal(aggJob.job.itemsProcessed, 1);

  // Generate June invoice at v1 tariff (600 kobo/unit -> 60,000 subtotal + 4,500 VAT = 64,500)
  const juneInvoice = payg.generateConsolidatedPaygInvoice({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    billingPeriod: '2026-06',
    currency: 'NGN'
  });
  assert.equal(juneInvoice.invoice.amountMinor, 64_500);

  // Publish v2 SMS tariff effective 2026-07-01 (900 kobo selling, 500 kobo cost)
  payg.upsertServiceTariff({
    tariffCode: 'sms_local_ng_ngn',
    serviceCategory: 'sms',
    subCategory: 'local_ng',
    provider: 'termii',
    unit: 'sms_segment',
    customerSellingPriceMinor: 900,
    providerCostMinor: 500,
    currency: 'NGN',
    effectiveStartDate: '2026-07-01',
    createdBy: 'finance@curriculumserver.ng'
  });

  // Historical June invoice remains unchanged!
  const persistedJune = payg.getCentralBillingEngine().getInvoiceById(juneInvoice.invoice.id)!;
  assert.equal(persistedJune.amountMinor, 64_500);

  // July usage picks up v2 tariff (900 kobo/unit -> 90,000 subtotal + 6,750 VAT = 96,750)
  payg.ingestSmsUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'termii',
    providerMessageRef: 'termii-july-1',
    sourceRecordRef: 'outbox-july-1',
    destinationCategory: 'local_ng',
    messageUnits: 100,
    deliveryStatus: 'delivered',
    usageTimestamp: '2026-07-05T10:00:00.000Z'
  });
  const julyInvoice = payg.generateConsolidatedPaygInvoice({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    billingPeriod: '2026-07',
    currency: 'NGN'
  });
  assert.equal(julyInvoice.invoice.amountMinor, 96_750);
});

// =============================================================================
// 2. DOMAIN REGISTRATION & RENEWAL BILLING TESTS (8+ SCENARIOS)
// =============================================================================

test('Domains: Failed payment blocks registration; verified settlement enables registrar registration & expiry tracking', async () => {
  const { central, payg } = createHarness();

  const req = payg.requestDomainRegistration({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    domainName: 'kingsacademy.sch.ng',
    registrar: 'nira_registrar',
    periodMonths: 12,
    currency: 'NGN',
    autoRenew: true,
    customerAutoChargeAuthorized: false,
    asOfDate: '2026-06-01'
  });
  assert.equal(req.paymentRequiredBeforeRegistration, true);
  assert.ok(req.obligation && req.invoice);

  // Attempt to register BEFORE payment settlement -> strictly blocked!
  await assert.rejects(
    () =>
      payg.executeDomainRegistration({
        tenantId: 'tenant-alpha',
        domainId: req.domain.id
      }),
    /blocked until payment obligation/i
  );

  // Initialize & settle payment via central BillingRemediationEngine
  const init = await central.initializePayment({
    tenantId: 'tenant-alpha',
    obligationId: req.obligation!.id,
    provider: 'paystack',
    customerEmail: 'bursar@kingsacademy.sch.ng',
    idempotencyKey: 'dom-reg-pay-001',
    callbackUrl: 'https://app.curriculumserver.ng/billing/return'
  });
  const settled = await central.verifyAndSettlePayment({
    tenantId: 'tenant-alpha',
    reference: init.transaction.reference
  });
  assert.equal(settled.status, 'settled');
  assert.ok(settled.receipt);

  // Now registrar registration succeeds and records expiry + confirmation reference
  const reg = await payg.executeDomainRegistration({
    tenantId: 'tenant-alpha',
    domainId: req.domain.id
  });
  assert.equal(reg.registrarResult.confirmed, true);
  assert.equal(reg.domain.renewalStatus, 'active');
  assert.equal(reg.domain.expiryDate, '2027-06-01');
  assert.ok(reg.domain.lastRegistrarConfirmationRef);

  // Renewal preparation 20 days before expiry: generates invoice + notification,
  // and does NOT mark auto-charge eligible because customerAutoChargeAuthorized is false!
  const prep1 = payg.prepareDomainRenewals('2027-05-12', 30);
  assert.equal(prep1.renewalInvoicesGenerated, 1);
  assert.equal(prep1.remindersSent, 1);
  assert.equal(prep1.autoChargeEligibleDomainIds.length, 0);

  // Duplicate renewal preparation run -> idempotent, ZERO duplicate renewal invoices!
  const prep2 = payg.prepareDomainRenewals('2027-05-12', 30);
  assert.equal(prep2.renewalInvoicesGenerated, 0);

  // Renewal payment failure recorded cleanly
  const failedDom = payg.recordDomainRenewalPaymentFailure({
    tenantId: 'tenant-alpha',
    domainId: req.domain.id,
    reason: 'Insufficient funds on card'
  });
  assert.equal(failedDom.renewalStatus, 'renewal_payment_failed');
  assert.equal(failedDom.renewalRetryCount, 1);

  // After customer explicitly authorizes auto-charge, domain becomes auto-charge eligible
  payg.authorizeDomainAutoCharge({
    tenantId: 'tenant-alpha',
    domainId: req.domain.id,
    autoRenew: true,
    customerAutoChargeAuthorized: true,
    actorId: 'proprietor@kingsacademy.sch.ng'
  });
  const prep3 = payg.prepareDomainRenewals('2027-05-15', 30);
  assert.deepEqual(prep3.autoChargeEligibleDomainIds, [req.domain.id]);
});

test('Domains: Payment settled + registrar renewal failure MUST NEVER mark domain renewed; escalates & preserves safety', async () => {
  const failingRegistrar = createMockRegistrarGateway({
    renewResult: {
      confirmed: false,
      errorCode: 'REGISTRAR_TIMEOUT',
      errorMessage: 'Upstream registrar EPP gateway timed out'
    }
  });
  const { central, payg } = createHarness({ registrar: failingRegistrar });

  const req = payg.requestDomainRegistration({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    domainName: 'stmarks.com',
    registrar: 'cloudflare',
    currency: 'NGN',
    asOfDate: '2026-06-01'
  });
  const regInit = await central.initializePayment({
    tenantId: 'tenant-alpha',
    obligationId: req.obligation!.id,
    provider: 'paystack',
    customerEmail: 'admin@stmarks.com',
    idempotencyKey: 'stmarks-reg-pay',
    callbackUrl: 'https://app.curriculumserver.ng/return'
  });
  await central.verifyAndSettlePayment({ tenantId: 'tenant-alpha', reference: regInit.transaction.reference });
  await payg.executeDomainRegistration({ tenantId: 'tenant-alpha', domainId: req.domain.id });

  // Prepare renewal invoice
  const prep = payg.prepareDomainRenewals('2027-05-15', 30);
  const renewalObligationId = prep.cyclesCreated[0].obligationId!;

  // Settle renewal payment
  const renInit = await central.initializePayment({
    tenantId: 'tenant-alpha',
    obligationId: renewalObligationId,
    provider: 'flutterwave',
    customerEmail: 'admin@stmarks.com',
    idempotencyKey: 'stmarks-ren-pay',
    callbackUrl: 'https://app.curriculumserver.ng/return'
  });
  await central.verifyAndSettlePayment({ tenantId: 'tenant-alpha', reference: renInit.transaction.reference });

  // Execute registrar renewal -> registrar fails!
  const result = await payg.executeDomainRenewalAfterSettlement({
    tenantId: 'tenant-alpha',
    domainId: req.domain.id
  });
  assert.equal(result.markedRenewed, false);
  assert.equal(result.domain.renewalStatus, 'paid_pending_registrar_renewal');
  assert.equal(result.domain.escalatedToOps, true);
  assert.equal(result.cycle.paymentSettled, true);
  assert.equal(result.cycle.registrarConfirmed, false);
  assert.equal(result.cycle.status, 'registrar_failed_escalated');
  // Expiry date MUST NOT have been falsely advanced!
  assert.equal(result.domain.expiryDate, '2027-06-01');

  // Expiry notification / grace / redemption lifecycle test on an unpaid expiring domain
  const graceCheck = payg.prepareDomainRenewals('2027-06-05', 30);
  // Paid-pending-registrar stays protected; verify grace transition works on a fresh expired unpaid domain
  const unpaidDom = payg.requestDomainRegistration({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    domainName: 'grace-test.sch.ng',
    registrar: 'nira_registrar',
    promotionalOrIncluded: true,
    promotionalContractRef: 'CONTRACT-PROMO-2026',
    asOfDate: '2026-06-01'
  });
  await payg.executeDomainRegistration({ tenantId: 'tenant-alpha', domainId: unpaidDom.domain.id });
  const pastExpiry = payg.prepareDomainRenewals('2027-06-05', 30);
  assert.equal(pastExpiry.graceTransitions, 1);
  assert.equal(payg.getDomainById(unpaidDom.domain.id)!.renewalStatus, 'grace_period');
  const redemption = payg.prepareDomainRenewals('2027-06-25', 30);
  assert.equal(redemption.redemptionTransitions, 1);
  assert.equal(payg.getDomainById(unpaidDom.domain.id)!.renewalStatus, 'redemption_period');
  assert.ok(graceCheck);
});

// =============================================================================
// 3. VEHICLE TRACKING & SCHOOL BUS TRACKING TESTS (8 SCENARIOS)
// =============================================================================

test('Vehicle Tracking: Per-vehicle, per-device, school-bus billing, duplicate prevention, grace, suspension & restoration', async () => {
  const { central, payg } = createHarness();

  payg.registerVehicleDeviceAssignment({
    tenantId: 'tenant-alpha',
    vehicleId: 'VEH-001',
    deviceId: 'TRACCAR-DEV-001',
    active: true
  });
  payg.registerVehicleDeviceAssignment({
    tenantId: 'tenant-alpha',
    vehicleId: 'BUS-007',
    deviceId: 'TRACCAR-BUS-007',
    active: true
  });

  // 3a. Create per-vehicle, per-device, and school-bus tracking subscriptions (all separately identifiable)
  const subVehicle = payg.createVehicleTrackingSubscription({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    vehicleId: 'VEH-001',
    trackingDeviceId: 'TRACCAR-DEV-001',
    serviceModel: 'per_vehicle_monthly',
    provider: 'traccar',
    serviceStartDate: '2026-06-01'
  });
  const subDevice = payg.createVehicleTrackingSubscription({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    vehicleId: 'VEH-001',
    trackingDeviceId: 'TRACCAR-DEV-001',
    serviceModel: 'per_device_monthly',
    provider: 'traccar',
    serviceStartDate: '2026-06-01'
  });
  const subBus = payg.createVehicleTrackingSubscription({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    vehicleId: 'BUS-007',
    trackingDeviceId: 'TRACCAR-BUS-007',
    serviceModel: 'school_bus_tracking',
    provider: 'traccar',
    serviceStartDate: '2026-06-01'
  });

  // 3b. Run billing cycle with individual obligation for restoration testing
  const run1 = payg.billVehicleTrackingCycle('2026-06-01', {
    tenantId: 'tenant-alpha',
    emitIndividualObligation: true
  });
  assert.equal(run1.periodsCreated.length, 3);
  assert.equal(run1.periodsCreated.find(p => p.trackingSubscriptionId === subVehicle.id)!.amountMinor, 913_750); // 850,000 + 7.5% VAT
  assert.equal(run1.periodsCreated.find(p => p.trackingSubscriptionId === subDevice.id)!.amountMinor, 806_250); // 750,000 + 7.5% VAT
  assert.equal(run1.periodsCreated.find(p => p.trackingSubscriptionId === subBus.id)!.amountMinor, 1_290_000); // 1,200,000 + 7.5% VAT

  // 3c. Duplicate billing prevention for same billing period
  const runDup = payg.billVehicleTrackingCycle('2026-06-01', { tenantId: 'tenant-alpha' });
  assert.equal(runDup.periodsCreated.length, 0);

  // 3d. Failed renewal -> enters grace period, NEVER immediately suspended!
  const failed = payg.recordTrackingPaymentFailure({
    tenantId: 'tenant-alpha',
    trackingSubscriptionId: subBus.id,
    reason: 'Card authorization timed out',
    occurredAt: '2026-06-02'
  });
  assert.equal(failed.immediatelySuspended, false);
  assert.equal(failed.subscription.subscriptionStatus, 'grace_period');
  assert.equal(failed.subscription.providerServiceStatus, 'active');

  // Within grace period (2026-06-08) -> NOT suspended yet
  const midGrace = payg.evaluateTrackingGraceAndSuspension('2026-06-08');
  assert.equal(midGrace.suspendedSubscriptionIds.length, 0);

  // After grace period expires (2026-06-15) -> suspended, preserving config & historical GPS data
  const afterGrace = payg.evaluateTrackingGraceAndSuspension('2026-06-15');
  assert.deepEqual(afterGrace.suspendedSubscriptionIds, [subBus.id]);
  const suspendedBus = payg.getTrackingSubscriptionById(subBus.id)!;
  assert.equal(suspendedBus.subscriptionStatus, 'suspended');
  assert.equal(suspendedBus.providerServiceStatus, 'suspended_non_payment');
  assert.equal(suspendedBus.vehicleConfigPreserved, true);
  assert.equal(suspendedBus.historicalGpsDataPreserved, true);

  // Restoration blocked until verified payment settlement
  const busObligationId = run1.periodsCreated.find(p => p.trackingSubscriptionId === subBus.id)!.obligationId!;
  assert.throws(
    () =>
      payg.restoreTrackingServiceOnSettlement({
        tenantId: 'tenant-alpha',
        trackingSubscriptionId: subBus.id,
        obligationId: busObligationId
      }),
    /verified payment settlement/i
  );

  // Settle obligation via central BillingRemediationEngine -> restore tracking service!
  const init = await central.initializePayment({
    tenantId: 'tenant-alpha',
    obligationId: busObligationId,
    provider: 'paystack',
    customerEmail: 'transport@kingsacademy.sch.ng',
    idempotencyKey: 'bus-restore-pay-001',
    callbackUrl: 'https://app.curriculumserver.ng/return'
  });
  await central.verifyAndSettlePayment({ tenantId: 'tenant-alpha', reference: init.transaction.reference });

  const restored = payg.restoreTrackingServiceOnSettlement({
    tenantId: 'tenant-alpha',
    trackingSubscriptionId: subBus.id,
    obligationId: busObligationId
  });
  assert.equal(restored.subscriptionStatus, 'active');
  assert.equal(restored.providerServiceStatus, 'active');

  // 3e. Subscription cancellation preserves vehicle config & historical GPS data
  const cancelled = payg.cancelVehicleTrackingSubscription({
    tenantId: 'tenant-alpha',
    trackingSubscriptionId: subDevice.id,
    reason: 'Switched to per-vehicle plan only'
  });
  assert.equal(cancelled.subscriptionStatus, 'cancelled');
  assert.equal(cancelled.vehicleConfigPreserved, true);
  assert.equal(cancelled.historicalGpsDataPreserved, true);
});

// =============================================================================
// 4. CONSOLIDATED PAYG INVOICING, ALLOWANCES, CURRENCY SEPARATION, PARTIAL PAYMENT,
//    REFUND/REVERSAL, WHOLESALE COST REDACTION & SCHEDULED JOB RECOVERY (11+ SCENARIOS)
// =============================================================================

test('Consolidated Invoicing: Multi-service, multi-provider, allowances/overage, currency separation, partial payments, refunds & redaction', async () => {
  const { central, payg } = createHarness();

  // Separate software acquisition exists alongside PAYG — must NEVER be mixed into PAYG invoice!
  central.createOneTimeSoftwareAcquisition({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    schoolName: 'Kings Academy',
    packageName: 'Perpetual Core Suite',
    suitesPurchased: ['administration'],
    basePriceMinor: 500_000_000,
    createdBy: 'sales@curriculumserver.ng'
  });

  // Multi-service & multi-provider consumption in 2026-08 (NGN)
  // 1. SMS (termii): 50 * 600 = 30,000 subtotal
  payg.ingestSmsUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'termii',
    providerMessageRef: 'aug-sms-1',
    sourceRecordRef: 'ob-aug-sms-1',
    destinationCategory: 'local_ng',
    messageUnits: 50,
    deliveryStatus: 'delivered',
    usageTimestamp: '2026-08-05T10:00:00.000Z'
  });
  // 2. WhatsApp (meta_whatsapp): 10 * 1800 = 18,000 subtotal
  payg.ingestWhatsAppUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'meta_whatsapp',
    providerMessageRef: 'aug-wa-1',
    sourceRecordRef: 'ob-aug-wa-1',
    billingCategory: 'utility',
    providerBillingClassification: 'utility',
    conversationsCount: 10,
    deliveryStatus: 'delivered',
    usageTimestamp: '2026-08-06T10:00:00.000Z'
  });
  // 3. AI Consumption (vertex_ai): 500 included monthly allowance + 100 overage @ 2500 = 250,000 subtotal
  const ai1 = payg.recordConsumptionEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    serviceCategory: 'ai_consumption',
    serviceProvider: 'vertex_ai',
    resourceId: 'gemini-lesson-gen',
    providerEventId: 'ai-evt-1',
    sourceRecordRef: 'ai-log-1',
    usageTimestamp: '2026-08-07T10:00:00.000Z',
    quantity: 400,
    currency: 'NGN',
    verificationStatus: 'verified'
  });
  assert.equal(ai1.event.includedAllowanceApplied, 400);
  assert.equal(ai1.event.billableQuantity, 0);
  assert.equal(ai1.event.calculatedTotalMinor, 0);

  const ai2 = payg.recordConsumptionEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    serviceCategory: 'ai_consumption',
    serviceProvider: 'vertex_ai',
    resourceId: 'gemini-lesson-gen',
    providerEventId: 'ai-evt-2',
    sourceRecordRef: 'ai-log-2',
    usageTimestamp: '2026-08-08T10:00:00.000Z',
    quantity: 200, // 100 remaining allowance + 100 billable overage
    currency: 'NGN',
    verificationStatus: 'verified'
  });
  assert.equal(ai2.event.includedAllowanceApplied, 100);
  assert.equal(ai2.event.billableQuantity, 100);
  assert.equal(ai2.event.customerSubtotalMinor, 250_000);

  // 4. Vehicle Tracking (traccar): 1 vehicle/month = 850,000 subtotal
  payg.createVehicleTrackingSubscription({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    vehicleId: 'VEH-AUG-1',
    trackingDeviceId: 'DEV-AUG-1',
    serviceModel: 'per_vehicle_monthly',
    provider: 'traccar',
    serviceStartDate: '2026-08-01'
  });
  payg.billVehicleTrackingCycle('2026-08-01', { tenantId: 'tenant-alpha' });

  // 5. USD International SMS (twilio): 20 * 12 cents = 240 cents ($2.40) -> MUST be on SEPARATE USD invoice!
  payg.ingestSmsUsageEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    provider: 'twilio',
    providerMessageRef: 'aug-intl-sms-1',
    sourceRecordRef: 'ob-aug-intl-1',
    destinationCategory: 'international',
    messageUnits: 20,
    deliveryStatus: 'delivered',
    currency: 'USD',
    usageTimestamp: '2026-08-09T10:00:00.000Z'
  });

  // 6. Unverified consumption event -> MUST NEVER be charged!
  const unverified = payg.recordConsumptionEvent({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    serviceCategory: 'cloud_storage',
    serviceProvider: 'gcs',
    resourceId: 'bucket-1',
    providerEventId: 'gcs-unverified-1',
    sourceRecordRef: 'gcs-1',
    usageTimestamp: '2026-08-10T10:00:00.000Z',
    quantity: 100,
    currency: 'NGN',
    verificationStatus: 'unverified'
  });
  assert.equal(unverified.event.billingStatus, 'non_billable');
  assert.equal(unverified.event.calculatedTotalMinor, 0);

  // Run monthly consolidated invoicing scheduled job -> generates 1 NGN invoice + 1 USD invoice (strict currency separation!)
  const monthlyJob = await payg.runScheduledJob({
    jobType: 'monthly_consolidated_invoicing',
    asOfDate: '2026-08-31',
    billingPeriod: '2026-08',
    tenantId: 'tenant-alpha'
  });
  assert.equal(monthlyJob.job.status, 'completed');
  assert.equal(monthlyJob.job.chargesGenerated, 2); // 1 NGN + 1 USD

  // Re-running consolidated invoice for 2026-08 NGN returns existing invoice (duplicate invoice prevention!)
  const ngnConsolidated = payg.generateConsolidatedPaygInvoice({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    billingPeriod: '2026-08',
    currency: 'NGN'
  });
  assert.equal(ngnConsolidated.reusedExisting, true);
  assert.equal(ngnConsolidated.currency, 'NGN');
  // Expected NGN subtotal: 30,000 (SMS) + 18,000 (WA) + 250,000 (AI overage) + 850,000 (Tracking) = 1,148,000
  // VAT 7.5% = 86,100 -> Total = 1,234,100 kobo
  assert.equal(ngnConsolidated.invoice.calculationSnapshot.subtotalMinor, 1_148_000);
  assert.equal(ngnConsolidated.invoice.calculationSnapshot.vatMinor, 86_100);
  assert.equal(ngnConsolidated.invoice.amountMinor, 1_234_100);
  assert.equal(ngnConsolidated.serviceBreakdown.length, 4);

  const usdConsolidated = payg.generateConsolidatedPaygInvoice({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    billingPeriod: '2026-08',
    currency: 'USD'
  });
  assert.equal(usdConsolidated.reusedExisting, true);
  assert.equal(usdConsolidated.currency, 'USD');
  assert.equal(usdConsolidated.invoice.amountMinor, 240); // Zero-rated USD

  // Partial payment #1 on consolidated NGN invoice (500,000 kobo)
  const part1 = await central.initializePayment({
    tenantId: 'tenant-alpha',
    obligationId: ngnConsolidated.obligation.id,
    provider: 'paystack',
    customerEmail: 'bursar@kingsacademy.sch.ng',
    idempotencyKey: 'payg-part-1',
    callbackUrl: 'https://app.curriculumserver.ng/return',
    partialPaymentAmountMinor: 500_000
  });
  const settle1 = await central.verifyAndSettlePayment({
    tenantId: 'tenant-alpha',
    reference: part1.transaction.reference
  });
  assert.equal(settle1.status, 'settled');
  assert.equal(central.getObligationById(ngnConsolidated.obligation.id)!.status, 'partially_paid');
  assert.equal(central.getObligationById(ngnConsolidated.obligation.id)!.outstandingMinor, 734_100);

  // Partial payment #2 settles remaining 734,100 kobo
  const part2 = await central.initializePayment({
    tenantId: 'tenant-alpha',
    obligationId: ngnConsolidated.obligation.id,
    provider: 'flutterwave',
    customerEmail: 'bursar@kingsacademy.sch.ng',
    idempotencyKey: 'payg-part-2',
    callbackUrl: 'https://app.curriculumserver.ng/return'
  });
  const settle2 = await central.verifyAndSettlePayment({
    tenantId: 'tenant-alpha',
    reference: part2.transaction.reference
  });
  assert.equal(settle2.status, 'settled');
  assert.equal(central.getObligationById(ngnConsolidated.obligation.id)!.status, 'paid');

  // Sync settled events via billing_reconciliation job
  const syncRes = payg.syncSettledConsolidatedInvoice(ngnConsolidated.invoice.id);
  assert.equal(syncRes.updatedEventsCount, 5); // 1 SMS + 1 WA + 2 AI + 1 Tracking

  // Refund & append-only consumption reversal (original record NEVER deleted!)
  const refundRes = await central.processRefund({
    tenantId: 'tenant-alpha',
    reference: part1.transaction.reference,
    amountMinor: 100_000,
    reason: 'Approved SMS delivery dispute credit',
    idempotencyKey: 'payg-refund-001',
    authorizedBy: 'finance@curriculumserver.ng',
    isPlatformAdmin: true
  });
  assert.equal(refundRes.refund.status, 'succeeded');

  const rev = payg.reverseConsumptionEvent({
    tenantId: 'tenant-alpha',
    originalEventId: ai2.event.id,
    reason: 'Corrected duplicate AI token batch',
    actorId: 'finance@curriculumserver.ng',
    isPlatformAdmin: true
  });
  assert.equal(rev.originalEvent.billingStatus, 'reversed');
  assert.equal(rev.reversalEvent.isReversal, true);
  assert.equal(rev.reversalEvent.calculatedTotalMinor, -rev.originalEvent.calculatedTotalMinor);

  // Financial reconciliation by currency (NGN and USD kept completely separate!)
  const recon = payg.getFinancialReconciliationByCurrency();
  assert.ok(recon.NGN && recon.USD);
  assert.equal(recon.NGN.settledPaymentsMinor, 1_234_100);
  assert.equal(recon.NGN.refundedMinor, 100_000);
  assert.equal(recon.NGN.netSettledMinor, 1_134_100);
  assert.ok(recon.NGN.providerWholesaleCostMinor > 0);
  assert.equal(recon.USD.invoicedMinor, 240);

  // Customer Billing Portal: strictly redacts ALL wholesale provider costs & prevents cross-tenant reads!
  const customerDashboard = payg.getCustomerPaygDashboard('tenant-alpha', 'tenant-alpha', false);
  const serializedCustomer = JSON.stringify(customerDashboard);
  assert.equal(serializedCustomer.includes('providerCostMinor'), false);
  assert.equal(serializedCustomer.includes('providerUnitCostMinor'), false);
  assert.equal(serializedCustomer.includes('providerTotalCostMinor'), false);
  assert.equal(serializedCustomer.includes('providerRenewalCostMinor'), false);
  assert.equal(customerDashboard.separatedObligations.softwareAcquisitionsAndLtoCount, 1);
  assert.equal(customerDashboard.separatedObligations.paygServicesCount, 2);

  assert.throws(
    () => payg.getCustomerPaygDashboard('tenant-alpha', 'tenant-beta', false),
    /prohibited|CROSS_TENANT/i
  );
});

test('Scheduled Jobs: Failed jobs are explicitly recorded (never silently discarded) and recover idempotently', async () => {
  const { payg } = createHarness();

  const failedRun = await payg.runScheduledJob({
    jobType: 'billing_reconciliation',
    asOfDate: '2026-09-01',
    simulateFailureMessage: 'Transient PostgreSQL connection reset'
  });
  assert.equal(failedRun.job.status, 'failed');
  assert.match(failedRun.job.failureReason || '', /Transient PostgreSQL/);

  // Recover the failed job -> succeeds without creating duplicate job records
  const recovered = await payg.recoverFailedJob(failedRun.job.id);
  assert.equal(recovered.job.id, failedRun.job.id);
  assert.equal(recovered.job.attemptCount, 2);
  assert.ok(recovered.job.status === 'completed' || recovered.job.status === 'recovered');

  // Re-running completed job for same key deduplicates cleanly
  const repeat = await payg.runScheduledJob({
    jobType: 'billing_reconciliation',
    asOfDate: '2026-09-01'
  });
  assert.equal(repeat.deduplicated, true);
});
