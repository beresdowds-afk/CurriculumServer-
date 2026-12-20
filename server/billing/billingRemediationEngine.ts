import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from '../security/durablePersistenceGuard';
import type { DatabasePool } from '../db/postgres';
import {
  DurableEngineStateRepository,
  type DurableStateScopeOptions
} from '../db/durableEngineStateRepository';
import {
  createPaymentReference,
  evaluateLivePaymentReadiness,
  initializeProviderPayment,
  normalizeProviderWebhook,
  ProviderIntegrationError,
  refundProviderPayment,
  verifyProviderPayment,
  verifyProviderRefundStatus,
  verifyProviderWebhookSignature,
  type BillingPaymentProvider,
  type LivePaymentReadinessReport,
  type PaymentInitialization,
  type ProviderCheckout,
  type ProviderRefundResult,
  type VerifiedProviderPayment,
  type VerifiedWebhook
} from '../billingPaymentsProviders';

export type BillingObligationCategory =
  | 'software_acquisition'
  | 'lease_to_own'
  | 'subscription'
  | 'continuous_service';

export type AcquisitionActivationStatus =
  | 'inactive'
  | 'trial_active'
  | 'active'
  | 'suspended'
  | 'revoked';

export type AcquisitionOwnershipStatus =
  | 'unpaid'
  | 'pending_settlement'
  | 'lease_equity_accruing'
  | 'ownership_transferred';

export type SubscriptionInterval =
  | 'monthly'
  | 'annual'
  | 'three_academic_terms'
  | 'monthly_instalments_4_per_term'
  | 'custom_contract';

export type ContinuousServiceKind =
  | 'sms'
  | 'whatsapp'
  | 'ai_tokens'
  | 'domain_registration'
  | 'domain_renewal'
  | 'vehicle_tracking'
  | 'cloud_storage';

export interface BillingLineItem {
  id: string;
  description: string;
  category: BillingObligationCategory | 'discount' | 'vat_tax' | 'proration_credit' | 'proration_charge';
  serviceCategory?: string;
  unit?: string;
  billingPeriod?: string;
  sourceReference?: string;
  currency?: string;
  taxMinor?: number;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
}

export interface BillingCalculationSnapshot {
  subtotalMinor: number;
  discountMinor: number;
  prorationCreditMinor: number;
  taxableBaseMinor: number;
  vatRateBps: number;
  vatMinor: number;
  totalMinor: number;
  currency: string;
  calculatedAt: string;
  formulaVersion: string;
}

export interface PaymentObligationRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  obligationCategory: BillingObligationCategory;
  purpose: string;
  acquisitionId?: string;
  subscriptionId?: string;
  installmentId?: string;
  continuousServiceId?: string;
  entitlementId?: string;
  onboardingApplicationId?: string;
  customerId?: string;
  commercialSnapshotHash?: string;
  billingPeriodKey?: string;
  amountMinor: number;
  amountPaidMinor: number;
  outstandingMinor: number;
  currency: string;
  status: 'open' | 'partially_paid' | 'paid' | 'overdue' | 'cancelled' | 'refunded';
  dueAt: string;
  calculationSnapshot: BillingCalculationSnapshot;
  createdAt: string;
  updatedAt: string;
}

export interface BillingInvoiceRecord {
  id: string;
  invoiceNumber: string;
  tenantId: string;
  schoolId: string;
  obligationId: string;
  obligationCategory: BillingObligationCategory;
  acquisitionId?: string;
  subscriptionId?: string;
  installmentId?: string;
  continuousServiceId?: string;
  entitlementId?: string;
  onboardingApplicationId?: string;
  customerId?: string;
  commercialSnapshotHash?: string;
  billingPeriodKey?: string;
  description: string;
  amountMinor: number;
  amountPaidMinor: number;
  currency: string;
  status: 'open' | 'partially_paid' | 'paid' | 'overdue' | 'void' | 'refunded';
  lineItems: BillingLineItem[];
  calculationSnapshot: BillingCalculationSnapshot;
  issuedAt: string;
  dueAt: string;
  reconciledAt?: string;
  consolidatedPayg?: boolean;
  exchangeRateSource?: string;
}

export interface PaymentTransactionRecord {
  id: string;
  tenantId: string;
  obligationId: string;
  invoiceId: string;
  provider: BillingPaymentProvider;
  reference: string;
  providerTransactionId?: string;
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  status: 'pending' | 'settled' | 'failed' | 'partially_refunded' | 'refunded';
  checkoutUrl?: string;
  providerStatus?: string;
  failureCode?: string;
  auditReference: string;
  createdAt: string;
  updatedAt: string;
  settledAt?: string;
}

export interface SettlementRecord {
  id: string;
  tenantId: string;
  transactionId: string;
  providerSettlementId: string;
  amountMinor: number;
  currency: string;
  verificationSource: 'provider_api' | 'authenticated_webhook';
  verifiedAt: string;
  auditReference: string;
}

export interface ReceiptRecord {
  id: string;
  receiptNumber: string;
  tenantId: string;
  transactionId: string;
  invoiceId: string;
  invoiceNumber: string;
  obligationCategory: BillingObligationCategory;
  amountMinor: number;
  currency: string;
  provider: BillingPaymentProvider;
  providerReference: string;
  issuedAt: string;
  auditReference: string;
}

export interface RefundRecord {
  id: string;
  tenantId: string;
  transactionId: string;
  providerRefundId?: string;
  providerRefundStatus?: 'pending' | 'processing' | 'processed' | 'failed';
  amountMinor: number;
  currency: string;
  status: 'pending' | 'succeeded' | 'failed';
  reason: string;
  idempotencyKey: string;
  authorizedBy: string;
  auditReference: string;
  reversalApplied: boolean;
  createdAt: string;
  updatedAt: string;
  verifiedAt?: string;
}

export interface FinancialLedgerEntry {
  sequenceNumber: number;
  tenantId: string;
  transactionId: string;
  obligationCategory: BillingObligationCategory;
  entryType: 'payment' | 'refund';
  signedAmountMinor: number;
  amountMinor: number;
  currency: string;
  auditReference: string;
  createdAt: string;
}

export interface WebhookEventRecord {
  id: string;
  provider: BillingPaymentProvider;
  providerEventId: string;
  tenantId: string;
  transactionId: string;
  signatureVerified: boolean;
  payloadSha256: string;
  receivedAt: string;
  processedAt?: string;
  processingResult?: 'settled' | 'failed' | 'ignored' | 'rejected';
}

export interface BillingAuditEvent {
  sequenceNumber: number;
  auditReference: string;
  tenantId: string;
  actorId?: string;
  action: string;
  resourceId: string;
  correlationId: string;
  metadata?: Record<string, unknown>;
  previousHash: string;
  entryHash: string;
  createdAt: string;
}

export interface AcquisitionOwnershipRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  acquisitionId: string;
  invoiceId: string;
  settlementRecordId: string;
  transactionIds: string[];
  amountSettledMinor: number;
  currency: string;
  verifiedSettlementDate: string;
  ownershipStatus: 'ownership_transferred';
  licenceStatus: 'perpetual_active' | 'perpetual_on_premise_released';
  certificateNumber: string;
  escrowReleaseStatus: 'released_to_client' | 'not_applicable';
  auditReference: string;
  createdAt: string;
}

export interface LeaseToOwnInstallmentRecord {
  installmentId: string;
  tenantId: string;
  contractId: string;
  installmentNumber: number;
  dueDate: string;
  graceExpiresAt: string;
  amountDueMinor: number;
  amountPaidMinor: number;
  outstandingMinor: number;
  currency: string;
  status: 'scheduled' | 'invoiced' | 'partially_paid' | 'paid' | 'overdue' | 'settled_early' | 'waived' | 'cancelled';
  invoiceId?: string;
  obligationId?: string;
  transactionIds: string[];
  paidAt?: string;
  updatedAt: string;
}

export interface SoftwareAcquisitionRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  schoolName: string;
  acquisitionType: 'one_time_purchase' | 'lease_to_own';
  packageName: string;
  suitesPurchased: string[];
  currency: string;
  // Financial terms
  totalBuyoutPriceMinor: number;
  initialDepositMinor: number;
  discountMinor: number;
  vatRateBps: number;
  vatMinor: number;
  netPayableTotalMinor: number;
  amortizationPeriodMonths: number;
  monthlyInstallmentMinor: number;
  earlyBuyoutDiscountBps: number;
  gracePeriodDays: number;
  // Dates & Counts
  commencementDate: string;
  scheduledPaymentDates: string[];
  expectedOwnershipTransferDate: string;
  totalInstallmentsDue: number;
  installmentsPaidCount: number;
  // Authoritative Settlement & Equity Tracking (updated ONLY from verified settlements / refunds)
  verifiedAmountReceivedMinor: number;
  outstandingBalanceMinor: number;
  accumulatedEquityMinor: number;
  accumulatedEquityPercent: number;
  overpaidCreditMinor: number;
  // Strictly separated states
  contractStatus: 'pending_payment' | 'active' | 'in_grace' | 'defaulted' | 'completed_owned' | 'cancelled';
  activationStatus: AcquisitionActivationStatus;
  ownershipStatus: AcquisitionOwnershipStatus;
  escrowSourceCodeReleaseStatus: 'locked_in_escrow' | 'partial_escrow_audit' | 'released_to_client';
  perpetualCertificateId?: string;
  ownershipRecordId?: string;
  primaryObligationId?: string;
  primaryInvoiceId?: string;
  continuousServicesExcluded: true;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecurringSubscriptionRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  schoolName: string;
  planName: string;
  suites: string[];
  interval: SubscriptionInterval;
  customIntervalDays?: number;
  currency: string;
  recurringAmountMinor: number;
  vatRateBps: number;
  gracePeriodDays: number;
  autoRenew: boolean;
  status: 'pending_payment' | 'active' | 'grace_period' | 'suspended' | 'cancelled';
  commencementDate: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  nextBillingDate: string;
  graceExpiresAt?: string;
  suspendedAt?: string;
  cancelledAt?: string;
  reactivatedAt?: string;
  retryCount: number;
  lastPaymentFailureAt?: string;
  prorationCreditMinor: number;
  entitlementId?: string;
  onboardingApplicationId?: string;
  priceBookVersionCode?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentRetryAttemptRecord {
  id: string;
  tenantId: string;
  obligationId: string;
  invoiceId: string;
  subscriptionId?: string;
  attemptNumber: number;
  failureCategory: 'transient_provider_error' | 'insufficient_funds' | 'card_declined' | 'verification_timeout' | 'other';
  providerErrorCode?: string;
  nextRetryAt?: string;
  graceExpiresAt?: string;
  notificationSent: boolean;
  status: 'scheduled' | 'retrying' | 'recovered' | 'exhausted' | 'cancelled';
  createdAt: string;
  updatedAt: string;
}

export interface BillingNotificationRecord {
  id: string;
  tenantId: string;
  type:
    | 'payment_failed_retry_scheduled'
    | 'grace_period_entered'
    | 'subscription_suspended'
    | 'subscription_reactivated'
    | 'lease_installment_overdue'
    | 'ownership_transferred';
  recipientScope: 'school_admin' | 'platform_admin' | 'both';
  resourceId: string;
  message: string;
  createdAt: string;
}

export interface ContinuousServiceObligationRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  serviceKind: ContinuousServiceKind;
  description: string;
  status: 'active' | 'pending_renewal' | 'suspended';
  unitRateMinor: number;
  quantity: number;
  currency: string;
  renewalDate: string;
  createdAt: string;
}

export interface SubscriptionBillingRunSummary {
  runKey: string;
  asOfDate: string;
  subscriptionsEvaluated: number;
  invoicesGenerated: number;
  generatedInvoiceIds: string[];
  retriesProcessed: number;
  suspensionsApplied: number;
  executedAt: string;
}

export interface PaymentProviderGateway {
  initializePayment(provider: BillingPaymentProvider, input: PaymentInitialization): Promise<ProviderCheckout>;
  verifyPayment(
    provider: BillingPaymentProvider,
    reference: string,
    amountExpectedMinor: number,
    providerTransactionId?: string
  ): Promise<VerifiedProviderPayment>;
  verifyWebhookSignature(provider: BillingPaymentProvider, rawBody: Buffer, headers: IncomingHttpHeaders): boolean;
  normalizeWebhook(provider: BillingPaymentProvider, payload: unknown): VerifiedWebhook;
  refundPayment(
    provider: BillingPaymentProvider,
    providerTransactionId: string,
    amountMinor: number,
    currency: string,
    reason: string
  ): Promise<ProviderRefundResult>;
  verifyRefundStatus?(
    provider: 'paystack' | 'flutterwave',
    providerRefundId: string
  ): Promise<ProviderRefundResult>;
  evaluateReadiness(): LivePaymentReadinessReport;
}

export const defaultPaymentProviderGateway: PaymentProviderGateway = {
  initializePayment: (provider, input) => initializeProviderPayment(provider, input),
  verifyPayment: (provider, reference, amountExpectedMinor, providerTransactionId) =>
    verifyProviderPayment(provider, reference, amountExpectedMinor, providerTransactionId),
  verifyWebhookSignature: (provider, rawBody, headers) =>
    verifyProviderWebhookSignature(provider, rawBody, headers),
  normalizeWebhook: (provider, payload) => normalizeProviderWebhook(provider, payload),
  refundPayment: (provider, providerTransactionId, amountMinor, currency, reason) =>
    refundProviderPayment(provider, providerTransactionId, amountMinor, currency, reason),
  verifyRefundStatus: (provider, providerRefundId) =>
    verifyProviderRefundStatus(provider, providerRefundId, 'live'),
  evaluateReadiness: () => evaluateLivePaymentReadiness()
};

interface PersistedRemediationState {
  obligations: PaymentObligationRecord[];
  invoices: BillingInvoiceRecord[];
  transactions: PaymentTransactionRecord[];
  settlements: SettlementRecord[];
  receipts: ReceiptRecord[];
  refunds: RefundRecord[];
  ledger: FinancialLedgerEntry[];
  webhooks: WebhookEventRecord[];
  auditEvents: BillingAuditEvent[];
  acquisitions: SoftwareAcquisitionRecord[];
  leaseInstallments: LeaseToOwnInstallmentRecord[];
  ownershipRecords: AcquisitionOwnershipRecord[];
  subscriptions: RecurringSubscriptionRecord[];
  retryAttempts: PaymentRetryAttemptRecord[];
  notifications: BillingNotificationRecord[];
  continuousServices: ContinuousServiceObligationRecord[];
  billingRuns: SubscriptionBillingRunSummary[];
}

const DEFAULT_RETRY_SCHEDULE_DAYS = [1, 3, 7] as const;

function isoDateOnly(dateInput: string | Date): string {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : new Date(dateInput.getTime());
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid date value: ${String(dateInput)}`);
  }
  return d.toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${isoDateOnly(dateStr)}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonths(dateStr: string, months: number): string {
  const base = new Date(`${isoDateOnly(dateStr)}T00:00:00.000Z`);
  const day = base.getUTCDate();
  base.setUTCDate(1);
  base.setUTCMonth(base.getUTCMonth() + months);
  const lastDayOfTargetMonth = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  base.setUTCDate(Math.min(day, lastDayOfTargetMonth));
  return base.toISOString().slice(0, 10);
}

function daysBetween(startIso: string, endIso: string): number {
  const s = new Date(`${isoDateOnly(startIso)}T00:00:00.000Z`).getTime();
  const e = new Date(`${isoDateOnly(endIso)}T00:00:00.000Z`).getTime();
  return Math.max(0, Math.round((e - s) / 86_400_000));
}

function computeNextPeriodEnd(startDate: string, interval: SubscriptionInterval, customIntervalDays?: number): string {
  if (interval === 'monthly') return addMonths(startDate, 1);
  if (interval === 'annual') return addMonths(startDate, 12);
  if (interval === 'three_academic_terms') return addMonths(startDate, 4);
  if (interval === 'monthly_instalments_4_per_term') return addMonths(startDate, 1);
  return addDays(startDate, Math.max(7, customIntervalDays || 30));
}

function periodKeyForSubscription(periodStart: string, interval: SubscriptionInterval): string {
  const dateOnly = isoDateOnly(periodStart);
  if (interval === 'monthly' || interval === 'monthly_instalments_4_per_term') {
    return `${interval}:${dateOnly.slice(0, 7)}`;
  }
  if (interval === 'annual') {
    return `annual:${dateOnly.slice(0, 4)}`;
  }
  return `${interval}:${dateOnly}`;
}

function computeCalculationSnapshot(params: {
  subtotalMinor: number;
  discountMinor?: number;
  prorationCreditMinor?: number;
  vatRateBps?: number;
  currency?: string;
}): BillingCalculationSnapshot {
  const subtotalMinor = Math.max(0, Math.round(params.subtotalMinor));
  const discountMinor = Math.min(subtotalMinor, Math.max(0, Math.round(params.discountMinor || 0)));
  const afterDiscount = subtotalMinor - discountMinor;
  const prorationCreditMinor = Math.min(afterDiscount, Math.max(0, Math.round(params.prorationCreditMinor || 0)));
  const taxableBaseMinor = Math.max(0, afterDiscount - prorationCreditMinor);
  const vatRateBps = Math.max(0, Math.round(params.vatRateBps ?? 750)); // 7.5% standard Nigeria VAT
  const vatMinor = Math.round((taxableBaseMinor * vatRateBps) / 10_000);
  const totalMinor = taxableBaseMinor + vatMinor;
  return {
    subtotalMinor,
    discountMinor,
    prorationCreditMinor,
    taxableBaseMinor,
    vatRateBps,
    vatMinor,
    totalMinor,
    currency: (params.currency || 'NGN').trim().toUpperCase(),
    calculatedAt: new Date().toISOString(),
    formulaVersion: 'billing-remediation-v1'
  };
}

export class BillingRemediationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'BillingRemediationError';
  }
}

export class BillingRemediationEngine {
  private static readonly ENGINE_NAME = 'billing_remediation_engine';
  private static readonly STATE_KEY = 'ledger_snapshot';

  private state: PersistedRemediationState;
  private readonly persistencePath: string | null;
  private readonly gateway: PaymentProviderGateway;
  private postgresRepository: DurableEngineStateRepository | null = null;
  private pendingDurableWriteChain: Promise<void> = Promise.resolve();
  private lastDurableWriteError: Error | null = null;
  private stateVersion = 0;

  constructor(options?: {
    persistencePath?: string | null;
    gateway?: PaymentProviderGateway;
    pool?: DatabasePool;
  }) {
    this.persistencePath =
      options?.persistencePath === undefined
        ? path.join(process.cwd(), 'data', 'billing_remediation_ledger.json')
        : options.persistencePath;
    this.gateway = options?.gateway ?? defaultPaymentProviderGateway;
    if (options?.pool) {
      this.postgresRepository = new DurableEngineStateRepository(options.pool);
    }
    this.state = this.loadState();
  }

  public attachPostgresPool(pool: DatabasePool): void {
    this.postgresRepository = new DurableEngineStateRepository(pool);
    this.lastDurableWriteError = null;
  }

  public detachPostgresPool(): void {
    this.postgresRepository = null;
  }

  public getStorageMode(): 'postgresql' | 'file_local_dev' | 'memory_ephemeral' {
    if (this.postgresRepository) return 'postgresql';
    return this.persistencePath ? 'file_local_dev' : 'memory_ephemeral';
  }

  public getStateVersion(): number {
    return this.stateVersion;
  }

  public async hydrateFromPostgres(options?: DurableStateScopeOptions): Promise<boolean> {
    if (!this.postgresRepository) {
      throw new Error('BillingRemediationEngine PostgreSQL repository is not attached.');
    }
    const record = await this.postgresRepository.readState<Partial<PersistedRemediationState>>(
      BillingRemediationEngine.ENGINE_NAME,
      BillingRemediationEngine.STATE_KEY,
      options
    );
    if (!record || !record.payload) {
      return false;
    }
    this.state = { ...this.emptyState(), ...record.payload };
    this.stateVersion = record.version;
    return true;
  }

  public async persistToPostgresNow(
    options?: DurableStateScopeOptions & { expectedVersion?: number }
  ): Promise<number> {
    if (!this.postgresRepository) {
      throw new Error('BillingRemediationEngine PostgreSQL repository is not attached.');
    }
    const snapshot = JSON.parse(JSON.stringify(this.state)) as PersistedRemediationState;
    const saved = await this.postgresRepository.upsertSnapshot(
      BillingRemediationEngine.ENGINE_NAME,
      BillingRemediationEngine.STATE_KEY,
      snapshot,
      options
    );
    this.stateVersion = saved.version;
    return saved.version;
  }

  public async flushPendingDurableWrites(): Promise<void> {
    await this.pendingDurableWriteChain;
    if (this.lastDurableWriteError) {
      const err = this.lastDurableWriteError;
      this.lastDurableWriteError = null;
      throw err;
    }
  }

  private emptyState(): PersistedRemediationState {
    return {
      obligations: [],
      invoices: [],
      transactions: [],
      settlements: [],
      receipts: [],
      refunds: [],
      ledger: [],
      webhooks: [],
      auditEvents: [],
      acquisitions: [],
      leaseInstallments: [],
      ownershipRecords: [],
      subscriptions: [],
      retryAttempts: [],
      notifications: [],
      continuousServices: [],
      billingRuns: []
    };
  }

  private loadState(): PersistedRemediationState {
    if (this.postgresRepository || isProductionPersistenceMode() || !this.persistencePath) {
      return this.emptyState();
    }
    try {
      if (fs.existsSync(this.persistencePath)) {
        const raw = JSON.parse(fs.readFileSync(this.persistencePath, 'utf8'));
        return { ...this.emptyState(), ...raw };
      }
    } catch {
      // Fall back to clean state if file is unreadable
    }
    return this.emptyState();
  }

  private assertPersistenceWritable(): void {
    if (this.postgresRepository) return;
    if (!this.persistencePath) return;
    assertDurablePersistenceAllowed('BillingRemediationEngine', this.persistencePath);
  }

  private persistState(): void {
    if (this.postgresRepository) {
      const repo = this.postgresRepository;
      const snapshot = JSON.parse(JSON.stringify(this.state)) as PersistedRemediationState;
      this.pendingDurableWriteChain = this.pendingDurableWriteChain
        .then(async () => {
          const saved = await repo.upsertSnapshot(
            BillingRemediationEngine.ENGINE_NAME,
            BillingRemediationEngine.STATE_KEY,
            snapshot
          );
          this.stateVersion = saved.version;
        })
        .catch(err => {
          this.lastDurableWriteError = err instanceof Error ? err : new Error(String(err));
        });
      return;
    }

    if (!this.persistencePath) return;
    assertDurablePersistenceAllowed('BillingRemediationEngine', this.persistencePath);
    fs.mkdirSync(path.dirname(this.persistencePath), { recursive: true });
    fs.writeFileSync(this.persistencePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  private assertTenantOwnership(recordTenantId: string, requestingTenantId: string, isPlatformAdmin = false): void {
    if (!isPlatformAdmin && recordTenantId !== requestingTenantId) {
      throw new BillingRemediationError(
        'CROSS_TENANT_ACCESS_DENIED',
        'Access to another tenant billing record is strictly prohibited.',
        403
      );
    }
  }

  private writeAudit(input: {
    tenantId: string;
    actorId?: string;
    action: string;
    resourceId: string;
    correlationId?: string;
    metadata?: Record<string, unknown>;
  }): string {
    const previousHash =
      this.state.auditEvents.length > 0
        ? this.state.auditEvents[this.state.auditEvents.length - 1].entryHash
        : '0'.repeat(64);
    const auditReference = randomUUID();
    const correlationId = input.correlationId || randomUUID();
    const entryHash = createHash('sha256')
      .update(
        JSON.stringify({
          auditReference,
          tenantId: input.tenantId,
          actorId: input.actorId,
          action: input.action,
          resourceId: input.resourceId,
          correlationId,
          previousHash
        })
      )
      .digest('hex');

    const event: BillingAuditEvent = {
      sequenceNumber: this.state.auditEvents.length + 1,
      auditReference,
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: input.action,
      resourceId: input.resourceId,
      correlationId,
      metadata: input.metadata,
      previousHash,
      entryHash,
      createdAt: new Date().toISOString()
    };
    this.state.auditEvents.push(event);
    return auditReference;
  }

  private addNotification(input: Omit<BillingNotificationRecord, 'id' | 'createdAt'>): BillingNotificationRecord {
    const rec: BillingNotificationRecord = {
      id: randomUUID(),
      ...input,
      createdAt: new Date().toISOString()
    };
    this.state.notifications.push(rec);
    return rec;
  }

  private appendLedger(input: {
    tenantId: string;
    transactionId: string;
    obligationCategory: BillingObligationCategory;
    entryType: 'payment' | 'refund';
    amountMinor: number;
    currency: string;
    auditReference: string;
  }): FinancialLedgerEntry {
    const entry: FinancialLedgerEntry = {
      sequenceNumber: this.state.ledger.length + 1,
      tenantId: input.tenantId,
      transactionId: input.transactionId,
      obligationCategory: input.obligationCategory,
      entryType: input.entryType,
      signedAmountMinor: input.entryType === 'payment' ? input.amountMinor : -input.amountMinor,
      amountMinor: input.amountMinor,
      currency: input.currency,
      auditReference: input.auditReference,
      createdAt: new Date().toISOString()
    };
    this.state.ledger.push(entry);
    return entry;
  }

  private createObligationAndInvoice(params: {
    tenantId: string;
    schoolId: string;
    obligationCategory: BillingObligationCategory;
    purpose: string;
    acquisitionId?: string;
    subscriptionId?: string;
    installmentId?: string;
    continuousServiceId?: string;
    billingPeriodKey?: string;
    dueDate: string;
    lineItems: BillingLineItem[];
    snapshot: BillingCalculationSnapshot;
    actorId?: string;
  }): { obligation: PaymentObligationRecord; invoice: BillingInvoiceRecord } {
    if (params.subscriptionId && params.billingPeriodKey) {
      const existingInvoice = this.state.invoices.find(
        inv =>
          inv.tenantId === params.tenantId &&
          inv.subscriptionId === params.subscriptionId &&
          inv.billingPeriodKey === params.billingPeriodKey &&
          inv.status !== 'void'
      );
      if (existingInvoice) {
        const existingObligation = this.state.obligations.find(o => o.id === existingInvoice.obligationId)!;
        return { obligation: existingObligation, invoice: existingInvoice };
      }
    }

    const now = new Date().toISOString();
    const obligation: PaymentObligationRecord = {
      id: randomUUID(),
      tenantId: params.tenantId,
      schoolId: params.schoolId,
      obligationCategory: params.obligationCategory,
      purpose: params.purpose,
      acquisitionId: params.acquisitionId,
      subscriptionId: params.subscriptionId,
      installmentId: params.installmentId,
      continuousServiceId: params.continuousServiceId,
      billingPeriodKey: params.billingPeriodKey,
      amountMinor: params.snapshot.totalMinor,
      amountPaidMinor: 0,
      outstandingMinor: params.snapshot.totalMinor,
      currency: params.snapshot.currency,
      status: 'open',
      dueAt: `${isoDateOnly(params.dueDate)}T23:59:59.000Z`,
      calculationSnapshot: params.snapshot,
      createdAt: now,
      updatedAt: now
    };
    const invoice: BillingInvoiceRecord = {
      id: randomUUID(),
      invoiceNumber: `INV-${params.obligationCategory.slice(0, 3).toUpperCase()}-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`,
      tenantId: params.tenantId,
      schoolId: params.schoolId,
      obligationId: obligation.id,
      obligationCategory: params.obligationCategory,
      acquisitionId: params.acquisitionId,
      subscriptionId: params.subscriptionId,
      installmentId: params.installmentId,
      continuousServiceId: params.continuousServiceId,
      billingPeriodKey: params.billingPeriodKey,
      description: params.purpose,
      amountMinor: params.snapshot.totalMinor,
      amountPaidMinor: 0,
      currency: params.snapshot.currency,
      status: 'open',
      lineItems: params.lineItems.map(item => ({ ...item })),
      calculationSnapshot: params.snapshot,
      issuedAt: now,
      dueAt: obligation.dueAt
    };

    this.state.obligations.push(obligation);
    this.state.invoices.push(invoice);
    this.writeAudit({
      tenantId: params.tenantId,
      actorId: params.actorId,
      action: 'obligation_and_invoice_issued',
      resourceId: invoice.id,
      metadata: {
        obligationId: obligation.id,
        category: params.obligationCategory,
        amountMinor: obligation.amountMinor,
        currency: obligation.currency
      }
    });
    return { obligation, invoice };
  }

  // ===========================================================================
  // PHASE 2 — ONE-TIME SOFTWARE ACQUISITION ENGINE
  // ===========================================================================
  createOneTimeSoftwareAcquisition(input: {
    tenantId: string;
    schoolId: string;
    schoolName: string;
    packageName: string;
    suitesPurchased: string[];
    basePriceMinor: number;
    discountMinor?: number;
    vatRateBps?: number;
    currency?: string;
    dueDate?: string;
    createdBy: string;
  }): {
    acquisition: SoftwareAcquisitionRecord;
    obligation: PaymentObligationRecord;
    invoice: BillingInvoiceRecord;
  } {
    this.assertPersistenceWritable();
    if (!input.tenantId?.trim() || !input.schoolId?.trim() || !input.packageName?.trim()) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'tenantId, schoolId, and packageName are required.');
    }
    if (!Number.isSafeInteger(input.basePriceMinor) || input.basePriceMinor <= 0) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'basePriceMinor must be a positive minor integer.');
    }

    const currency = (input.currency || 'NGN').trim().toUpperCase();
    const snapshot = computeCalculationSnapshot({
      subtotalMinor: input.basePriceMinor,
      discountMinor: input.discountMinor ?? 0,
      vatRateBps: input.vatRateBps ?? 750,
      currency
    });
    const now = new Date().toISOString();
    const commencementDate = now.slice(0, 10);
    const dueDate = input.dueDate ? isoDateOnly(input.dueDate) : addDays(commencementDate, 14);
    const acquisitionId = randomUUID();

    const lineItems: BillingLineItem[] = [
      {
        id: randomUUID(),
        description: `One-Time Software Acquisition: ${input.packageName} (${input.suitesPurchased.join(', ')})`,
        category: 'software_acquisition',
        quantity: 1,
        unitPriceMinor: snapshot.subtotalMinor,
        lineTotalMinor: snapshot.subtotalMinor
      }
    ];
    if (snapshot.discountMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: 'Approved Commercial Acquisition Discount',
        category: 'discount',
        quantity: 1,
        unitPriceMinor: -snapshot.discountMinor,
        lineTotalMinor: -snapshot.discountMinor
      });
    }
    if (snapshot.vatMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: `Nigeria VAT (${(snapshot.vatRateBps / 100).toFixed(2)}%)`,
        category: 'vat_tax',
        quantity: 1,
        unitPriceMinor: snapshot.vatMinor,
        lineTotalMinor: snapshot.vatMinor
      });
    }

    const { obligation, invoice } = this.createObligationAndInvoice({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      obligationCategory: 'software_acquisition',
      purpose: `One-Time Software Acquisition — ${input.packageName}`,
      acquisitionId,
      dueDate,
      lineItems,
      snapshot,
      actorId: input.createdBy
    });

    const acquisition: SoftwareAcquisitionRecord = {
      id: acquisitionId,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolName: input.schoolName,
      acquisitionType: 'one_time_purchase',
      packageName: input.packageName,
      suitesPurchased: [...input.suitesPurchased],
      currency,
      totalBuyoutPriceMinor: snapshot.totalMinor,
      initialDepositMinor: 0,
      discountMinor: snapshot.discountMinor,
      vatRateBps: snapshot.vatRateBps,
      vatMinor: snapshot.vatMinor,
      netPayableTotalMinor: snapshot.totalMinor,
      amortizationPeriodMonths: 1,
      monthlyInstallmentMinor: snapshot.totalMinor,
      earlyBuyoutDiscountBps: 0,
      gracePeriodDays: 14,
      commencementDate,
      scheduledPaymentDates: [dueDate],
      expectedOwnershipTransferDate: dueDate,
      totalInstallmentsDue: 1,
      installmentsPaidCount: 0,
      verifiedAmountReceivedMinor: 0,
      outstandingBalanceMinor: snapshot.totalMinor,
      accumulatedEquityMinor: 0,
      accumulatedEquityPercent: 0,
      overpaidCreditMinor: 0,
      contractStatus: 'pending_payment',
      // Separate activation vs ownership states — never owned on creation
      activationStatus: 'inactive',
      ownershipStatus: 'unpaid',
      escrowSourceCodeReleaseStatus: 'locked_in_escrow',
      primaryObligationId: obligation.id,
      primaryInvoiceId: invoice.id,
      continuousServicesExcluded: true,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now
    };

    this.state.acquisitions.push(acquisition);
    this.writeAudit({
      tenantId: input.tenantId,
      actorId: input.createdBy,
      action: 'one_time_acquisition_created',
      resourceId: acquisition.id,
      metadata: { invoiceId: invoice.id, obligationId: obligation.id, totalMinor: snapshot.totalMinor }
    });
    this.persistState();

    return { acquisition, obligation, invoice };
  }

  /**
   * Explicitly handles browser return URL / client callback notifications.
   * NEVER transfers ownership or marks a payment settled without independent
   * provider API verification.
   */
  handleClientCheckoutReturn(input: {
    tenantId: string;
    reference: string;
    claimedStatus?: string;
    isPlatformAdmin?: boolean;
  }): {
    reference: string;
    transactionStatus: PaymentTransactionRecord['status'];
    ownershipTransferred: false;
    message: string;
  } {
    this.assertPersistenceWritable();
    const tx = this.state.transactions.find(t => t.reference === input.reference);
    if (!tx) {
      throw new BillingRemediationError('PAYMENT_NOT_FOUND', 'Payment reference was not found.', 404);
    }
    this.assertTenantOwnership(tx.tenantId, input.tenantId, input.isPlatformAdmin);
    this.writeAudit({
      tenantId: tx.tenantId,
      action: 'checkout_return_received_unverified',
      resourceId: tx.id,
      metadata: { reference: tx.reference, claimedStatus: input.claimedStatus ?? 'unknown' }
    });
    this.persistState();
    return {
      reference: tx.reference,
      transactionStatus: tx.status,
      ownershipTransferred: false,
      message: 'Checkout return recorded. Payment settlement and ownership transfer require server-side provider verification.'
    };
  }

  // ===========================================================================
  // PHASE 3 — LEASE-TO-OWN BILLING ENGINE
  // ===========================================================================
  createLeaseToOwnContract(input: {
    tenantId: string;
    schoolId: string;
    schoolName: string;
    packageName: string;
    suitesPurchased: string[];
    totalBuyoutPriceMinor: number;
    initialDepositMinor?: number;
    amortizationPeriodMonths: number;
    commencementDate?: string;
    earlyBuyoutDiscountBps?: number;
    gracePeriodDays?: number;
    vatRateBps?: number;
    currency?: string;
    createdBy: string;
  }): {
    contract: SoftwareAcquisitionRecord;
    installments: LeaseToOwnInstallmentRecord[];
    depositObligation?: PaymentObligationRecord;
    depositInvoice?: BillingInvoiceRecord;
  } {
    this.assertPersistenceWritable();
    if (!input.tenantId?.trim() || !input.schoolId?.trim() || !input.packageName?.trim()) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'tenantId, schoolId, and packageName are required.');
    }
    if (!Number.isSafeInteger(input.totalBuyoutPriceMinor) || input.totalBuyoutPriceMinor <= 0) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'totalBuyoutPriceMinor must be a positive minor integer.');
    }
    if (!Number.isSafeInteger(input.amortizationPeriodMonths) || input.amortizationPeriodMonths < 2 || input.amortizationPeriodMonths > 60) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'amortizationPeriodMonths must be between 2 and 60.');
    }
    const initialDepositMinor = Math.max(0, Math.round(input.initialDepositMinor || 0));
    if (initialDepositMinor >= input.totalBuyoutPriceMinor) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'initialDepositMinor must be less than totalBuyoutPriceMinor.');
    }

    const currency = (input.currency || 'NGN').trim().toUpperCase();
    const now = new Date().toISOString();
    const commencementDate = input.commencementDate ? isoDateOnly(input.commencementDate) : now.slice(0, 10);
    const gracePeriodDays = input.gracePeriodDays ?? 14;
    const earlyBuyoutDiscountBps = input.earlyBuyoutDiscountBps ?? 1000; // 10%
    const financedPrincipalMinor = input.totalBuyoutPriceMinor - initialDepositMinor;
    const baseMonthlyMinor = Math.floor(financedPrincipalMinor / input.amortizationPeriodMonths);

    const scheduledPaymentDates: string[] = [];
    for (let i = 1; i <= input.amortizationPeriodMonths; i++) {
      scheduledPaymentDates.push(addMonths(commencementDate, i));
    }
    const expectedOwnershipTransferDate = scheduledPaymentDates[scheduledPaymentDates.length - 1];

    const contract: SoftwareAcquisitionRecord = {
      id: randomUUID(),
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolName: input.schoolName,
      acquisitionType: 'lease_to_own',
      packageName: input.packageName,
      suitesPurchased: [...input.suitesPurchased],
      currency,
      totalBuyoutPriceMinor: input.totalBuyoutPriceMinor,
      initialDepositMinor,
      discountMinor: 0,
      vatRateBps: input.vatRateBps ?? 0,
      vatMinor: 0,
      netPayableTotalMinor: input.totalBuyoutPriceMinor,
      amortizationPeriodMonths: input.amortizationPeriodMonths,
      monthlyInstallmentMinor: baseMonthlyMinor,
      earlyBuyoutDiscountBps,
      gracePeriodDays,
      commencementDate,
      scheduledPaymentDates,
      expectedOwnershipTransferDate,
      totalInstallmentsDue: input.amortizationPeriodMonths,
      installmentsPaidCount: 0,
      verifiedAmountReceivedMinor: 0,
      outstandingBalanceMinor: input.totalBuyoutPriceMinor,
      accumulatedEquityMinor: 0,
      accumulatedEquityPercent: 0,
      overpaidCreditMinor: 0,
      contractStatus: 'pending_payment',
      activationStatus: 'inactive',
      ownershipStatus: 'lease_equity_accruing',
      escrowSourceCodeReleaseStatus: 'locked_in_escrow',
      continuousServicesExcluded: true,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now
    };

    this.state.acquisitions.push(contract);

    let depositObligation: PaymentObligationRecord | undefined;
    let depositInvoice: BillingInvoiceRecord | undefined;
    if (initialDepositMinor > 0) {
      const depSnapshot = computeCalculationSnapshot({
        subtotalMinor: initialDepositMinor,
        vatRateBps: 0,
        currency
      });
      const issued = this.createObligationAndInvoice({
        tenantId: input.tenantId,
        schoolId: input.schoolId,
        obligationCategory: 'lease_to_own',
        purpose: `Lease-to-Own Initial Deposit — ${input.packageName}`,
        acquisitionId: contract.id,
        dueDate: commencementDate,
        lineItems: [
          {
            id: randomUUID(),
            description: `Initial Deposit (${input.packageName})`,
            category: 'lease_to_own',
            quantity: 1,
            unitPriceMinor: initialDepositMinor,
            lineTotalMinor: initialDepositMinor
          }
        ],
        snapshot: depSnapshot,
        actorId: input.createdBy
      });
      depositObligation = issued.obligation;
      depositInvoice = issued.invoice;
      contract.primaryObligationId = depositObligation.id;
      contract.primaryInvoiceId = depositInvoice.id;
    }

    const installments = this.generateLeaseToOwnSchedule(input.tenantId, contract.id, true);

    this.writeAudit({
      tenantId: input.tenantId,
      actorId: input.createdBy,
      action: 'lease_to_own_contract_created',
      resourceId: contract.id,
      metadata: {
        totalBuyoutPriceMinor: contract.totalBuyoutPriceMinor,
        initialDepositMinor,
        amortizationPeriodMonths: contract.amortizationPeriodMonths,
        installmentsGenerated: installments.length
      }
    });
    this.persistState();

    return { contract, installments, depositObligation, depositInvoice };
  }

  /**
   * Idempotent automated instalment schedule generator.
   * Re-running for the same contract never creates duplicate instalments.
   */
  generateLeaseToOwnSchedule(
    tenantId: string,
    contractId: string,
    isPlatformAdmin = false
  ): LeaseToOwnInstallmentRecord[] {
    this.assertPersistenceWritable();
    const contract = this.state.acquisitions.find(a => a.id === contractId && a.acquisitionType === 'lease_to_own');
    if (!contract) {
      throw new BillingRemediationError('CONTRACT_NOT_FOUND', 'Lease-to-own contract not found.', 404);
    }
    this.assertTenantOwnership(contract.tenantId, tenantId, isPlatformAdmin);

    const existing = this.state.leaseInstallments
      .filter(i => i.tenantId === contract.tenantId && i.contractId === contract.id)
      .sort((a, b) => a.installmentNumber - b.installmentNumber);

    if (existing.length === contract.amortizationPeriodMonths) {
      return existing;
    }

    const financedPrincipalMinor = contract.totalBuyoutPriceMinor - contract.initialDepositMinor;
    const baseMonthlyMinor = Math.floor(financedPrincipalMinor / contract.amortizationPeriodMonths);
    const remainderMinor = financedPrincipalMinor - baseMonthlyMinor * contract.amortizationPeriodMonths;
    const now = new Date().toISOString();

    for (let num = 1; num <= contract.amortizationPeriodMonths; num++) {
      const alreadyExists = existing.some(i => i.installmentNumber === num);
      if (alreadyExists) continue;

      const dueDate = contract.scheduledPaymentDates[num - 1] || addMonths(contract.commencementDate, num);
      const amountDueMinor = num === contract.amortizationPeriodMonths ? baseMonthlyMinor + remainderMinor : baseMonthlyMinor;

      const inst: LeaseToOwnInstallmentRecord = {
        installmentId: randomUUID(),
        tenantId: contract.tenantId,
        contractId: contract.id,
        installmentNumber: num,
        dueDate,
        graceExpiresAt: addDays(dueDate, contract.gracePeriodDays),
        amountDueMinor,
        amountPaidMinor: 0,
        outstandingMinor: amountDueMinor,
        currency: contract.currency,
        status: 'scheduled',
        transactionIds: [],
        updatedAt: now
      };
      this.state.leaseInstallments.push(inst);
    }

    this.persistState();
    return this.state.leaseInstallments
      .filter(i => i.tenantId === contract.tenantId && i.contractId === contract.id)
      .sort((a, b) => a.installmentNumber - b.installmentNumber);
  }

  /**
   * Issues an authoritative invoice & payment obligation for a specific LTO instalment
   * (supports paying either full remaining instalment or a permitted partial amount).
   */
  issueLeaseInstallmentObligation(input: {
    tenantId: string;
    contractId: string;
    installmentNumber: number;
    requestedAmountMinor?: number;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): {
    installment: LeaseToOwnInstallmentRecord;
    obligation: PaymentObligationRecord;
    invoice: BillingInvoiceRecord;
  } {
    this.assertPersistenceWritable();
    const contract = this.state.acquisitions.find(a => a.id === input.contractId && a.acquisitionType === 'lease_to_own');
    if (!contract) {
      throw new BillingRemediationError('CONTRACT_NOT_FOUND', 'Lease-to-own contract not found.', 404);
    }
    this.assertTenantOwnership(contract.tenantId, input.tenantId, input.isPlatformAdmin);

    const inst = this.state.leaseInstallments.find(
      i => i.tenantId === contract.tenantId && i.contractId === contract.id && i.installmentNumber === input.installmentNumber
    );
    if (!inst) {
      throw new BillingRemediationError('INSTALLMENT_NOT_FOUND', 'Lease-to-own instalment not found.', 404);
    }
    if (inst.status === 'paid' || inst.status === 'settled_early') {
      throw new BillingRemediationError('INSTALLMENT_ALREADY_PAID', 'This lease instalment is already fully settled.', 409);
    }

    const amountMinor =
      input.requestedAmountMinor !== undefined
        ? Math.round(input.requestedAmountMinor)
        : inst.outstandingMinor;

    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'Payment amount must be a positive minor integer.');
    }

    const snapshot = computeCalculationSnapshot({
      subtotalMinor: amountMinor,
      vatRateBps: 0,
      currency: contract.currency
    });

    const { obligation, invoice } = this.createObligationAndInvoice({
      tenantId: contract.tenantId,
      schoolId: contract.schoolId,
      obligationCategory: 'lease_to_own',
      purpose: `Lease-to-Own Instalment #${inst.installmentNumber} of ${contract.amortizationPeriodMonths} — ${contract.packageName}`,
      acquisitionId: contract.id,
      installmentId: inst.installmentId,
      dueDate: inst.dueDate,
      lineItems: [
        {
          id: randomUUID(),
          description: `Lease-to-Own Instalment #${inst.installmentNumber} (${contract.packageName})`,
          category: 'lease_to_own',
          quantity: 1,
          unitPriceMinor: amountMinor,
          lineTotalMinor: amountMinor
        }
      ],
      snapshot,
      actorId: input.actorId
    });

    inst.invoiceId = invoice.id;
    inst.obligationId = obligation.id;
    if (inst.status === 'scheduled') {
      inst.status = 'invoiced';
    }
    inst.updatedAt = new Date().toISOString();
    this.persistState();

    return { installment: inst, obligation, invoice };
  }

  /**
   * Creates an authoritative Early Settlement obligation with configured early-buyout discount.
   */
  createEarlySettlementObligation(input: {
    tenantId: string;
    contractId: string;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): {
    contract: SoftwareAcquisitionRecord;
    discountMinor: number;
    earlySettlementAmountMinor: number;
    obligation: PaymentObligationRecord;
    invoice: BillingInvoiceRecord;
  } {
    this.assertPersistenceWritable();
    const contract = this.state.acquisitions.find(a => a.id === input.contractId && a.acquisitionType === 'lease_to_own');
    if (!contract) {
      throw new BillingRemediationError('CONTRACT_NOT_FOUND', 'Lease-to-own contract not found.', 404);
    }
    this.assertTenantOwnership(contract.tenantId, input.tenantId, input.isPlatformAdmin);
    if (contract.contractStatus === 'completed_owned' || contract.outstandingBalanceMinor <= 0) {
      throw new BillingRemediationError('ALREADY_OWNED', 'Contract buyout is already complete.', 409);
    }

    const discountMinor = Math.round((contract.outstandingBalanceMinor * contract.earlyBuyoutDiscountBps) / 10_000);
    const snapshot = computeCalculationSnapshot({
      subtotalMinor: contract.outstandingBalanceMinor,
      discountMinor,
      vatRateBps: 0,
      currency: contract.currency
    });

    const { obligation, invoice } = this.createObligationAndInvoice({
      tenantId: contract.tenantId,
      schoolId: contract.schoolId,
      obligationCategory: 'lease_to_own',
      purpose: `Lease-to-Own Early Buyout Settlement — ${contract.packageName}`,
      acquisitionId: contract.id,
      billingPeriodKey: `early_settlement:${contract.id}`,
      dueDate: addDays(new Date().toISOString().slice(0, 10), 7),
      lineItems: [
        {
          id: randomUUID(),
          description: `Remaining Lease-to-Own Principal Balance (${contract.packageName})`,
          category: 'lease_to_own',
          quantity: 1,
          unitPriceMinor: contract.outstandingBalanceMinor,
          lineTotalMinor: contract.outstandingBalanceMinor
        },
        ...(discountMinor > 0
          ? [
              {
                id: randomUUID(),
                description: `Early Buyout Incentive Discount (${(contract.earlyBuyoutDiscountBps / 100).toFixed(2)}%)`,
                category: 'discount' as const,
                quantity: 1,
                unitPriceMinor: -discountMinor,
                lineTotalMinor: -discountMinor
              }
            ]
          : [])
      ],
      snapshot,
      actorId: input.actorId
    });

    this.persistState();
    return {
      contract,
      discountMinor,
      earlySettlementAmountMinor: snapshot.totalMinor,
      obligation,
      invoice
    };
  }

  /**
   * Evaluates missed instalments & delinquency states as of a given date without corrupting equity.
   */
  evaluateLeaseDelinquencies(asOfDate: string): {
    overdueInstallments: LeaseToOwnInstallmentRecord[];
    contractsInGrace: string[];
    contractsDefaulted: string[];
  } {
    this.assertPersistenceWritable();
    const checkDate = isoDateOnly(asOfDate);
    const overdueInstallments: LeaseToOwnInstallmentRecord[] = [];
    const contractsInGrace: string[] = [];
    const contractsDefaulted: string[] = [];

    for (const contract of this.state.acquisitions.filter(a => a.acquisitionType === 'lease_to_own')) {
      if (contract.contractStatus === 'completed_owned' || contract.contractStatus === 'cancelled') continue;

      const installments = this.state.leaseInstallments.filter(
        i => i.tenantId === contract.tenantId && i.contractId === contract.id
      );
      let hasOverdueInGrace = false;
      let hasExpiredGrace = false;

      for (const inst of installments) {
        if (inst.status === 'paid' || inst.status === 'settled_early' || inst.status === 'waived' || inst.status === 'cancelled') {
          continue;
        }
        if (inst.dueDate < checkDate && inst.outstandingMinor > 0) {
          inst.status = 'overdue';
          inst.updatedAt = new Date().toISOString();
          overdueInstallments.push(inst);

          if (inst.graceExpiresAt < checkDate) {
            hasExpiredGrace = true;
          } else {
            hasOverdueInGrace = true;
          }
        }
      }

      if (hasExpiredGrace) {
        contract.contractStatus = 'defaulted';
        contract.activationStatus = 'suspended';
        contract.updatedAt = new Date().toISOString();
        contractsDefaulted.push(contract.id);
        this.addNotification({
          tenantId: contract.tenantId,
          type: 'lease_installment_overdue',
          recipientScope: 'both',
          resourceId: contract.id,
          message: `Lease-to-own contract ${contract.id} entered defaulted state after grace period expiry.`
        });
      } else if (hasOverdueInGrace) {
        contract.contractStatus = 'in_grace';
        contract.updatedAt = new Date().toISOString();
        contractsInGrace.push(contract.id);
        this.addNotification({
          tenantId: contract.tenantId,
          type: 'lease_installment_overdue',
          recipientScope: 'school_admin',
          resourceId: contract.id,
          message: `Lease-to-own instalment is overdue and currently inside the ${contract.gracePeriodDays}-day grace period.`
        });
      }
    }

    this.persistState();
    return { overdueInstallments, contractsInGrace, contractsDefaulted };
  }

  private recomputeAcquisitionEquityFromInstallments(
    contract: SoftwareAcquisitionRecord,
    settledTxIds: string[],
    latestInvoiceId: string,
    latestSettlementId: string,
    verifiedAt: string,
    isEarlySettlement: boolean,
    earlySettlementDiscountMinor: number
  ): AcquisitionOwnershipRecord | undefined {
    const installments = this.state.leaseInstallments
      .filter(i => i.tenantId === contract.tenantId && i.contractId === contract.id)
      .sort((a, b) => a.installmentNumber - b.installmentNumber);

    if (contract.acquisitionType === 'lease_to_own') {
      if (isEarlySettlement) {
        for (const inst of installments) {
          if (inst.status !== 'paid') {
            inst.status = 'settled_early';
            inst.outstandingMinor = 0;
            inst.paidAt = verifiedAt;
            inst.updatedAt = verifiedAt;
          }
        }
        contract.discountMinor += earlySettlementDiscountMinor;
        contract.netPayableTotalMinor = Math.max(0, contract.totalBuyoutPriceMinor - contract.discountMinor);
      }

      const paidCount = installments.filter(i => i.status === 'paid' || i.status === 'settled_early').length;
      contract.installmentsPaidCount = paidCount;

      const effectiveRequiredMinor = contract.netPayableTotalMinor;
      contract.outstandingBalanceMinor = Math.max(0, effectiveRequiredMinor - contract.verifiedAmountReceivedMinor);
      contract.overpaidCreditMinor = Math.max(0, contract.verifiedAmountReceivedMinor - effectiveRequiredMinor);

      // Equity represents verified principal + early buyout completion credit capped at buyout price
      contract.accumulatedEquityMinor =
        contract.outstandingBalanceMinor === 0
          ? contract.totalBuyoutPriceMinor
          : Math.min(contract.totalBuyoutPriceMinor, contract.verifiedAmountReceivedMinor);
      contract.accumulatedEquityPercent =
        contract.totalBuyoutPriceMinor > 0
          ? Math.min(100, Math.round((contract.accumulatedEquityMinor / contract.totalBuyoutPriceMinor) * 10000) / 100)
          : 0;

      if (contract.verifiedAmountReceivedMinor > 0 && contract.outstandingBalanceMinor > 0) {
        const hasOverdue = installments.some(i => i.status === 'overdue');
        contract.contractStatus = hasOverdue ? 'in_grace' : 'active';
        contract.activationStatus = 'active';
        contract.ownershipStatus = 'lease_equity_accruing';
        if (contract.accumulatedEquityPercent >= 50 && contract.escrowSourceCodeReleaseStatus === 'locked_in_escrow') {
          contract.escrowSourceCodeReleaseStatus = 'partial_escrow_audit';
        }
      } else if (contract.verifiedAmountReceivedMinor === 0) {
        contract.contractStatus = 'pending_payment';
        contract.activationStatus = 'inactive';
        contract.ownershipStatus = 'lease_equity_accruing';
      }
    } else {
      // One-Time Software Acquisition
      contract.outstandingBalanceMinor = Math.max(0, contract.netPayableTotalMinor - contract.verifiedAmountReceivedMinor);
      contract.overpaidCreditMinor = Math.max(0, contract.verifiedAmountReceivedMinor - contract.netPayableTotalMinor);
      contract.accumulatedEquityMinor = Math.min(contract.totalBuyoutPriceMinor, contract.verifiedAmountReceivedMinor);
      contract.accumulatedEquityPercent =
        contract.totalBuyoutPriceMinor > 0
          ? Math.min(100, Math.round((contract.accumulatedEquityMinor / contract.totalBuyoutPriceMinor) * 10000) / 100)
          : 0;

      if (contract.outstandingBalanceMinor > 0) {
        contract.contractStatus = 'pending_payment';
        contract.activationStatus = 'inactive';
        contract.ownershipStatus = contract.verifiedAmountReceivedMinor > 0 ? 'pending_settlement' : 'unpaid';
      }
    }

    // Ownership transfer ONLY when full buyout/acquisition is verified & reconciled
    if (contract.outstandingBalanceMinor === 0 && contract.verifiedAmountReceivedMinor >= contract.netPayableTotalMinor) {
      contract.contractStatus = 'completed_owned';
      contract.activationStatus = 'active';
      contract.ownershipStatus = 'ownership_transferred';
      contract.escrowSourceCodeReleaseStatus = 'released_to_client';
      contract.installmentsPaidCount = contract.totalInstallmentsDue;
      contract.updatedAt = verifiedAt;

      const existingOwnership = this.state.ownershipRecords.find(
        o => o.tenantId === contract.tenantId && o.acquisitionId === contract.id
      );
      if (existingOwnership) {
        return existingOwnership;
      }

      const certificateNumber = `CERT-CS-${contract.acquisitionType === 'lease_to_own' ? 'LTO' : 'ACQ'}-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
      const auditReference = this.writeAudit({
        tenantId: contract.tenantId,
        action: 'software_ownership_transferred',
        resourceId: contract.id,
        metadata: {
          certificateNumber,
          settlementRecordId: latestSettlementId,
          verifiedAmountReceivedMinor: contract.verifiedAmountReceivedMinor,
          continuousServicesPreserved: true
        }
      });

      const ownershipRecord: AcquisitionOwnershipRecord = {
        id: randomUUID(),
        tenantId: contract.tenantId,
        schoolId: contract.schoolId,
        acquisitionId: contract.id,
        invoiceId: latestInvoiceId,
        settlementRecordId: latestSettlementId,
        transactionIds: settledTxIds.length > 0 ? settledTxIds : [randomUUID()],
        amountSettledMinor: contract.verifiedAmountReceivedMinor,
        currency: contract.currency,
        verifiedSettlementDate: verifiedAt,
        ownershipStatus: 'ownership_transferred',
        licenceStatus: contract.acquisitionType === 'lease_to_own' ? 'perpetual_on_premise_released' : 'perpetual_active',
        certificateNumber,
        escrowReleaseStatus: 'released_to_client',
        auditReference,
        createdAt: verifiedAt
      };
      this.state.ownershipRecords.push(ownershipRecord);
      contract.perpetualCertificateId = certificateNumber;
      contract.ownershipRecordId = ownershipRecord.id;

      this.addNotification({
        tenantId: contract.tenantId,
        type: 'ownership_transferred',
        recipientScope: 'both',
        resourceId: contract.id,
        message: `Perpetual software ownership transferred for ${contract.schoolName} (${certificateNumber}). Separate continuous services remain active.`
      });

      return ownershipRecord;
    }

    contract.updatedAt = verifiedAt;
    return undefined;
  }

  private applyVerifiedPaymentToAcquisition(
    contract: SoftwareAcquisitionRecord,
    obligation: PaymentObligationRecord,
    invoice: BillingInvoiceRecord,
    tx: PaymentTransactionRecord,
    settlement: SettlementRecord
  ): AcquisitionOwnershipRecord | undefined {
    contract.verifiedAmountReceivedMinor += tx.amountMinor;
    const isEarlySettlement = Boolean(obligation.billingPeriodKey?.startsWith('early_settlement:'));
    const earlyDiscountMinor = isEarlySettlement ? obligation.calculationSnapshot.discountMinor : 0;

    if (contract.acquisitionType === 'lease_to_own' && !isEarlySettlement) {
      const installments = this.state.leaseInstallments
        .filter(i => i.tenantId === contract.tenantId && i.contractId === contract.id)
        .sort((a, b) => a.installmentNumber - b.installmentNumber);

      // If this payment is specifically for an instalment (or cascade from target instalment onward)
      let remainingToAllocate = tx.amountMinor;
      const isDepositPayment =
        !obligation.installmentId &&
        contract.initialDepositMinor > 0 &&
        obligation.id === contract.primaryObligationId;

      if (!isDepositPayment && installments.length > 0) {
        const startIdx = obligation.installmentId
          ? Math.max(0, installments.findIndex(i => i.installmentId === obligation.installmentId))
          : installments.findIndex(i => i.outstandingMinor > 0);

        if (startIdx >= 0) {
          for (let idx = startIdx; idx < installments.length && remainingToAllocate > 0; idx++) {
            const inst = installments[idx];
            if (inst.outstandingMinor <= 0) continue;
            const applied = Math.min(inst.outstandingMinor, remainingToAllocate);
            inst.amountPaidMinor += applied;
            inst.outstandingMinor -= applied;
            if (!inst.transactionIds.includes(tx.id)) {
              inst.transactionIds.push(tx.id);
            }
            if (inst.outstandingMinor === 0) {
              inst.status = 'paid';
              inst.paidAt = settlement.verifiedAt;
            } else {
              inst.status = 'partially_paid';
            }
            inst.updatedAt = settlement.verifiedAt;
            remainingToAllocate -= applied;
          }
        }
      }
    }

    const settledTxIds = this.state.transactions
      .filter(t => {
        const ob = this.state.obligations.find(o => o.id === t.obligationId);
        return ob?.acquisitionId === contract.id && (t.status === 'settled' || t.status === 'partially_refunded');
      })
      .map(t => t.id);

    return this.recomputeAcquisitionEquityFromInstallments(
      contract,
      settledTxIds,
      invoice.id,
      settlement.id,
      settlement.verifiedAt,
      isEarlySettlement,
      earlyDiscountMinor
    );
  }

  private reverseRefundFromAcquisition(
    contract: SoftwareAcquisitionRecord,
    tx: PaymentTransactionRecord,
    refundAmountMinor: number,
    reversedAt: string
  ): void {
    contract.verifiedAmountReceivedMinor = Math.max(0, contract.verifiedAmountReceivedMinor - refundAmountMinor);

    if (contract.acquisitionType === 'lease_to_own') {
      const installments = this.state.leaseInstallments
        .filter(i => i.tenantId === contract.tenantId && i.contractId === contract.id)
        .sort((a, b) => b.installmentNumber - a.installmentNumber); // Reverse most recently funded first

      let remainingToReverse = refundAmountMinor;
      for (const inst of installments) {
        if (remainingToReverse <= 0) break;
        if (inst.amountPaidMinor <= 0) continue;
        const deducted = Math.min(inst.amountPaidMinor, remainingToReverse);
        inst.amountPaidMinor -= deducted;
        inst.outstandingMinor += deducted;
        inst.paidAt = undefined;
        inst.status = inst.amountPaidMinor > 0 ? 'partially_paid' : 'invoiced';
        inst.updatedAt = reversedAt;
        remainingToReverse -= deducted;
      }

      const paidCount = installments.filter(i => i.status === 'paid' || i.status === 'settled_early').length;
      contract.installmentsPaidCount = paidCount;
    }

    contract.outstandingBalanceMinor = Math.max(0, contract.netPayableTotalMinor - contract.verifiedAmountReceivedMinor);
    contract.overpaidCreditMinor = Math.max(0, contract.verifiedAmountReceivedMinor - contract.netPayableTotalMinor);
    contract.accumulatedEquityMinor = Math.min(contract.totalBuyoutPriceMinor, contract.verifiedAmountReceivedMinor);
    contract.accumulatedEquityPercent =
      contract.totalBuyoutPriceMinor > 0
        ? Math.min(100, Math.round((contract.accumulatedEquityMinor / contract.totalBuyoutPriceMinor) * 10000) / 100)
        : 0;

    if (contract.outstandingBalanceMinor > 0) {
      contract.contractStatus = contract.verifiedAmountReceivedMinor > 0 ? 'active' : 'pending_payment';
      contract.ownershipStatus =
        contract.acquisitionType === 'lease_to_own' ? 'lease_equity_accruing' : 'pending_settlement';
      if (contract.acquisitionType === 'one_time_purchase' && contract.verifiedAmountReceivedMinor === 0) {
        contract.ownershipStatus = 'unpaid';
        contract.activationStatus = 'inactive';
      }
      if (contract.escrowSourceCodeReleaseStatus === 'released_to_client') {
        contract.escrowSourceCodeReleaseStatus = 'locked_in_escrow';
      }
    }
    contract.updatedAt = reversedAt;

    this.writeAudit({
      tenantId: contract.tenantId,
      action: 'acquisition_equity_reversed_from_refund',
      resourceId: contract.id,
      metadata: {
        transactionId: tx.id,
        refundAmountMinor,
        remainingVerifiedMinor: contract.verifiedAmountReceivedMinor,
        outstandingBalanceMinor: contract.outstandingBalanceMinor
      }
    });
  }

  // ===========================================================================
  // PHASE 4 — SUBSCRIPTION & RECURRING INVOICE ENGINE
  // ===========================================================================
  createSubscription(input: {
    tenantId: string;
    schoolId: string;
    schoolName: string;
    planName: string;
    suites: string[];
    interval: SubscriptionInterval;
    customIntervalDays?: number;
    recurringAmountMinor: number;
    vatRateBps?: number;
    gracePeriodDays?: number;
    autoRenew?: boolean;
    commencementDate?: string;
    currency?: string;
    createdBy: string;
  }): {
    subscription: RecurringSubscriptionRecord;
    obligation: PaymentObligationRecord;
    invoice: BillingInvoiceRecord;
  } {
    this.assertPersistenceWritable();
    if (!input.tenantId?.trim() || !input.schoolId?.trim() || !input.planName?.trim()) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'tenantId, schoolId, and planName are required.');
    }
    if (!Number.isSafeInteger(input.recurringAmountMinor) || input.recurringAmountMinor <= 0) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'recurringAmountMinor must be a positive minor integer.');
    }

    const now = new Date().toISOString();
    const commencementDate = input.commencementDate ? isoDateOnly(input.commencementDate) : now.slice(0, 10);
    const periodEnd = computeNextPeriodEnd(commencementDate, input.interval, input.customIntervalDays);
    const currency = (input.currency || 'NGN').trim().toUpperCase();
    const vatRateBps = input.vatRateBps ?? 750;
    const subscriptionId = randomUUID();

    const subscription: RecurringSubscriptionRecord = {
      id: subscriptionId,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolName: input.schoolName,
      planName: input.planName,
      suites: [...input.suites],
      interval: input.interval,
      customIntervalDays: input.customIntervalDays,
      currency,
      recurringAmountMinor: input.recurringAmountMinor,
      vatRateBps,
      gracePeriodDays: input.gracePeriodDays ?? 14,
      autoRenew: input.autoRenew ?? true,
      status: 'pending_payment',
      commencementDate,
      currentPeriodStart: commencementDate,
      currentPeriodEnd: periodEnd,
      nextBillingDate: periodEnd,
      retryCount: 0,
      prorationCreditMinor: 0,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now
    };
    this.state.subscriptions.push(subscription);

    const { obligation, invoice } = this.generateSubscriptionPeriodInvoice(subscription, commencementDate, input.createdBy);
    this.persistState();
    return { subscription, obligation, invoice };
  }

  private generateSubscriptionPeriodInvoice(
    subscription: RecurringSubscriptionRecord,
    periodStartDate: string,
    actorId?: string
  ): { obligation: PaymentObligationRecord; invoice: BillingInvoiceRecord; created: boolean } {
    const periodKey = periodKeyForSubscription(periodStartDate, subscription.interval);
    const existing = this.state.invoices.find(
      inv =>
        inv.tenantId === subscription.tenantId &&
        inv.subscriptionId === subscription.id &&
        inv.billingPeriodKey === periodKey &&
        inv.status !== 'void'
    );
    if (existing) {
      const existingOb = this.state.obligations.find(o => o.id === existing.obligationId)!;
      return { obligation: existingOb, invoice: existing, created: false };
    }

    const creditAppliedMinor = Math.min(subscription.prorationCreditMinor, subscription.recurringAmountMinor);
    const snapshot = computeCalculationSnapshot({
      subtotalMinor: subscription.recurringAmountMinor,
      prorationCreditMinor: creditAppliedMinor,
      vatRateBps: subscription.vatRateBps,
      currency: subscription.currency
    });
    if (creditAppliedMinor > 0) {
      subscription.prorationCreditMinor -= creditAppliedMinor;
    }

    const lineItems: BillingLineItem[] = [
      {
        id: randomUUID(),
        description: `${subscription.planName} (${subscription.interval}) — Period ${periodKey}`,
        category: 'subscription',
        quantity: 1,
        unitPriceMinor: subscription.recurringAmountMinor,
        lineTotalMinor: subscription.recurringAmountMinor
      }
    ];
    if (creditAppliedMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: 'Proration Credit Applied',
        category: 'proration_credit',
        quantity: 1,
        unitPriceMinor: -creditAppliedMinor,
        lineTotalMinor: -creditAppliedMinor
      });
    }
    if (snapshot.vatMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: `Nigeria VAT (${(snapshot.vatRateBps / 100).toFixed(2)}%)`,
        category: 'vat_tax',
        quantity: 1,
        unitPriceMinor: snapshot.vatMinor,
        lineTotalMinor: snapshot.vatMinor
      });
    }

    const issued = this.createObligationAndInvoice({
      tenantId: subscription.tenantId,
      schoolId: subscription.schoolId,
      obligationCategory: 'subscription',
      purpose: `Subscription Renewal (${subscription.planName} — ${periodKey})`,
      subscriptionId: subscription.id,
      billingPeriodKey: periodKey,
      dueDate: addDays(periodStartDate, 7),
      lineItems,
      snapshot,
      actorId
    });
    return { ...issued, created: true };
  }

  /**
   * Idempotent scheduled recurring billing job.
   * Re-running for the same billing period NEVER generates duplicate invoices.
   */
  runRecurringBillingCycle(asOfDate: string): SubscriptionBillingRunSummary {
    this.assertPersistenceWritable();
    const checkDate = isoDateOnly(asOfDate);
    const generatedInvoiceIds: string[] = [];
    let subscriptionsEvaluated = 0;
    let retriesProcessed = 0;
    let suspensionsApplied = 0;

    for (const sub of this.state.subscriptions) {
      if (sub.status === 'cancelled') continue;
      subscriptionsEvaluated++;

      // 1. Evaluate active subscriptions due for renewal
      if (sub.status === 'active' && sub.autoRenew && sub.nextBillingDate <= checkDate) {
        const periodStart = sub.nextBillingDate;
        const result = this.generateSubscriptionPeriodInvoice(sub, periodStart, 'system:recurring-billing-job');
        if (result.created) {
          generatedInvoiceIds.push(result.invoice.id);
          sub.currentPeriodStart = periodStart;
          sub.currentPeriodEnd = computeNextPeriodEnd(periodStart, sub.interval, sub.customIntervalDays);
          sub.nextBillingDate = sub.currentPeriodEnd;
          sub.updatedAt = new Date().toISOString();
        }
      }

      // 2. Process scheduled retries & grace period expirations
      if (sub.status === 'grace_period') {
        const pendingRetry = this.state.retryAttempts.find(
          r => r.subscriptionId === sub.id && r.status === 'scheduled' && r.nextRetryAt && isoDateOnly(r.nextRetryAt) <= checkDate
        );
        if (pendingRetry) {
          pendingRetry.status = 'retrying';
          pendingRetry.updatedAt = new Date().toISOString();
          retriesProcessed++;
        }

        if (sub.graceExpiresAt && isoDateOnly(sub.graceExpiresAt) < checkDate) {
          sub.status = 'suspended';
          sub.suspendedAt = new Date().toISOString();
          sub.updatedAt = sub.suspendedAt;
          suspensionsApplied++;
          for (const r of this.state.retryAttempts.filter(x => x.subscriptionId === sub.id && (x.status === 'scheduled' || x.status === 'retrying'))) {
            r.status = 'exhausted';
            r.updatedAt = sub.suspendedAt;
          }
          this.writeAudit({
            tenantId: sub.tenantId,
            action: 'subscription_suspended_after_grace_expiry',
            resourceId: sub.id,
            metadata: { asOfDate: checkDate, graceExpiresAt: sub.graceExpiresAt }
          });
          this.addNotification({
            tenantId: sub.tenantId,
            type: 'subscription_suspended',
            recipientScope: 'both',
            resourceId: sub.id,
            message: `Subscription ${sub.planName} suspended after grace period expired on ${sub.graceExpiresAt}.`
          });
        }
      }
    }

    const summary: SubscriptionBillingRunSummary = {
      runKey: `billing-run:${checkDate}:${randomUUID().slice(0, 8)}`,
      asOfDate: checkDate,
      subscriptionsEvaluated,
      invoicesGenerated: generatedInvoiceIds.length,
      generatedInvoiceIds,
      retriesProcessed,
      suspensionsApplied,
      executedAt: new Date().toISOString()
    };
    this.state.billingRuns.push(summary);
    this.persistState();
    return summary;
  }

  /**
   * Records a failed subscription payment, schedules retry, enters grace period,
   * and ensures transient provider failures NEVER immediately suspend the tenant.
   */
  recordSubscriptionPaymentFailure(input: {
    tenantId: string;
    subscriptionId: string;
    obligationId: string;
    failureCategory: PaymentRetryAttemptRecord['failureCategory'];
    providerErrorCode?: string;
    occurredAt?: string;
    isPlatformAdmin?: boolean;
  }): {
    subscription: RecurringSubscriptionRecord;
    retryAttempt: PaymentRetryAttemptRecord;
    immediatelySuspended: false;
  } {
    this.assertPersistenceWritable();
    const sub = this.state.subscriptions.find(s => s.id === input.subscriptionId);
    if (!sub) {
      throw new BillingRemediationError('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.', 404);
    }
    this.assertTenantOwnership(sub.tenantId, input.tenantId, input.isPlatformAdmin);

    const obligation = this.state.obligations.find(o => o.id === input.obligationId && o.tenantId === sub.tenantId);
    if (!obligation) {
      throw new BillingRemediationError('OBLIGATION_NOT_FOUND', 'Payment obligation not found.', 404);
    }
    const invoice = this.state.invoices.find(i => i.obligationId === obligation.id);

    const occurredIso = input.occurredAt || new Date().toISOString();
    const occurredDate = isoDateOnly(occurredIso);

    const existingAttempts = this.state.retryAttempts.filter(
      r => r.tenantId === sub.tenantId && r.obligationId === obligation.id
    );
    const attemptNumber = existingAttempts.length + 1;
    const retryDelayDays =
      DEFAULT_RETRY_SCHEDULE_DAYS[Math.min(attemptNumber - 1, DEFAULT_RETRY_SCHEDULE_DAYS.length - 1)];
    const nextRetryAt = `${addDays(occurredDate, retryDelayDays)}T09:00:00.000Z`;

    if (!sub.graceExpiresAt) {
      sub.graceExpiresAt = `${addDays(occurredDate, sub.gracePeriodDays)}T23:59:59.000Z`;
    }
    sub.status = 'grace_period';
    sub.retryCount = attemptNumber;
    sub.lastPaymentFailureAt = occurredIso;
    sub.updatedAt = occurredIso;
    obligation.status = 'overdue';
    obligation.updatedAt = occurredIso;
    if (invoice) invoice.status = 'overdue';

    const retryAttempt: PaymentRetryAttemptRecord = {
      id: randomUUID(),
      tenantId: sub.tenantId,
      obligationId: obligation.id,
      invoiceId: invoice?.id || '',
      subscriptionId: sub.id,
      attemptNumber,
      failureCategory: input.failureCategory,
      providerErrorCode: input.providerErrorCode,
      nextRetryAt,
      graceExpiresAt: sub.graceExpiresAt,
      notificationSent: true,
      status: 'scheduled',
      createdAt: occurredIso,
      updatedAt: occurredIso
    };
    this.state.retryAttempts.push(retryAttempt);

    this.addNotification({
      tenantId: sub.tenantId,
      type: 'payment_failed_retry_scheduled',
      recipientScope: 'both',
      resourceId: sub.id,
      message: `Subscription payment failed (${input.failureCategory}). Retry #${attemptNumber} scheduled for ${nextRetryAt}; grace period ends ${sub.graceExpiresAt}.`
    });
    this.writeAudit({
      tenantId: sub.tenantId,
      action: 'subscription_payment_failed_grace_entered',
      resourceId: sub.id,
      metadata: {
        obligationId: obligation.id,
        attemptNumber,
        failureCategory: input.failureCategory,
        graceExpiresAt: sub.graceExpiresAt
      }
    });
    this.persistState();

    return { subscription: sub, retryAttempt, immediatelySuspended: false };
  }

  /**
   * Upgrades or downgrades a subscription with deterministic day-based proration.
   */
  changeSubscriptionPlanWithProration(input: {
    tenantId: string;
    subscriptionId: string;
    newPlanName: string;
    newSuites: string[];
    newRecurringAmountMinor: number;
    effectiveDate: string;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): {
    subscription: RecurringSubscriptionRecord;
    prorationDeltaMinor: number;
    prorationInvoice?: BillingInvoiceRecord;
    prorationObligation?: PaymentObligationRecord;
  } {
    this.assertPersistenceWritable();
    const sub = this.state.subscriptions.find(s => s.id === input.subscriptionId);
    if (!sub) {
      throw new BillingRemediationError('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.', 404);
    }
    this.assertTenantOwnership(sub.tenantId, input.tenantId, input.isPlatformAdmin);
    if (sub.status === 'cancelled') {
      throw new BillingRemediationError('SUBSCRIPTION_CANCELLED', 'Cancelled subscriptions cannot be changed.', 409);
    }

    const totalDays = Math.max(1, daysBetween(sub.currentPeriodStart, sub.currentPeriodEnd));
    const remainingDays = Math.min(totalDays, Math.max(0, daysBetween(input.effectiveDate, sub.currentPeriodEnd)));
    const unusedOldMinor = Math.round((sub.recurringAmountMinor * remainingDays) / totalDays);
    const remainingNewMinor = Math.round((input.newRecurringAmountMinor * remainingDays) / totalDays);
    const prorationDeltaMinor = remainingNewMinor - unusedOldMinor;

    sub.planName = input.newPlanName;
    sub.suites = [...input.newSuites];
    sub.recurringAmountMinor = input.newRecurringAmountMinor;
    sub.updatedAt = new Date().toISOString();

    let prorationInvoice: BillingInvoiceRecord | undefined;
    let prorationObligation: PaymentObligationRecord | undefined;

    if (prorationDeltaMinor > 0) {
      const snapshot = computeCalculationSnapshot({
        subtotalMinor: prorationDeltaMinor,
        vatRateBps: sub.vatRateBps,
        currency: sub.currency
      });
      const issued = this.createObligationAndInvoice({
        tenantId: sub.tenantId,
        schoolId: sub.schoolId,
        obligationCategory: 'subscription',
        purpose: `Prorated Plan Upgrade to ${input.newPlanName} (${remainingDays}/${totalDays} days)`,
        subscriptionId: sub.id,
        billingPeriodKey: `proration:${isoDateOnly(input.effectiveDate)}:${randomUUID().slice(0, 6)}`,
        dueDate: addDays(input.effectiveDate, 7),
        lineItems: [
          {
            id: randomUUID(),
            description: `Prorated upgrade charge (${remainingDays} remaining days of ${totalDays})`,
            category: 'proration_charge',
            quantity: 1,
            unitPriceMinor: prorationDeltaMinor,
            lineTotalMinor: prorationDeltaMinor
          },
          ...(snapshot.vatMinor > 0
            ? [
                {
                  id: randomUUID(),
                  description: `Nigeria VAT (${(snapshot.vatRateBps / 100).toFixed(2)}%)`,
                  category: 'vat_tax' as const,
                  quantity: 1,
                  unitPriceMinor: snapshot.vatMinor,
                  lineTotalMinor: snapshot.vatMinor
                }
              ]
            : [])
        ],
        snapshot,
        actorId: input.actorId
      });
      prorationInvoice = issued.invoice;
      prorationObligation = issued.obligation;
    } else if (prorationDeltaMinor < 0) {
      sub.prorationCreditMinor += Math.abs(prorationDeltaMinor);
    }

    this.writeAudit({
      tenantId: sub.tenantId,
      actorId: input.actorId,
      action: prorationDeltaMinor >= 0 ? 'subscription_upgraded_prorated' : 'subscription_downgraded_prorated',
      resourceId: sub.id,
      metadata: {
        newPlanName: input.newPlanName,
        remainingDays,
        totalDays,
        prorationDeltaMinor,
        prorationCreditMinor: sub.prorationCreditMinor
      }
    });
    this.persistState();

    return { subscription: sub, prorationDeltaMinor, prorationInvoice, prorationObligation };
  }

  cancelSubscription(input: {
    tenantId: string;
    subscriptionId: string;
    reason: string;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): RecurringSubscriptionRecord {
    this.assertPersistenceWritable();
    const sub = this.state.subscriptions.find(s => s.id === input.subscriptionId);
    if (!sub) {
      throw new BillingRemediationError('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.', 404);
    }
    this.assertTenantOwnership(sub.tenantId, input.tenantId, input.isPlatformAdmin);
    sub.status = 'cancelled';
    sub.autoRenew = false;
    sub.cancelledAt = new Date().toISOString();
    sub.updatedAt = sub.cancelledAt;
    this.writeAudit({
      tenantId: sub.tenantId,
      actorId: input.actorId,
      action: 'subscription_cancelled',
      resourceId: sub.id,
      metadata: { reason: input.reason }
    });
    this.persistState();
    return sub;
  }

  private applyVerifiedPaymentToSubscription(
    sub: RecurringSubscriptionRecord,
    obligation: PaymentObligationRecord,
    verifiedAt: string
  ): void {
    const wasSuspendedOrGrace = sub.status === 'suspended' || sub.status === 'grace_period';
    sub.status = 'active';
    sub.graceExpiresAt = undefined;
    sub.retryCount = 0;
    sub.updatedAt = verifiedAt;

    if (wasSuspendedOrGrace) {
      sub.reactivatedAt = verifiedAt;
      sub.suspendedAt = undefined;
      for (const r of this.state.retryAttempts.filter(x => x.subscriptionId === sub.id && x.obligationId === obligation.id)) {
        r.status = 'recovered';
        r.updatedAt = verifiedAt;
      }
      this.addNotification({
        tenantId: sub.tenantId,
        type: 'subscription_reactivated',
        recipientScope: 'both',
        resourceId: sub.id,
        message: `Subscription ${sub.planName} reactivated following verified payment settlement.`
      });
      this.writeAudit({
        tenantId: sub.tenantId,
        action: 'subscription_reactivated',
        resourceId: sub.id,
        metadata: { obligationId: obligation.id }
      });
    } else {
      this.writeAudit({
        tenantId: sub.tenantId,
        action: 'subscription_activated_or_renewed',
        resourceId: sub.id,
        metadata: { obligationId: obligation.id, currentPeriodEnd: sub.currentPeriodEnd }
      });
    }
  }

  // ===========================================================================
  // PHASE 6 — SEPARATE CONTINUOUS / PAY-AS-YOU-GO SERVICES
  // ===========================================================================
  registerContinuousService(input: {
    tenantId: string;
    schoolId: string;
    serviceKind: ContinuousServiceKind;
    description: string;
    unitRateMinor: number;
    quantity: number;
    currency?: string;
    renewalDate?: string;
    actorId?: string;
  }): {
    service: ContinuousServiceObligationRecord;
    obligation: PaymentObligationRecord;
    invoice: BillingInvoiceRecord;
  } {
    this.assertPersistenceWritable();
    const now = new Date().toISOString();
    const renewalDate = input.renewalDate ? isoDateOnly(input.renewalDate) : addMonths(now.slice(0, 10), 1);
    const currency = (input.currency || 'NGN').trim().toUpperCase();
    const service: ContinuousServiceObligationRecord = {
      id: randomUUID(),
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      serviceKind: input.serviceKind,
      description: input.description,
      status: 'active',
      unitRateMinor: input.unitRateMinor,
      quantity: input.quantity,
      currency,
      renewalDate,
      createdAt: now
    };
    this.state.continuousServices.push(service);

    const snapshot = computeCalculationSnapshot({
      subtotalMinor: input.unitRateMinor * input.quantity,
      vatRateBps: 750,
      currency
    });
    const { obligation, invoice } = this.createObligationAndInvoice({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      obligationCategory: 'continuous_service',
      purpose: `Continuous Service (${input.serviceKind}) — ${input.description}`,
      continuousServiceId: service.id,
      dueDate: addDays(now.slice(0, 10), 7),
      lineItems: [
        {
          id: randomUUID(),
          description: `${input.description} (${input.serviceKind})`,
          category: 'continuous_service',
          quantity: input.quantity,
          unitPriceMinor: input.unitRateMinor,
          lineTotalMinor: input.unitRateMinor * input.quantity
        },
        ...(snapshot.vatMinor > 0
          ? [
              {
                id: randomUUID(),
                description: `Nigeria VAT (${(snapshot.vatRateBps / 100).toFixed(2)}%)`,
                category: 'vat_tax' as const,
                quantity: 1,
                unitPriceMinor: snapshot.vatMinor,
                lineTotalMinor: snapshot.vatMinor
              }
            ]
          : [])
      ],
      snapshot,
      actorId: input.actorId
    });
    this.persistState();
    return { service, obligation, invoice };
  }

  /**
   * Authoritative bridge used by PaygServiceBillingEngine to issue single-service
   * (domain registration/renewal, tracking) or consolidated multi-service PAYG
   * obligations and invoices inside the single central billing ledger.
   */
  issuePaygObligationAndInvoice(input: {
    tenantId: string;
    schoolId: string;
    purpose: string;
    continuousServiceId?: string;
    billingPeriodKey?: string;
    dueDate: string;
    lineItems: BillingLineItem[];
    subtotalMinor: number;
    discountMinor?: number;
    vatRateBps?: number;
    vatMinorOverride?: number;
    currency: string;
    consolidatedPayg?: boolean;
    exchangeRateSource?: string;
    actorId?: string;
  }): { obligation: PaymentObligationRecord; invoice: BillingInvoiceRecord } {
    this.assertPersistenceWritable();
    const currency = input.currency.trim().toUpperCase();
    const baseSnapshot = computeCalculationSnapshot({
      subtotalMinor: input.subtotalMinor,
      discountMinor: input.discountMinor ?? 0,
      vatRateBps: input.vatRateBps ?? 750,
      currency
    });
    const snapshot: BillingCalculationSnapshot =
      input.vatMinorOverride !== undefined
        ? {
            ...baseSnapshot,
            vatMinor: Math.max(0, Math.round(input.vatMinorOverride)),
            totalMinor: baseSnapshot.taxableBaseMinor + Math.max(0, Math.round(input.vatMinorOverride))
          }
        : baseSnapshot;

    const { obligation, invoice } = this.createObligationAndInvoice({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      obligationCategory: 'continuous_service',
      purpose: input.purpose,
      continuousServiceId: input.continuousServiceId,
      billingPeriodKey: input.billingPeriodKey,
      dueDate: input.dueDate,
      lineItems: input.lineItems,
      snapshot,
      actorId: input.actorId
    });
    invoice.consolidatedPayg = Boolean(input.consolidatedPayg);
    if (input.exchangeRateSource) {
      invoice.exchangeRateSource = input.exchangeRateSource;
    }
    this.persistState();
    return { obligation, invoice };
  }

  getObligationById(obligationId: string): PaymentObligationRecord | undefined {
    return this.state.obligations.find(o => o.id === obligationId);
  }

  getInvoiceById(invoiceId: string): BillingInvoiceRecord | undefined {
    return this.state.invoices.find(i => i.id === invoiceId);
  }

  getTransactionsForObligation(obligationId: string): PaymentTransactionRecord[] {
    return this.state.transactions.filter(t => t.obligationId === obligationId);
  }

  getReceiptsForInvoice(invoiceId: string): ReceiptRecord[] {
    return this.state.receipts.filter(r => r.invoiceId === invoiceId);
  }

  getTransactionByReference(reference: string): PaymentTransactionRecord | undefined {
    return this.state.transactions.find(t => t.reference === reference);
  }

  getSettlementByTransactionId(transactionId: string): SettlementRecord | undefined {
    return this.state.settlements.find(s => s.transactionId === transactionId);
  }

  getRefundsForTransaction(transactionId: string): RefundRecord[] {
    return this.state.refunds.filter(r => r.transactionId === transactionId);
  }

  getSubscriptionsForTenant(tenantId: string): RecurringSubscriptionRecord[] {
    return this.state.subscriptions.filter(s => s.tenantId === tenantId);
  }

  /**
   * Issues an authoritative onboarding payment obligation and invoice inside the sole
   * BillingRemediationEngine for an accepted commercial entitlement.
   *
   * - Separates one-time setup charges from recurring subscription charges on invoice line items.
   * - Idempotent per entitlementId: never creates duplicate invoices/obligations for the same entitlement.
   * - Issued invoice starts strictly 'open' (unpaid) and NEVER marks itself settled.
   */
  createCommercialOnboardingInvoice(input: {
    tenantId: string;
    schoolId: string;
    customerId: string;
    onboardingApplicationId: string;
    entitlementId: string;
    invoiceNumber?: string;
    commercialSnapshotHash?: string;
    description: string;
    billingPeriod: 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment';
    setupAmountMinor: number;
    recurringAmountMinor: number;
    discountAmountMinor: number;
    taxAmountMinor: number;
    totalDueMinor: number;
    currency: string;
    dueDays?: number;
    actorId?: string;
  }): {
    obligation: PaymentObligationRecord;
    invoice: BillingInvoiceRecord;
    created: boolean;
  } {
    this.assertPersistenceWritable();
    const existingObligation = this.state.obligations.find(
      o => o.entitlementId === input.entitlementId && o.status !== 'cancelled'
    );
    if (existingObligation) {
      const existingInvoice = this.state.invoices.find(i => i.obligationId === existingObligation.id);
      if (existingInvoice) {
        return { obligation: existingObligation, invoice: existingInvoice, created: false };
      }
    }

    const setupMinor = Math.max(0, Math.round(input.setupAmountMinor));
    const recurringMinor = Math.max(0, Math.round(input.recurringAmountMinor));
    const discountMinor = Math.max(0, Math.round(input.discountAmountMinor));
    const taxMinor = Math.max(0, Math.round(input.taxAmountMinor));
    const totalMinor = Math.max(0, Math.round(input.totalDueMinor));
    const subtotalMinor = setupMinor + recurringMinor;
    const taxableBaseMinor = Math.max(0, subtotalMinor - discountMinor);
    const currency = (input.currency || 'NGN').trim().toUpperCase();
    const now = new Date().toISOString();
    const dueAt = new Date(Date.now() + Math.max(1, input.dueDays ?? 14) * 86_400_000).toISOString();

    const category: BillingObligationCategory =
      input.billingPeriod === 'lease_to_own'
        ? 'lease_to_own'
        : recurringMinor > 0
          ? 'subscription'
          : 'software_acquisition';

    const calculationSnapshot: BillingCalculationSnapshot = {
      subtotalMinor,
      discountMinor,
      prorationCreditMinor: 0,
      taxableBaseMinor,
      vatRateBps: taxableBaseMinor > 0 ? Math.round((taxMinor / taxableBaseMinor) * 10_000) : 0,
      vatMinor: taxMinor,
      totalMinor,
      currency,
      calculatedAt: now,
      formulaVersion: 'commercial-entitlement-v1'
    };

    const obligationId = randomUUID();
    const obligation: PaymentObligationRecord = {
      id: obligationId,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      obligationCategory: category,
      purpose: input.description,
      entitlementId: input.entitlementId,
      onboardingApplicationId: input.onboardingApplicationId,
      customerId: input.customerId,
      commercialSnapshotHash: input.commercialSnapshotHash,
      amountMinor: totalMinor,
      amountPaidMinor: 0,
      outstandingMinor: totalMinor,
      currency,
      status: 'open',
      dueAt,
      calculationSnapshot,
      createdAt: now,
      updatedAt: now
    };
    this.state.obligations.push(obligation);

    const lineItems: BillingLineItem[] = [];
    if (setupMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: `${input.description} — One-Time Setup & Onboarding`,
        category: 'software_acquisition',
        quantity: 1,
        unitPriceMinor: setupMinor,
        lineTotalMinor: setupMinor,
        currency
      });
    }
    if (recurringMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: `${input.description} — Initial ${input.billingPeriod} Subscription Charge`,
        category: input.billingPeriod === 'lease_to_own' ? 'lease_to_own' : 'subscription',
        quantity: 1,
        unitPriceMinor: recurringMinor,
        lineTotalMinor: recurringMinor,
        currency
      });
    }
    if (discountMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: 'Authorized Commercial Discount',
        category: 'discount',
        quantity: 1,
        unitPriceMinor: -discountMinor,
        lineTotalMinor: -discountMinor,
        currency
      });
    }
    if (taxMinor > 0) {
      lineItems.push({
        id: randomUUID(),
        description: 'Value Added Tax (VAT)',
        category: 'vat_tax',
        quantity: 1,
        unitPriceMinor: taxMinor,
        lineTotalMinor: taxMinor,
        currency
      });
    }

    const invoice: BillingInvoiceRecord = {
      id: randomUUID(),
      invoiceNumber:
        input.invoiceNumber?.trim() ||
        `INV-ENT-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      obligationId,
      obligationCategory: category,
      entitlementId: input.entitlementId,
      onboardingApplicationId: input.onboardingApplicationId,
      customerId: input.customerId,
      commercialSnapshotHash: input.commercialSnapshotHash,
      description: input.description,
      amountMinor: totalMinor,
      amountPaidMinor: 0,
      currency,
      status: 'open',
      lineItems,
      calculationSnapshot,
      issuedAt: now,
      dueAt
    };
    this.state.invoices.push(invoice);

    this.writeAudit({
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: 'commercial_entitlement_invoice_issued',
      resourceId: invoice.id,
      metadata: {
        entitlementId: input.entitlementId,
        onboardingApplicationId: input.onboardingApplicationId,
        obligationId,
        invoiceNumber: invoice.invoiceNumber,
        setupMinor,
        recurringMinor,
        taxMinor,
        discountMinor,
        totalMinor,
        currency
      }
    });

    this.persistState();
    return { obligation, invoice, created: true };
  }

  /**
   * Establishes and activates the recurring subscription lifecycle ONLY after verified
   * commercial entitlement settlement (or authorized zero-payment), keeping recurring
   * obligations distinct from initial one-time setup charges.
   */
  activateSubscriptionForCommercialEntitlement(input: {
    tenantId: string;
    schoolId: string;
    schoolName: string;
    entitlementId: string;
    onboardingApplicationId: string;
    planName: string;
    suites: string[];
    interval: SubscriptionInterval;
    recurringAmountMinor: number;
    vatRateBps?: number;
    gracePeriodDays?: number;
    currency: string;
    priceBookVersionCode?: string;
    commencementDate?: string;
    actorId: string;
  }): { subscription: RecurringSubscriptionRecord; created: boolean } {
    this.assertPersistenceWritable();
    const existing = this.state.subscriptions.find(
      s => s.entitlementId === input.entitlementId && s.status !== 'cancelled'
    );
    if (existing) {
      if (existing.status === 'pending_payment') {
        existing.status = 'active';
        existing.updatedAt = new Date().toISOString();
        this.persistState();
      }
      return { subscription: existing, created: false };
    }

    const now = new Date().toISOString();
    const commencementDate = input.commencementDate ? isoDateOnly(input.commencementDate) : now.slice(0, 10);
    const periodEnd = computeNextPeriodEnd(commencementDate, input.interval);
    const subscription: RecurringSubscriptionRecord = {
      id: randomUUID(),
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolName: input.schoolName,
      planName: input.planName,
      suites: [...input.suites],
      interval: input.interval,
      currency: (input.currency || 'NGN').trim().toUpperCase(),
      recurringAmountMinor: Math.max(0, Math.round(input.recurringAmountMinor)),
      vatRateBps: input.vatRateBps ?? 750,
      gracePeriodDays: input.gracePeriodDays ?? 14,
      autoRenew: true,
      status: 'active',
      commencementDate,
      currentPeriodStart: commencementDate,
      currentPeriodEnd: periodEnd,
      nextBillingDate: periodEnd,
      retryCount: 0,
      prorationCreditMinor: 0,
      entitlementId: input.entitlementId,
      onboardingApplicationId: input.onboardingApplicationId,
      priceBookVersionCode: input.priceBookVersionCode,
      createdBy: input.actorId,
      createdAt: now,
      updatedAt: now
    };
    this.state.subscriptions.push(subscription);

    this.writeAudit({
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: 'commercial_entitlement_subscription_activated',
      resourceId: subscription.id,
      metadata: {
        entitlementId: input.entitlementId,
        onboardingApplicationId: input.onboardingApplicationId,
        interval: subscription.interval,
        recurringAmountMinor: subscription.recurringAmountMinor,
        nextBillingDate: subscription.nextBillingDate,
        gracePeriodDays: subscription.gracePeriodDays
      }
    });

    this.persistState();
    return { subscription, created: true };
  }

  // ===========================================================================
  // PHASE 5 — AUTHORITATIVE PAYMENT INITIALIZATION, VERIFICATION, WEBHOOKS & REFUNDS
  // ===========================================================================
  async initializePayment(input: {
    tenantId: string;
    obligationId: string;
    provider: BillingPaymentProvider;
    customerEmail: string;
    idempotencyKey: string;
    callbackUrl: string;
    partialPaymentAmountMinor?: number;
    clientSuppliedAmountMinor?: number;
    clientSuppliedCurrency?: string;
    actorId?: string;
    isPlatformAdmin?: boolean;
  }): Promise<{
    transaction: PaymentTransactionRecord;
    authorizationUrl: string;
    reusedIdempotent: boolean;
  }> {
    this.assertPersistenceWritable();
    if (!input.idempotencyKey || input.idempotencyKey.trim().length < 8) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'A valid Idempotency-Key (>= 8 chars) is required.');
    }

    // Enforce idempotency before calling provider
    const existing = this.state.transactions.find(
      t => t.tenantId === input.tenantId && t.idempotencyKey === input.idempotencyKey
    );
    if (existing) {
      if (existing.status === 'pending' && existing.checkoutUrl) {
        return { transaction: existing, authorizationUrl: existing.checkoutUrl, reusedIdempotent: true };
      }
      throw new BillingRemediationError(
        'IDEMPOTENCY_CONFLICT',
        'This idempotency key already corresponds to a finalized payment transaction.',
        409
      );
    }

    const obligation = this.state.obligations.find(o => o.id === input.obligationId);
    if (!obligation) {
      throw new BillingRemediationError('OBLIGATION_NOT_FOUND', 'Payment obligation not found.', 404);
    }
    this.assertTenantOwnership(obligation.tenantId, input.tenantId, input.isPlatformAdmin);

    if (obligation.status === 'paid' || obligation.status === 'cancelled' || obligation.outstandingMinor <= 0) {
      throw new BillingRemediationError('OBLIGATION_NOT_PAYABLE', 'Payment obligation is not open for payment.', 409);
    }

    const expectedChargeMinor =
      input.partialPaymentAmountMinor !== undefined
        ? Math.round(input.partialPaymentAmountMinor)
        : obligation.outstandingMinor;

    if (
      !Number.isSafeInteger(expectedChargeMinor) ||
      expectedChargeMinor <= 0 ||
      expectedChargeMinor > obligation.outstandingMinor
    ) {
      throw new BillingRemediationError(
        'VALIDATION_FAILED',
        'Payment amount must be a positive integer not exceeding the remaining obligation balance.',
        422
      );
    }

    // Server-derived amount & currency enforcement: reject client tampering
    if (
      input.clientSuppliedAmountMinor !== undefined &&
      Number(input.clientSuppliedAmountMinor) !== expectedChargeMinor
    ) {
      throw new BillingRemediationError(
        'AMOUNT_MISMATCH',
        'Client-supplied payment amount does not match the authoritative server obligation amount.',
        422
      );
    }
    if (
      input.clientSuppliedCurrency !== undefined &&
      input.clientSuppliedCurrency.trim().toUpperCase() !== obligation.currency
    ) {
      throw new BillingRemediationError(
        'CURRENCY_MISMATCH',
        'Client-supplied currency does not match the authoritative server obligation currency.',
        422
      );
    }

    const invoice = this.state.invoices.find(i => i.obligationId === obligation.id);
    if (!invoice) {
      throw new BillingRemediationError('INVOICE_NOT_FOUND', 'Invoice for payment obligation not found.', 404);
    }

    const reference = createPaymentReference();
    const now = new Date().toISOString();
    const auditReference = this.writeAudit({
      tenantId: obligation.tenantId,
      actorId: input.actorId,
      action: 'payment_initialized',
      resourceId: obligation.id,
      metadata: {
        provider: input.provider,
        reference,
        amountMinor: expectedChargeMinor,
        partialPayment: expectedChargeMinor < obligation.outstandingMinor,
        currency: obligation.currency
      }
    });

    const tx: PaymentTransactionRecord = {
      id: randomUUID(),
      tenantId: obligation.tenantId,
      obligationId: obligation.id,
      invoiceId: invoice.id,
      provider: input.provider,
      reference,
      idempotencyKey: input.idempotencyKey,
      amountMinor: expectedChargeMinor,
      currency: obligation.currency,
      status: 'pending',
      auditReference,
      createdAt: now,
      updatedAt: now
    };
    this.state.transactions.push(tx);

    try {
      const checkout = await this.gateway.initializePayment(input.provider, {
        reference: tx.reference,
        amountMinor: tx.amountMinor,
        currency: tx.currency,
        email: input.customerEmail,
        description: obligation.purpose,
        tenantId: obligation.tenantId,
        invoiceNumber: invoice.invoiceNumber,
        callbackUrl: input.callbackUrl
      });

      tx.checkoutUrl = checkout.authorizationUrl;
      tx.providerTransactionId = checkout.providerTransactionId;
      tx.updatedAt = new Date().toISOString();

      // Update one-time acquisition to pending_settlement ONLY — NEVER transfer ownership on init
      if (obligation.acquisitionId) {
        const acq = this.state.acquisitions.find(a => a.id === obligation.acquisitionId);
        if (acq && acq.acquisitionType === 'one_time_purchase' && acq.ownershipStatus === 'unpaid') {
          acq.ownershipStatus = 'pending_settlement';
          acq.updatedAt = tx.updatedAt;
        }
      }

      this.persistState();
      return { transaction: tx, authorizationUrl: checkout.authorizationUrl, reusedIdempotent: false };
    } catch (error) {
      tx.status = 'failed';
      tx.failureCode = error instanceof ProviderIntegrationError ? error.code : 'PROVIDER_UNAVAILABLE';
      tx.updatedAt = new Date().toISOString();
      this.writeAudit({
        tenantId: obligation.tenantId,
        actorId: input.actorId,
        action: 'payment_initialization_failed',
        resourceId: tx.id,
        metadata: { failureCode: tx.failureCode }
      });
      this.persistState();
      throw error;
    }
  }

  /**
   * Authenticates and processes a provider webhook:
   * 1. Cryptographic signature verification (rejects invalid signatures).
   * 2. Duplicate webhook idempotency check.
   * 3. Authoritative amount & currency validation.
   * 4. Independent provider API verification before settling.
   */
  async processProviderWebhook(input: {
    provider: BillingPaymentProvider;
    rawBody: Buffer;
    headers: IncomingHttpHeaders;
    correlationId?: string;
  }): Promise<{
    alreadyProcessed: boolean;
    status: string;
    receipt?: ReceiptRecord;
    ownershipRecord?: AcquisitionOwnershipRecord;
  }> {
    this.assertPersistenceWritable();
    if (!this.gateway.verifyWebhookSignature(input.provider, input.rawBody, input.headers)) {
      throw new BillingRemediationError(
        'INVALID_WEBHOOK_SIGNATURE',
        'Provider webhook signature verification failed.',
        401
      );
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(input.rawBody.toString('utf8'));
    } catch {
      throw new BillingRemediationError('INVALID_WEBHOOK_PAYLOAD', 'Webhook payload is not valid JSON.', 400);
    }

    const event = this.gateway.normalizeWebhook(input.provider, parsedPayload);
    const tx = this.state.transactions.find(t => t.provider === input.provider && t.reference === event.reference);
    if (!tx) {
      throw new BillingRemediationError('PAYMENT_NOT_FOUND', 'Webhook transaction reference was not found.', 404);
    }

    const payloadSha256 = createHash('sha256').update(input.rawBody).digest('hex');
    const priorWebhook = this.state.webhooks.find(
      w => w.provider === input.provider && w.providerEventId === event.eventId
    );
    if (priorWebhook) {
      if (priorWebhook.transactionId !== tx.id || priorWebhook.payloadSha256 !== payloadSha256) {
        throw new BillingRemediationError(
          'CONFLICTING_WEBHOOK_EVENT',
          'Duplicate webhook event identifier does not match the original payload.',
          422
        );
      }
      return { alreadyProcessed: true, status: tx.status };
    }

    // Verify amount and currency against authoritative transaction
    if (event.amountMinor !== tx.amountMinor) {
      throw new BillingRemediationError(
        'AMOUNT_MISMATCH',
        'Provider webhook amount does not match the authoritative transaction amount.',
        422
      );
    }
    if (event.currency.toUpperCase() !== tx.currency.toUpperCase()) {
      throw new BillingRemediationError(
        'CURRENCY_MISMATCH',
        'Provider webhook currency does not match the authoritative transaction currency.',
        422
      );
    }

    // Independent server-side provider API verification (never trust webhook payload alone)
    const verified = await this.gateway.verifyPayment(
      input.provider,
      tx.reference,
      tx.amountMinor,
      event.providerTransactionId
    );

    if (
      verified.reference !== event.reference ||
      verified.amountMinor !== tx.amountMinor ||
      verified.currency.toUpperCase() !== tx.currency.toUpperCase()
    ) {
      throw new BillingRemediationError(
        'RECONCILIATION_MISMATCH',
        'Independent provider API verification did not match the webhook event and authoritative obligation.',
        422
      );
    }

    const webhookRec: WebhookEventRecord = {
      id: randomUUID(),
      provider: input.provider,
      providerEventId: event.eventId,
      tenantId: tx.tenantId,
      transactionId: tx.id,
      signatureVerified: true,
      payloadSha256,
      receivedAt: new Date().toISOString()
    };
    this.state.webhooks.push(webhookRec);

    const settled = this.applyVerifiedSettlement(tx, verified, 'authenticated_webhook', input.correlationId);
    webhookRec.processedAt = new Date().toISOString();
    webhookRec.processingResult = verified.status === 'pending' ? 'ignored' : verified.status;
    this.persistState();
    return settled;
  }

  /**
   * Explicitly verifies a payment directly with the payment provider API and settles if verified.
   */
  async verifyAndSettlePayment(input: {
    tenantId: string;
    reference: string;
    correlationId?: string;
    isPlatformAdmin?: boolean;
  }): Promise<{
    alreadyProcessed: boolean;
    status: string;
    receipt?: ReceiptRecord;
    ownershipRecord?: AcquisitionOwnershipRecord;
  }> {
    this.assertPersistenceWritable();
    const tx = this.state.transactions.find(t => t.reference === input.reference);
    if (!tx) {
      throw new BillingRemediationError('PAYMENT_NOT_FOUND', 'Payment transaction not found.', 404);
    }
    this.assertTenantOwnership(tx.tenantId, input.tenantId, input.isPlatformAdmin);

    const verified = await this.gateway.verifyPayment(
      tx.provider,
      tx.reference,
      tx.amountMinor,
      tx.providerTransactionId
    );

    // Reconciliation integrity checks
    if (verified.reference !== tx.reference) {
      throw new BillingRemediationError('RECONCILIATION_MISMATCH', 'Verified reference does not match transaction.', 422);
    }
    if (verified.amountMinor !== tx.amountMinor) {
      throw new BillingRemediationError('AMOUNT_MISMATCH', 'Verified provider amount does not match obligation amount.', 422);
    }
    if (verified.currency.toUpperCase() !== tx.currency.toUpperCase()) {
      throw new BillingRemediationError('CURRENCY_MISMATCH', 'Verified provider currency does not match obligation currency.', 422);
    }

    const result = this.applyVerifiedSettlement(tx, verified, 'provider_api', input.correlationId);
    this.persistState();
    return result;
  }

  private applyVerifiedSettlement(
    tx: PaymentTransactionRecord,
    verified: VerifiedProviderPayment,
    source: 'provider_api' | 'authenticated_webhook',
    correlationId?: string
  ): {
    alreadyProcessed: boolean;
    status: string;
    receipt?: ReceiptRecord;
    ownershipRecord?: AcquisitionOwnershipRecord;
  } {
    if (tx.status === 'settled' || tx.status === 'partially_refunded' || tx.status === 'refunded') {
      const existingReceipt = this.state.receipts.find(r => r.transactionId === tx.id);
      return { alreadyProcessed: true, status: tx.status, receipt: existingReceipt };
    }

    const now = new Date().toISOString();

    if (verified.status === 'pending') {
      tx.providerStatus = verified.providerStatus;
      tx.updatedAt = now;
      return { alreadyProcessed: false, status: 'pending' };
    }

    if (verified.status === 'failed') {
      tx.status = 'failed';
      tx.providerStatus = verified.providerStatus;
      tx.failureCode = 'PROVIDER_DECLINED';
      tx.updatedAt = now;
      this.writeAudit({
        tenantId: tx.tenantId,
        action: 'payment_failed',
        resourceId: tx.id,
        correlationId,
        metadata: { providerStatus: verified.providerStatus }
      });
      return { alreadyProcessed: false, status: 'failed' };
    }

    // Verified Settlement
    const obligation = this.state.obligations.find(o => o.id === tx.obligationId)!;
    const invoice = this.state.invoices.find(i => i.id === tx.invoiceId)!;

    const auditReference = this.writeAudit({
      tenantId: tx.tenantId,
      action: 'payment_settled_verified',
      resourceId: tx.id,
      correlationId,
      metadata: {
        provider: tx.provider,
        reference: tx.reference,
        settlementId: verified.settlementId,
        amountMinor: verified.amountMinor,
        currency: verified.currency,
        verificationSource: source
      }
    });

    tx.status = 'settled';
    tx.providerTransactionId = verified.providerTransactionId;
    tx.providerStatus = verified.providerStatus;
    tx.settledAt = now;
    tx.updatedAt = now;

    obligation.amountPaidMinor += verified.amountMinor;
    obligation.outstandingMinor = Math.max(0, obligation.amountMinor - obligation.amountPaidMinor);
    obligation.status = obligation.outstandingMinor === 0 ? 'paid' : 'partially_paid';
    obligation.updatedAt = now;

    invoice.amountPaidMinor += verified.amountMinor;
    invoice.status = invoice.amountPaidMinor >= invoice.amountMinor ? 'paid' : 'partially_paid';
    invoice.reconciledAt = now;

    const settlement: SettlementRecord = {
      id: randomUUID(),
      tenantId: tx.tenantId,
      transactionId: tx.id,
      providerSettlementId: verified.settlementId,
      amountMinor: verified.amountMinor,
      currency: verified.currency,
      verificationSource: source,
      verifiedAt: now,
      auditReference
    };
    this.state.settlements.push(settlement);

    this.appendLedger({
      tenantId: tx.tenantId,
      transactionId: tx.id,
      obligationCategory: obligation.obligationCategory,
      entryType: 'payment',
      amountMinor: verified.amountMinor,
      currency: verified.currency,
      auditReference
    });

    const receipt: ReceiptRecord = {
      id: randomUUID(),
      receiptNumber: `RCP-${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`,
      tenantId: tx.tenantId,
      transactionId: tx.id,
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      obligationCategory: obligation.obligationCategory,
      amountMinor: verified.amountMinor,
      currency: verified.currency,
      provider: tx.provider,
      providerReference: tx.reference,
      issuedAt: now,
      auditReference
    };
    this.state.receipts.push(receipt);

    // Propagate verified settlement to downstream commercial contract
    let ownershipRecord: AcquisitionOwnershipRecord | undefined;
    if (obligation.acquisitionId) {
      const acq = this.state.acquisitions.find(a => a.id === obligation.acquisitionId);
      if (acq) {
        ownershipRecord = this.applyVerifiedPaymentToAcquisition(acq, obligation, invoice, tx, settlement);
      }
    }
    if (obligation.subscriptionId) {
      const sub = this.state.subscriptions.find(s => s.id === obligation.subscriptionId);
      if (sub) {
        this.applyVerifiedPaymentToSubscription(sub, obligation, now);
      }
    }

    return {
      alreadyProcessed: false,
      status: 'settled',
      receipt,
      ownershipRecord
    };
  }

  /**
   * Processes partial or full refunds against settled transactions:
   * - Enforces settled status & remaining refundable amount guard
   * - Prevents duplicate refund via idempotency key
   * - Calls provider refund API & records provider refund status
   * - Posts immutable refund entry to financial ledger
   * - Preserves original receipt and reverses contract equity safely
   */
  async processRefund(input: {
    tenantId: string;
    reference: string;
    amountMinor: number;
    reason: string;
    idempotencyKey: string;
    authorizedBy: string;
    isPlatformAdmin?: boolean;
  }): Promise<{
    refund: RefundRecord;
    transactionStatus: PaymentTransactionRecord['status'];
    reusedIdempotent: boolean;
  }> {
    this.assertPersistenceWritable();
    if (!input.reason || input.reason.trim().length < 5) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'A refund reason of at least 5 characters is required.');
    }
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'Refund amountMinor must be a positive integer.');
    }
    if (!input.idempotencyKey || input.idempotencyKey.trim().length < 8) {
      throw new BillingRemediationError('VALIDATION_FAILED', 'A valid Idempotency-Key (>= 8 chars) is required.');
    }

    const existing = this.state.refunds.find(
      r => r.tenantId === input.tenantId && r.idempotencyKey === input.idempotencyKey
    );
    if (existing) {
      const parentTx = this.state.transactions.find(t => t.id === existing.transactionId)!;
      return { refund: existing, transactionStatus: parentTx.status, reusedIdempotent: true };
    }

    const tx = this.state.transactions.find(t => t.reference === input.reference);
    if (!tx) {
      throw new BillingRemediationError('PAYMENT_NOT_FOUND', 'Settled payment transaction not found.', 404);
    }
    this.assertTenantOwnership(tx.tenantId, input.tenantId, input.isPlatformAdmin);

    if (tx.status !== 'settled' && tx.status !== 'partially_refunded') {
      throw new BillingRemediationError(
        'REFUND_NOT_ELIGIBLE',
        'Only settled or partially refunded transactions can be refunded.',
        409
      );
    }

    const alreadyRefundedMinor = this.state.refunds
      .filter(r => r.transactionId === tx.id && (r.status === 'succeeded' || r.status === 'pending'))
      .reduce((acc, r) => acc + r.amountMinor, 0);

    if (alreadyRefundedMinor + input.amountMinor > tx.amountMinor) {
      throw new BillingRemediationError(
        'REFUND_EXCEEDS_SETTLED_AMOUNT',
        'Requested refund exceeds the remaining refundable amount on this settled payment.',
        422
      );
    }

    const now = new Date().toISOString();
    const refund: RefundRecord = {
      id: randomUUID(),
      tenantId: tx.tenantId,
      transactionId: tx.id,
      amountMinor: input.amountMinor,
      currency: tx.currency,
      status: 'pending',
      reason: input.reason.trim(),
      idempotencyKey: input.idempotencyKey,
      authorizedBy: input.authorizedBy,
      auditReference: randomUUID(),
      reversalApplied: false,
      createdAt: now,
      updatedAt: now
    };
    this.state.refunds.push(refund);

    let providerResult: ProviderRefundResult;
    try {
      providerResult = await this.gateway.refundPayment(
        tx.provider,
        tx.providerTransactionId || tx.reference,
        input.amountMinor,
        tx.currency,
        refund.reason
      );
      if (
        this.gateway.verifyRefundStatus &&
        (tx.provider === 'paystack' || tx.provider === 'flutterwave') &&
        providerResult.providerRefundStatus !== 'failed'
      ) {
        const verifiedRefund = await this.gateway.verifyRefundStatus(tx.provider, providerResult.providerRefundId);
        providerResult = verifiedRefund;
      }
      if (providerResult.providerRefundStatus === 'failed') {
        throw new ProviderIntegrationError('Provider reported that the refund failed.', 'PROVIDER_REJECTED');
      }
    } catch (error) {
      refund.status = 'failed';
      refund.providerRefundStatus = 'failed';
      refund.updatedAt = new Date().toISOString();
      this.writeAudit({
        tenantId: tx.tenantId,
        actorId: input.authorizedBy,
        action: 'payment_refund_failed',
        resourceId: refund.id,
        metadata: { transactionId: tx.id, amountMinor: input.amountMinor }
      });
      this.persistState();
      throw error;
    }

    const completedAt = new Date().toISOString();
    const auditReference = this.writeAudit({
      tenantId: tx.tenantId,
      actorId: input.authorizedBy,
      action: 'payment_refund_succeeded',
      resourceId: refund.id,
      metadata: {
        transactionId: tx.id,
        providerRefundId: providerResult.providerRefundId,
        amountMinor: input.amountMinor,
        reason: refund.reason
      }
    });

    refund.status = 'succeeded';
    refund.providerRefundId = providerResult.providerRefundId;
    refund.providerRefundStatus = providerResult.providerRefundStatus;
    refund.auditReference = auditReference;
    refund.verifiedAt = completedAt;
    refund.updatedAt = completedAt;

    const obligation = this.state.obligations.find(o => o.id === tx.obligationId)!;
    const invoice = this.state.invoices.find(i => i.id === tx.invoiceId)!;

    this.appendLedger({
      tenantId: tx.tenantId,
      transactionId: tx.id,
      obligationCategory: obligation.obligationCategory,
      entryType: 'refund',
      amountMinor: input.amountMinor,
      currency: tx.currency,
      auditReference
    });

    const totalRefunded = this.state.refunds
      .filter(r => r.transactionId === tx.id && r.status === 'succeeded')
      .reduce((acc, r) => acc + r.amountMinor, 0);

    tx.status = totalRefunded >= tx.amountMinor ? 'refunded' : 'partially_refunded';
    tx.updatedAt = completedAt;

    obligation.amountPaidMinor = Math.max(0, obligation.amountPaidMinor - input.amountMinor);
    obligation.outstandingMinor = Math.max(0, obligation.amountMinor - obligation.amountPaidMinor);
    obligation.status =
      obligation.amountPaidMinor === 0
        ? 'refunded'
        : obligation.outstandingMinor > 0
          ? 'partially_paid'
          : 'paid';
    obligation.updatedAt = completedAt;

    invoice.amountPaidMinor = Math.max(0, invoice.amountPaidMinor - input.amountMinor);
    invoice.status = invoice.amountPaidMinor === 0 ? 'refunded' : 'partially_paid';

    // Reverse downstream acquisition / LTO equity safely without deleting receipt or corrupting ledger
    if (obligation.acquisitionId) {
      const acq = this.state.acquisitions.find(a => a.id === obligation.acquisitionId);
      if (acq) {
        this.reverseRefundFromAcquisition(acq, tx, input.amountMinor, completedAt);
        refund.reversalApplied = true;
      }
    }

    this.persistState();
    return { refund, transactionStatus: tx.status, reusedIdempotent: false };
  }

  // ===========================================================================
  // QUERY & REPORTING APIs (Tenant-scoped + Platform Admin)
  // ===========================================================================
  getTenantBillingSummary(tenantId: string, requestingTenantId: string, isPlatformAdmin = false) {
    this.assertTenantOwnership(tenantId, requestingTenantId, isPlatformAdmin);
    const obligations = this.state.obligations.filter(o => o.tenantId === tenantId);
    const invoices = this.state.invoices.filter(i => i.tenantId === tenantId);
    const transactions = this.state.transactions.filter(t => t.tenantId === tenantId);
    const receipts = this.state.receipts.filter(r => r.tenantId === tenantId);
    const refunds = this.state.refunds.filter(r => r.tenantId === tenantId);
    const acquisitions = this.state.acquisitions.filter(a => a.tenantId === tenantId);
    const leaseInstallments = this.state.leaseInstallments
      .filter(i => i.tenantId === tenantId)
      .sort((a, b) => a.installmentNumber - b.installmentNumber);
    const ownershipRecords = this.state.ownershipRecords.filter(o => o.tenantId === tenantId);
    const subscriptions = this.state.subscriptions.filter(s => s.tenantId === tenantId);
    const retryAttempts = this.state.retryAttempts.filter(r => r.tenantId === tenantId);
    const continuousServices = this.state.continuousServices.filter(c => c.tenantId === tenantId);
    const ledger = this.state.ledger.filter(l => l.tenantId === tenantId);
    const notifications = this.state.notifications.filter(n => n.tenantId === tenantId);

    const netLedgerMinor = ledger.reduce((acc, entry) => acc + entry.signedAmountMinor, 0);

    return {
      tenantId,
      readiness: this.gateway.evaluateReadiness(),
      obligations,
      invoices,
      transactions,
      receipts,
      refunds,
      acquisitions,
      leaseInstallments,
      ownershipRecords,
      subscriptions,
      retryAttempts,
      continuousServices,
      ledger,
      netLedgerMinor,
      notifications
    };
  }

  getPlatformAdminOverview() {
    const netLedgerMinor = this.state.ledger.reduce((acc, e) => acc + e.signedAmountMinor, 0);
    const totalSettledMinor = this.state.ledger
      .filter(e => e.entryType === 'payment')
      .reduce((acc, e) => acc + e.amountMinor, 0);
    const totalRefundedMinor = this.state.ledger
      .filter(e => e.entryType === 'refund')
      .reduce((acc, e) => acc + e.amountMinor, 0);

    return {
      readiness: this.gateway.evaluateReadiness(),
      totals: {
        acquisitionsCount: this.state.acquisitions.length,
        ownershipTransferredCount: this.state.ownershipRecords.length,
        subscriptionsCount: this.state.subscriptions.length,
        openObligationsCount: this.state.obligations.filter(o => o.status === 'open' || o.status === 'overdue' || o.status === 'partially_paid').length,
        settledTransactionsCount: this.state.transactions.filter(t => t.status === 'settled' || t.status === 'partially_refunded' || t.status === 'refunded').length,
        refundsCount: this.state.refunds.filter(r => r.status === 'succeeded').length,
        totalSettledMinor,
        totalRefundedMinor,
        netLedgerMinor
      },
      acquisitions: this.state.acquisitions,
      leaseInstallments: this.state.leaseInstallments,
      ownershipRecords: this.state.ownershipRecords,
      subscriptions: this.state.subscriptions,
      obligations: this.state.obligations,
      invoices: this.state.invoices,
      transactions: this.state.transactions,
      settlements: this.state.settlements,
      receipts: this.state.receipts,
      refunds: this.state.refunds,
      continuousServices: this.state.continuousServices,
      billingRuns: this.state.billingRuns,
      auditEvents: this.state.auditEvents.slice(-100)
    };
  }

  getReceipt(tenantId: string, receiptNumber: string, isPlatformAdmin = false): ReceiptRecord | undefined {
    const rec = this.state.receipts.find(r => r.receiptNumber === receiptNumber);
    if (!rec) return undefined;
    this.assertTenantOwnership(rec.tenantId, tenantId, isPlatformAdmin);
    return rec;
  }

  getAuditEvents(tenantId?: string): BillingAuditEvent[] {
    return tenantId
      ? this.state.auditEvents.filter(e => e.tenantId === tenantId)
      : [...this.state.auditEvents];
  }
}

let singletonEngine: BillingRemediationEngine | null = null;

export function getBillingRemediationEngine(): BillingRemediationEngine {
  if (!singletonEngine) {
    singletonEngine = new BillingRemediationEngine();
  }
  return singletonEngine;
}
