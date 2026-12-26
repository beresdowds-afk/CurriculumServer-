import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from '../security/durablePersistenceGuard';
import type { DatabasePool } from '../db/postgres';
import {
  DurableEngineStateRepository,
  type DurableStateScopeOptions
} from '../db/durableEngineStateRepository';
import type {
  AuthoritativePriceBook,
  CanonicalSuiteId,
  CommercialInstalmentPreview,
  CommercialPromoOffer,
  CommercialQuoteLineItem,
  CommercialQuoteRequest,
  CommercialQuoteResult,
  CommercialUsageEventInput,
  CommercialUsageEventRecord,
  FinancialReportingSummary,
  PriceBookItem,
  PriceBookVersionSummary,
  PriceChangeAuditEntry,
  PublicCommercialBillingCycle,
  PublicCommercialCatalog,
  PublicCommercialCatalogItem,
  PublicCommercialPlan,
  SoftwareAcquisitionModel,
  StudentCapacityTier,
  StudentOveragePolicyConfig,
  SubscriptionPaymentSchedule,
  TaxPolicyRule
} from '../../packages/shared-types/src/commercialBillingArchitecture';
import {
  CANONICAL_SUITE_INCLUDED_FEATURES,
  createInitialNigeriaDraftPriceBook,
  DRAFT_PENDING_FINANCE_SIGN_OFF,
  LEGACY_TO_CANONICAL_FEATURE_ALIAS
} from './defaultDraftPriceBook';
import { CommercialPriceBookPostgresStore } from './commercialPriceBookPostgresStore';

export interface SoftwareAcquisitionContract {
  id: string;
  tenantId: string;
  schoolName: string;
  acquisitionType: 'one_time_purchase' | 'lease_to_own';
  status: 'pending_payment' | 'active' | 'in_grace' | 'completed_owned' | 'cancelled';
  priceBookVersionId: string;
  currency: string;
  suitesPurchased: CanonicalSuiteId[];
  optionalFeaturesPurchased: string[];
  acquisitionPriceNgn: number;
  initialDepositNgn: number;
  amountPaidNgn: number;
  remainingBalanceNgn: number;
  instalmentAmountNgn?: number;
  instalmentFrequency?: 'monthly' | 'per_term' | 'quarterly' | 'annual';
  leaseDurationMonths?: number;
  instalmentsPaidCount: number;
  gracePeriodDays: number;
  earlySettlementDiscountPercent: number;
  licenceConditions: string;
  ownershipEntitlementStatus: 'pending_fulfilment' | 'lease_equity_accruing' | 'perpetual_use_granted' | 'ownership_transferred';
  perpetualCertificateId?: string;
  continuousServicesExcluded: true;
  acquisitionDate?: string;
  ownershipGrantedAt?: string;
  signedPriceSnapshot: CommercialQuoteResult;
  payments: Array<{
    id: string;
    paymentKind: 'one_time_full' | 'initial_deposit' | 'lease_instalment' | 'early_settlement' | 'approved_adjustment';
    instalmentNumber?: number;
    amountNgn: number;
    invoiceId: string;
    paymentReference: string;
    recordedAt: string;
    notes?: string;
  }>;
  createdBy: string;
  createdAt: string;
}

export interface SchoolSubscriptionContract {
  id: string;
  tenantId: string;
  schoolName: string;
  paymentSchedule: SubscriptionPaymentSchedule;
  status: 'pending_payment' | 'active' | 'grace_period' | 'suspended' | 'cancelled';
  priceBookVersionId: string;
  currency: string;
  suites: CanonicalSuiteId[];
  optionalFeatures: string[];
  studentCapacityTierCode: string;
  licensedStudentCapacity: number;
  baseThreeTermNgn: number;
  multiSuiteDiscountNgn: number;
  annualDiscountNgn: number;
  instalmentSurchargeNgn: number;
  scheduleTotalNgn: number;
  instalments: Array<CommercialInstalmentPreview & { status: 'scheduled' | 'invoiced' | 'paid' | 'overdue'; invoiceId?: string; paidAt?: string }>;
  signedPriceSnapshot: CommercialQuoteResult;
  createdBy: string;
  createdAt: string;
}

export interface CommercialInvoiceRecord {
  id: string;
  invoiceNumber: string;
  tenantId: string;
  schoolName: string;
  invoiceCategory:
    | 'software_acquisition'
    | 'lease_to_own'
    | 'subscription'
    | 'metered_consumption'
    | 'continuous_services'
    | 'infrastructure'
    | 'professional_services'
    | 'capacity_upgrade'
    | 'wallet_topup';
  acquisitionId?: string;
  subscriptionId?: string;
  priceBookVersionId: string;
  currency: string;
  subtotalNgn: number;
  discountNgn: number;
  vatRatePercent: number;
  vatNgn: number;
  grossTotalNgn: number;
  whtDeductedNgn: number;
  cashPaidNgn: number;
  status: 'issued' | 'paid' | 'partially_paid' | 'overdue' | 'void' | 'refunded';
  dueDate: string;
  paidAt?: string;
  paymentReference?: string;
  lineItems: CommercialQuoteLineItem[];
  createdAt: string;
}

export interface ContinuousServiceSubscriptionRecord {
  id: string;
  tenantId: string;
  schoolName: string;
  serviceId: string;
  serviceCategory: string;
  billingModel: string;
  billingUnit: string;
  rateNgn: number;
  activeQuantity: number;
  billingFrequency: string;
  renewalDate?: string;
  expiryDate?: string;
  status: 'active' | 'pending_renewal' | 'grace_period' | 'suspended';
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface PrepaidWalletRecord {
  id: string;
  tenantId: string;
  walletScope: 'operational_services' | 'messaging' | 'ai_consumption' | 'vehicle_tracking';
  currency: string;
  balanceMinor: number;
  lowBalanceThresholdMinor: number;
  transactions: Array<{
    id: string;
    transactionType: 'topup' | 'usage_debit' | 'refund_credit' | 'adjustment';
    amountMinor: number;
    balanceAfterMinor: number;
    idempotencyKey: string;
    referenceType: string;
    referenceId: string;
    description: string;
    createdAt: string;
  }>;
}

export interface WhtCreditRecord {
  id: string;
  tenantId: string;
  invoiceId: string;
  customerWhtStatus: 'wht_deducting_entity' | 'exempt_entity' | 'standard_non_deducting';
  transactionClassification: string;
  whtRatePercent: number;
  grossInvoiceNgn: number;
  vatNgn: number;
  whtDeductionNgn: number;
  cashReceivedNgn: number;
  whtCreditReceivableNgn: number;
  certificateNumber?: string;
  remittanceEvidenceRef?: string;
  reconciliationStatus: 'pending_certificate' | 'certificate_submitted' | 'verified_credit_note' | 'disputed';
  effectiveDate: string;
  verifiedBy?: string;
  verifiedAt?: string;
  createdAt: string;
}

export interface StudentOverageEventRecord {
  id: string;
  tenantId: string;
  schoolName: string;
  subscriptionId?: string;
  licensedCapacity: number;
  softGraceLimit: number;
  recordedStudentCount: number;
  overLimitStudentCount: number;
  thresholdExceededAt: string;
  noticeSentAt: string;
  noticeRecipients: string[];
  graceExpiresAt: string;
  nextTierCode: string;
  nextTierName: string;
  nextTierCapacity: number | null;
  nextTierPriceNgn: number;
  nextTermUpgradeInvoiceId?: string;
  enrolmentBlocked: false;
  status: 'notice_sent' | 'upgrade_invoiced' | 'upgraded' | 'exception_approved';
  exceptionReason?: string;
  exceptionApprovedBy?: string;
  exceptionApprovedAt?: string;
}

export interface PriceBookReviewReportRow {
  serviceId: string;
  category: string;
  description: string;
  proposedPriceNgn: number;
  unit: string;
  billingFrequency: string;
  estimatedProviderCostNgn: number;
  proposedGrossMarginNgn: number;
  proposedGrossMarginPercent: number;
  taxTreatment: string;
  priceApprovalStatus: string;
  priceSource: string;
}

interface PersistedCommercialState {
  priceBooks: AuthoritativePriceBook[];
  activePriceBookId: string;
  auditLogs: PriceChangeAuditEntry[];
  acquisitions: SoftwareAcquisitionContract[];
  subscriptions: SchoolSubscriptionContract[];
  invoices: CommercialInvoiceRecord[];
  continuousServices: ContinuousServiceSubscriptionRecord[];
  usageEvents: CommercialUsageEventRecord[];
  wallets: PrepaidWalletRecord[];
  whtCredits: WhtCreditRecord[];
  studentOverages: StudentOverageEventRecord[];
}

function roundNgn(value: number): number {
  return Math.round(value * 100) / 100;
}

function addDaysIso(dateStr: string, days: number): string {
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface AuthoritativePlanResolutionResult {
  priceBookVersionId: string;
  versionCode: string;
  currency: string;
  billingCycle: PublicCommercialBillingCycle;
  plan: PublicCommercialPlan;
  authoritativeAmountNgn: number | null;
  vatRatePercent: number;
  vatAmountNgn: number;
  grossAmountNgn: number | null;
  isCustomQuote: boolean;
}

const APPROVER_ROLES = new Set(['super_admin', 'platform_owner', 'finance_controller', 'finance_approver']);
const PUBLISHER_ROLES = new Set(['super_admin', 'platform_owner', 'finance_controller']);

export class CommercialPlatformEngine {
  private static readonly ENGINE_NAME = 'commercial_platform_engine';
  private static readonly STATE_KEY = 'registry_snapshot';

  private state: PersistedCommercialState;
  private readonly persistencePath: string | null;
  private postgresRepository: DurableEngineStateRepository | null = null;
  private billingPostgresStore: CommercialPriceBookPostgresStore | null = null;
  private defaultSyncBillingTables = false;
  private deferPersistDepth = 0;
  private hydratedFromPostgres = false;
  private lastHydratedAtMs = 0;
  private inFlightHydration: Promise<boolean> | null = null;
  private pendingDurableWriteChain: Promise<void> = Promise.resolve();
  private lastDurableWriteError: Error | null = null;
  private stateVersion = 0;

  constructor(options?: { persistencePath?: string | null; pool?: DatabasePool; syncBillingTables?: boolean }) {
    this.persistencePath =
      options?.persistencePath === undefined
        ? path.join(process.cwd(), 'data', 'commercial_billing_registry.json')
        : options.persistencePath;

    if (options?.pool) {
      this.postgresRepository = new DurableEngineStateRepository(options.pool);
      this.billingPostgresStore = new CommercialPriceBookPostgresStore(options.pool);
      this.defaultSyncBillingTables = Boolean(options.syncBillingTables);
    }

    this.state = this.loadState();
  }

  public attachPostgresPool(pool: DatabasePool, options?: { syncBillingTables?: boolean }): void {
    this.postgresRepository = new DurableEngineStateRepository(pool);
    this.billingPostgresStore = new CommercialPriceBookPostgresStore(pool);
    this.defaultSyncBillingTables = Boolean(options?.syncBillingTables);
    this.hydratedFromPostgres = false;
    this.lastHydratedAtMs = 0;
    this.inFlightHydration = null;
    this.lastDurableWriteError = null;
  }

  public detachPostgresPool(): void {
    this.postgresRepository = null;
    this.billingPostgresStore = null;
    this.defaultSyncBillingTables = false;
    this.hydratedFromPostgres = false;
    this.lastHydratedAtMs = 0;
    this.inFlightHydration = null;
  }

  public getStorageMode(): 'postgresql' | 'file_local_dev' | 'memory_ephemeral' {
    if (this.postgresRepository) return 'postgresql';
    return this.persistencePath ? 'file_local_dev' : 'memory_ephemeral';
  }

  public getStateVersion(): number {
    return this.stateVersion;
  }

  public isHydratedFromPostgres(): boolean {
    return this.hydratedFromPostgres;
  }

  /**
   * Ensures PostgreSQL durable state has been hydrated before serving live reads
   * or performing mutations, preventing cold-start races and cross-instance drift
   * in multi-replica Cloud Run deployments.
   */
  public async ensureHydrated(
    options?: DurableStateScopeOptions & { forceRefresh?: boolean; maxAgeMs?: number }
  ): Promise<boolean> {
    if (!this.postgresRepository) {
      return false;
    }
    const maxAgeMs = options?.maxAgeMs ?? 5_000;
    const isFresh =
      this.hydratedFromPostgres &&
      !options?.forceRefresh &&
      Date.now() - this.lastHydratedAtMs < maxAgeMs;
    if (isFresh) {
      return true;
    }
    if (this.inFlightHydration) {
      return this.inFlightHydration;
    }
    const run = this.hydrateFromPostgres(options).finally(() => {
      if (this.inFlightHydration === run) {
        this.inFlightHydration = null;
      }
    });
    this.inFlightHydration = run;
    return run;
  }

  public async hydrateFromPostgres(options?: DurableStateScopeOptions): Promise<boolean> {
    if (!this.postgresRepository) {
      throw new Error('CommercialPlatformEngine PostgreSQL repository is not attached.');
    }
    await this.flushPendingDurableWrites();
    const record = await this.postgresRepository.readState<PersistedCommercialState>(
      CommercialPlatformEngine.ENGINE_NAME,
      CommercialPlatformEngine.STATE_KEY,
      options
    );
    if (record && record.payload && Array.isArray(record.payload.priceBooks) && record.payload.priceBooks.length > 0) {
      this.state = this.normalizeLoadedState(record.payload);
      this.stateVersion = record.version;
      this.hydratedFromPostgres = true;
      this.lastHydratedAtMs = Date.now();
      return true;
    }

    // Fallback: hydrate from normalized relational billing.price_book_* tables if populated
    if (this.billingPostgresStore) {
      try {
        const relational = await this.billingPostgresStore.loadAuthoritativePriceBooks();
        if (relational.priceBooks.length > 0) {
          const base = this.emptyState();
          const published = relational.priceBooks.find(pb => pb.status === 'published');
          base.priceBooks = relational.priceBooks;
          base.activePriceBookId = (published || relational.priceBooks[relational.priceBooks.length - 1]).id;
          base.auditLogs = relational.auditLogs;
          this.state = this.normalizeLoadedState(base);
          this.hydratedFromPostgres = true;
          this.lastHydratedAtMs = Date.now();
          return true;
        }
      } catch {
        // Relational tables may not be seeded yet; keep fail-closed initial draft state
      }
    }

    this.hydratedFromPostgres = true;
    this.lastHydratedAtMs = Date.now();
    return false;
  }

  public async persistToPostgresNow(
    options?: DurableStateScopeOptions & {
      expectedVersion?: number;
      syncBillingTables?: boolean;
      targetVersionId?: string;
    }
  ): Promise<number> {
    if (!this.postgresRepository) {
      throw new Error('CommercialPlatformEngine PostgreSQL repository is not attached.');
    }
    await this.flushPendingDurableWrites();
    const snapshot = JSON.parse(JSON.stringify(this.state)) as PersistedCommercialState;
    const saved = await this.postgresRepository.upsertSnapshot(
      CommercialPlatformEngine.ENGINE_NAME,
      CommercialPlatformEngine.STATE_KEY,
      snapshot,
      options
    );
    this.stateVersion = saved.version;
    this.hydratedFromPostgres = true;
    this.lastHydratedAtMs = Date.now();

    const shouldSyncBilling =
      options?.syncBillingTables ?? this.defaultSyncBillingTables;
    if (shouldSyncBilling && this.billingPostgresStore) {
      const targetBook =
        (options?.targetVersionId ? this.getPriceBookById(options.targetVersionId) : undefined) ||
        this.getPublishedPriceBook() ||
        this.getWorkingDraftPriceBook() ||
        this.getActivePriceBook();
      if (targetBook) {
        await this.billingPostgresStore.syncPriceBookVersionAtomic(
          targetBook,
          this.state.auditLogs.filter(a => a.priceBookVersionId === targetBook.id).slice(0, 10)
        );
      }
    }
    return saved.version;
  }

  /**
   * Executes a state mutation and awaits durable PostgreSQL persistence before
   * resolving. Rolls back in-memory state completely if PostgreSQL fails or
   * rejects the write (optimistic concurrency conflict / connectivity error).
   */
  public async executeDurableMutation<T>(
    mutator: () => T,
    options?: DurableStateScopeOptions & {
      expectedVersion?: number;
      syncBillingTables?: boolean;
      resolveTargetVersionId?: (result: T) => string | undefined;
    }
  ): Promise<T> {
    if (!this.postgresRepository) {
      return mutator();
    }
    await this.flushPendingDurableWrites();
    const rollbackSnapshot = JSON.parse(JSON.stringify(this.state)) as PersistedCommercialState;
    const prevVersion = this.stateVersion;
    this.deferPersistDepth += 1;
    let result: T;
    try {
      result = mutator();
    } catch (err) {
      this.deferPersistDepth -= 1;
      this.state = rollbackSnapshot;
      this.stateVersion = prevVersion;
      throw err;
    }
    this.deferPersistDepth -= 1;

    try {
      const targetVersionId = options?.resolveTargetVersionId?.(result);
      await this.persistToPostgresNow({
        ...options,
        targetVersionId
      });
      return result;
    } catch (err) {
      this.state = rollbackSnapshot;
      this.stateVersion = prevVersion;
      throw err;
    }
  }

  public async flushPendingDurableWrites(): Promise<void> {
    await this.pendingDurableWriteChain;
    if (this.lastDurableWriteError) {
      const err = this.lastDurableWriteError;
      this.lastDurableWriteError = null;
      throw err;
    }
  }

  private emptyState(): PersistedCommercialState {
    const draft = createInitialNigeriaDraftPriceBook();
    return {
      priceBooks: [draft],
      activePriceBookId: draft.id,
      auditLogs: [],
      acquisitions: [],
      subscriptions: [],
      invoices: [],
      continuousServices: [],
      usageEvents: [],
      wallets: [],
      whtCredits: [],
      studentOverages: []
    };
  }

  private normalizeLoadedState(loaded: PersistedCommercialState): PersistedCommercialState {
    const defaultDraft = createInitialNigeriaDraftPriceBook();
    const defaultPlanItems = defaultDraft.items.filter(i => i.itemCategory === 'subscription_plan');
    for (const book of loaded.priceBooks) {
      if (book.status === 'draft' && !book.items.some(i => i.itemCategory === 'subscription_plan')) {
        book.items = [...defaultPlanItems.map(i => ({ ...i })), ...book.items];
      }
    }
    return loaded;
  }

  private loadState(): PersistedCommercialState {
    if (!this.postgresRepository && !isProductionPersistenceMode() && this.persistencePath && fs.existsSync(this.persistencePath)) {
      try {
        const raw = fs.readFileSync(this.persistencePath, 'utf8');
        const parsed = JSON.parse(raw) as PersistedCommercialState;
        if (parsed && Array.isArray(parsed.priceBooks) && parsed.priceBooks.length > 0) {
          return this.normalizeLoadedState(parsed);
        }
      } catch {
        // Fall back to fresh initial draft price book if file is corrupt.
      }
    }

    return this.emptyState();
  }

  private assertPersistenceWritable(): void {
    if (this.postgresRepository) return;
    if (!this.persistencePath) return;
    assertDurablePersistenceAllowed('CommercialPlatformEngine', this.persistencePath);
  }

  private persist(): void {
    if (this.deferPersistDepth > 0) return;
    if (this.postgresRepository) {
      const repo = this.postgresRepository;
      const snapshot = JSON.parse(JSON.stringify(this.state)) as PersistedCommercialState;
      this.pendingDurableWriteChain = this.pendingDurableWriteChain
        .then(async () => {
          const saved = await repo.upsertSnapshot(
            CommercialPlatformEngine.ENGINE_NAME,
            CommercialPlatformEngine.STATE_KEY,
            snapshot
          );
          this.stateVersion = saved.version;
          this.hydratedFromPostgres = true;
          this.lastHydratedAtMs = Date.now();
        })
        .catch(err => {
          this.lastDurableWriteError = err instanceof Error ? err : new Error(String(err));
        });
      return;
    }

    if (!this.persistencePath) return;
    assertDurablePersistenceAllowed('CommercialPlatformEngine', this.persistencePath);
    const dir = path.dirname(this.persistencePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this.persistencePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  private appendAudit(entry: Omit<PriceChangeAuditEntry, 'id' | 'createdAt'>, deferPersist = false): PriceChangeAuditEntry {
    this.assertPersistenceWritable();
    const full: PriceChangeAuditEntry = {
      ...entry,
      id: `aud_${randomUUID().slice(0, 12)}`,
      createdAt: new Date().toISOString()
    };
    this.state.auditLogs.unshift(full);
    if (!deferPersist) {
      this.persist();
    }
    return full;
  }

  // ===========================================================================
  // 1. AUTHORITATIVE PRICE BOOK, LIFECYCLE GOVERNANCE & PUBLIC SANITIZATION
  // ===========================================================================
  /**
   * Returns ONLY the currently active published price book version.
   * Strictly returns null when no price book has been approved and published.
   */
  public getPublishedPriceBook(): AuthoritativePriceBook | null {
    return this.state.priceBooks.find(pb => pb.status === 'published') || null;
  }

  /**
   * Returns the latest non-published working version (draft, pending_approval,
   * approved, or rejected), or null if only published/superseded versions exist.
   */
  public getWorkingDraftPriceBook(): AuthoritativePriceBook | null {
    const candidates = this.state.priceBooks.filter(pb =>
      pb.status === 'draft' ||
      pb.status === 'pending_approval' ||
      pb.status === 'approved' ||
      pb.status === 'rejected'
    );
    return candidates.length > 0 ? candidates[candidates.length - 1] : null;
  }

  /**
   * Returns the active commercial price book for internal pricing operations:
   * prefers the published price book when one exists; otherwise falls back to
   * activePriceBookId (supporting pre-publication internal administration/tests).
   * Public endpoints MUST NEVER call this directly — use getPublicCommercialCatalog().
   */
  public getActivePriceBook(): AuthoritativePriceBook {
    const published = this.getPublishedPriceBook();
    if (published) return published;
    const found = this.state.priceBooks.find(pb => pb.id === this.state.activePriceBookId);
    return found || this.state.priceBooks[0];
  }

  public getPriceBookById(versionId: string): AuthoritativePriceBook | undefined {
    return this.state.priceBooks.find(pb => pb.id === versionId);
  }

  public getAllPriceBooks(): AuthoritativePriceBook[] {
    return this.state.priceBooks;
  }

  public getPriceBookVersionSummaries(): PriceBookVersionSummary[] {
    return [...this.state.priceBooks].reverse().map(pb => ({
      id: pb.id,
      versionCode: pb.versionCode,
      marketCode: pb.marketCode,
      currency: pb.currency,
      status: pb.status,
      itemCount: pb.items.filter(i => i.isActive).length,
      effectiveFrom: pb.effectiveFrom,
      createdBy: pb.createdBy,
      submittedBy: pb.submittedBy,
      submittedAt: pb.submittedAt,
      approvedBy: pb.approvedBy,
      approvedAt: pb.approvedAt,
      rejectedBy: pb.rejectedBy,
      rejectedAt: pb.rejectedAt,
      rejectionReason: pb.rejectionReason,
      publishedBy: pb.publishedBy,
      publishedAt: pb.publishedAt,
      supersededAt: pb.supersededAt,
      supersededByVersionId: pb.supersededByVersionId,
      parentVersionId: pb.parentVersionId,
      changeReason: pb.changeReason
    }));
  }

  public getAuditLogs(): PriceChangeAuditEntry[] {
    return this.state.auditLogs;
  }

  private nextVersionCode(marketCode: string): string {
    const year = new Date().getUTCFullYear();
    const seq = this.state.priceBooks.length + 1;
    return `${marketCode}-${year}.${seq}-DRAFT`;
  }

  /**
   * Creates a new draft price book version cloned from the specified base
   * version (or the active published version / latest version). Never modifies
   * any published or historical version.
   */
  public createDraftPriceBookVersion(actor: {
    id: string;
    email: string;
    reason: string;
    versionCode?: string;
    baseVersionId?: string;
  }): AuthoritativePriceBook {
    this.assertPersistenceWritable();
    const base =
      (actor.baseVersionId ? this.getPriceBookById(actor.baseVersionId) : null) ||
      this.getPublishedPriceBook() ||
      this.getActivePriceBook();

    const cloned = JSON.parse(JSON.stringify(base)) as AuthoritativePriceBook;
    const nowIso = new Date().toISOString();
    const newId = `pb_${cloned.marketCode.toLowerCase()}_${randomUUID().slice(0, 10)}`;
    const versionCode = (actor.versionCode || '').trim() || this.nextVersionCode(cloned.marketCode);
    if (this.state.priceBooks.some(pb => pb.versionCode === versionCode)) {
      throw new Error(`PRICE_BOOK_VERSION_EXISTS: Version code '${versionCode}' already exists.`);
    }

    cloned.id = newId;
    cloned.versionCode = versionCode;
    cloned.status = 'draft';
    cloned.parentVersionId = base.id;
    cloned.effectiveFrom = nowIso;
    cloned.changeReason = actor.reason || `New draft cloned from ${base.versionCode}`;
    cloned.createdBy = actor.email;
    delete cloned.submittedBy;
    delete cloned.submittedAt;
    delete cloned.approvedBy;
    delete cloned.approvedAt;
    delete cloned.rejectedBy;
    delete cloned.rejectedAt;
    delete cloned.rejectionReason;
    delete cloned.publishedBy;
    delete cloned.publishedAt;
    delete cloned.supersededAt;
    delete cloned.supersededByVersionId;

    cloned.items = cloned.items.map(item => ({
      ...item,
      approvalStatus: DRAFT_PENDING_FINANCE_SIGN_OFF,
      approvedBy: undefined
    }));

    this.state.priceBooks.push(cloned);
    this.appendAudit(
      {
        priceBookVersionId: cloned.id,
        targetCategory: 'price_book_version',
        targetId: cloned.versionCode,
        targetName: `Price Book Version ${cloned.versionCode}`,
        action: 'version_created',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: cloned.changeReason,
        previousSnapshot: { baseVersionId: base.id, baseVersionCode: base.versionCode },
        newSnapshot: { id: cloned.id, versionCode: cloned.versionCode, status: cloned.status }
      },
      true
    );
    this.persist();
    return cloned;
  }

  /**
   * Resolves the mutable working draft version for any administrative pricing
   * edit. Strictly prevents mutating a published, superseded, archived,
   * pending_approval, or approved version in-place.
   */
  private getMutableDraftPriceBook(actor: { id: string; email: string; reason?: string }): AuthoritativePriceBook {
    const working = this.getWorkingDraftPriceBook();
    if (working) {
      if (working.status === 'pending_approval') {
        throw new Error(
          'PRICE_BOOK_VERSION_LOCKED: Working price book version is pending Finance approval. Reject it or create a new draft before editing.'
        );
      }
      if (working.status === 'approved') {
        // Re-opening an approved (un-published) version for further edits resets it to draft so it must be re-approved!
        working.status = 'draft';
        delete working.approvedBy;
        delete working.approvedAt;
        delete working.submittedBy;
        delete working.submittedAt;
      } else if (working.status === 'rejected') {
        working.status = 'draft';
      }
      return working;
    }

    // Only published/historical versions exist: automatically fork a new draft version
    // so the live published price book is NEVER mutated in-place.
    return this.createDraftPriceBookVersion({
      id: actor.id,
      email: actor.email,
      reason: actor.reason || 'Draft created for administrative pricing update'
    });
  }

  public submitPriceBookVersion(
    versionId: string,
    actor: { id: string; email: string; reason: string }
  ): AuthoritativePriceBook {
    this.assertPersistenceWritable();
    const book = this.getPriceBookById(versionId);
    if (!book) throw new Error(`Price book version not found: ${versionId}`);
    if (book.status !== 'draft' && book.status !== 'rejected') {
      throw new Error(
        `INVALID_LIFECYCLE_TRANSITION: Only draft or rejected price books can be submitted for approval (current status: ${book.status}).`
      );
    }
    if (book.items.filter(i => i.isActive).length === 0) {
      throw new Error('PRICE_BOOK_EMPTY: Cannot submit an empty price book for approval.');
    }

    const previous = { status: book.status, versionCode: book.versionCode };
    const nowIso = new Date().toISOString();
    book.status = 'pending_approval';
    book.submittedBy = actor.email;
    book.submittedAt = nowIso;
    book.changeReason = actor.reason || book.changeReason;
    delete book.rejectedBy;
    delete book.rejectedAt;
    delete book.rejectionReason;
    for (const item of book.items) {
      if (item.isActive) {
        item.approvalStatus = 'PENDING APPROVAL';
      }
    }

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: 'price_book_version',
        targetId: book.versionCode,
        targetName: `Price Book ${book.versionCode}`,
        action: 'approval_submitted',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: actor.reason || 'Submitted draft price book for Finance approval',
        previousSnapshot: previous,
        newSnapshot: { status: book.status, submittedBy: book.submittedBy, submittedAt: book.submittedAt }
      },
      true
    );
    this.persist();
    return book;
  }

  public approvePriceBookVersion(
    versionId: string,
    actor: { id: string; email: string; role?: string; reason: string }
  ): AuthoritativePriceBook {
    this.assertPersistenceWritable();
    if (actor.role && !APPROVER_ROLES.has(actor.role.toLowerCase())) {
      throw new Error('FORBIDDEN_APPROVER_ROLE: Only Finance or Super Admin approvers may approve a price book version.');
    }
    const book = this.getPriceBookById(versionId);
    if (!book) throw new Error(`Price book version not found: ${versionId}`);
    if (book.status !== 'pending_approval') {
      throw new Error(
        `INVALID_LIFECYCLE_TRANSITION: Only pending_approval price books can be approved (current status: ${book.status}).`
      );
    }
    const approverEmail = actor.email.trim().toLowerCase();
    const makerEmails = new Set<string>(
      [book.submittedBy, book.createdBy]
        .filter((e): e is string => Boolean(e))
        .map(e => e.trim().toLowerCase())
    );
    if (makerEmails.has(approverEmail)) {
      throw new Error(
        'DUAL_APPROVAL_REQUIRED: Maker-checker policy requires a distinct Finance or Super Admin approver different from the creator/submitter.'
      );
    }

    const previous = { status: book.status, submittedBy: book.submittedBy };
    const nowIso = new Date().toISOString();
    book.status = 'approved';
    book.approvedBy = actor.email;
    book.approvedAt = nowIso;
    book.changeReason = actor.reason || 'Finance approval sign-off completed';
    for (const item of book.items) {
      if (item.isActive) {
        item.approvalStatus = 'APPROVED';
        item.approvedBy = actor.email;
      }
    }

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: 'price_book_version',
        targetId: book.versionCode,
        targetName: `Price Book ${book.versionCode}`,
        action: 'version_approved',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: book.changeReason,
        previousSnapshot: previous,
        newSnapshot: { status: book.status, approvedBy: book.approvedBy, approvedAt: book.approvedAt }
      },
      true
    );
    this.persist();
    return book;
  }

  public rejectPriceBookVersion(
    versionId: string,
    actor: { id: string; email: string; role?: string; reason: string }
  ): AuthoritativePriceBook {
    this.assertPersistenceWritable();
    if (actor.role && !APPROVER_ROLES.has(actor.role.toLowerCase())) {
      throw new Error('FORBIDDEN_APPROVER_ROLE: Only Finance or Super Admin approvers may reject a price book version.');
    }
    const trimmedReason = (actor.reason || '').trim();
    if (trimmedReason.length < 3) {
      throw new Error('REJECTION_REASON_REQUIRED: Provide a clear reason when rejecting a price book version.');
    }
    const book = this.getPriceBookById(versionId);
    if (!book) throw new Error(`Price book version not found: ${versionId}`);
    if (book.status !== 'pending_approval') {
      throw new Error(
        `INVALID_LIFECYCLE_TRANSITION: Only pending_approval price books can be rejected (current status: ${book.status}).`
      );
    }

    const previous = { status: book.status, submittedBy: book.submittedBy };
    const nowIso = new Date().toISOString();
    book.status = 'rejected';
    book.rejectedBy = actor.email;
    book.rejectedAt = nowIso;
    book.rejectionReason = trimmedReason;
    for (const item of book.items) {
      if (item.isActive) {
        item.approvalStatus = 'REJECTED';
      }
    }

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: 'price_book_version',
        targetId: book.versionCode,
        targetName: `Price Book ${book.versionCode}`,
        action: 'version_rejected',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: trimmedReason,
        previousSnapshot: previous,
        newSnapshot: { status: book.status, rejectedBy: book.rejectedBy, rejectionReason: trimmedReason },
        impactSummary: { activePublishedCatalogAffected: false }
      },
      true
    );
    this.persist();
    return book;
  }

  /**
   * Atomically publishes an approved price book version and supersedes any
   * previously published version. If persistence fails, rolls back in-memory
   * state completely so no partial publication state is left behind.
   */
  public publishPriceBookVersion(
    versionId: string,
    actor: { id: string; email: string; role?: string; reason: string },
    internalOptions?: { deferPersist?: boolean }
  ): { published: AuthoritativePriceBook; superseded?: AuthoritativePriceBook } {
    this.assertPersistenceWritable();
    if (actor.role && !PUBLISHER_ROLES.has(actor.role.toLowerCase())) {
      throw new Error('FORBIDDEN_PUBLISHER_ROLE: Only authorized Super Admin or Finance Controller accounts may publish a price book.');
    }
    const book = this.getPriceBookById(versionId);
    if (!book) throw new Error(`Price book version not found: ${versionId}`);
    if (book.status !== 'approved') {
      throw new Error(
        `INVALID_LIFECYCLE_TRANSITION: Only Finance-approved price books can be published (current status: ${book.status}).`
      );
    }

    const rollbackSnapshot = JSON.parse(JSON.stringify(this.state)) as PersistedCommercialState;
    try {
      const nowIso = new Date().toISOString();
      const priorPublished = this.state.priceBooks.find(pb => pb.status === 'published' && pb.id !== book.id);
      if (priorPublished) {
        priorPublished.status = 'superseded';
        priorPublished.supersededAt = nowIso;
        priorPublished.supersededByVersionId = book.id;
        priorPublished.effectiveTo = nowIso;
        for (const oldItem of priorPublished.items) {
          if (oldItem.approvalStatus === 'PUBLISHED') {
            oldItem.approvalStatus = 'SUPERSEDED';
          }
        }
        this.appendAudit(
          {
            priceBookVersionId: priorPublished.id,
            targetCategory: 'price_book_version',
            targetId: priorPublished.versionCode,
            targetName: `Price Book ${priorPublished.versionCode}`,
            action: 'version_superseded',
            actorId: actor.id,
            actorEmail: actor.email,
            changeReason: `Superseded by publication of ${book.versionCode}`,
            previousSnapshot: { status: 'published' },
            newSnapshot: { status: 'superseded', supersededByVersionId: book.id, supersededAt: nowIso }
          },
          true
        );
      }

      book.status = 'published';
      book.publishedBy = actor.email;
      book.publishedAt = nowIso;
      if (book.versionCode.endsWith('-DRAFT')) {
        book.versionCode = book.versionCode.replace(/-DRAFT$/, '');
      }
      for (const item of book.items) {
        if (item.isActive) {
          item.approvalStatus = 'PUBLISHED';
        }
      }
      this.state.activePriceBookId = book.id;

      this.appendAudit(
        {
          priceBookVersionId: book.id,
          targetCategory: 'price_book_version',
          targetId: book.versionCode,
          targetName: `Price Book ${book.versionCode}`,
          action: 'version_published',
          actorId: actor.id,
          actorEmail: actor.email,
          changeReason: actor.reason || 'Published approved price book to public commercial catalog',
          previousSnapshot: { status: 'approved', priorPublishedId: priorPublished?.id || null },
          newSnapshot: { status: 'published', publishedBy: actor.email, publishedAt: nowIso, versionCode: book.versionCode },
          impactSummary: {
            existingSignedContractsRewritten: 0,
            publicCatalogUpdatedAtomically: true,
            supersededVersionId: priorPublished?.id || null
          }
        },
        true
      );

      if (!internalOptions?.deferPersist) {
        this.persist();
      }
      return { published: book, superseded: priorPublished };
    } catch (err) {
      // Atomic rollback on persistence failure
      this.state = rollbackSnapshot;
      throw err;
    }
  }

  /**
   * Async durable publish variant that awaits PostgreSQL persistence with
   * optional optimistic concurrency locking (`expectedVersion`) and rolls back
   * in-memory state if PostgreSQL rejects or fails the transaction.
   */
  public async publishPriceBookVersionDurable(
    versionId: string,
    actor: { id: string; email: string; role?: string; reason: string },
    options?: DurableStateScopeOptions & { expectedVersion?: number; syncBillingTables?: boolean }
  ): Promise<{ published: AuthoritativePriceBook; superseded?: AuthoritativePriceBook; stateVersion: number }> {
    if (this.postgresRepository) {
      await this.flushPendingDurableWrites();
    }
    const rollbackSnapshot = JSON.parse(JSON.stringify(this.state)) as PersistedCommercialState;
    const prevVersion = this.stateVersion;
    try {
      const result = this.publishPriceBookVersion(versionId, actor, {
        deferPersist: Boolean(this.postgresRepository)
      });
      if (this.postgresRepository) {
        const nextVersion = await this.persistToPostgresNow({
          ...options,
          targetVersionId: result.published.id
        });
        return { ...result, stateVersion: nextVersion };
      }
      return { ...result, stateVersion: this.stateVersion };
    } catch (err) {
      this.state = rollbackSnapshot;
      this.stateVersion = prevVersion;
      throw err;
    }
  }

  public upsertPriceBookItem(
    item: PriceBookItem,
    actor: { id: string; email: string; reason: string }
  ): PriceBookItem {
    this.assertPersistenceWritable();
    const book = this.getMutableDraftPriceBook(actor);
    const idx = book.items.findIndex(existing => existing.serviceId === item.serviceId || existing.id === item.id);
    const previous = idx >= 0 ? { ...book.items[idx] } : undefined;
    const normalizedItem: PriceBookItem = { ...item };
    if (normalizedItem.itemCategory === 'subscription_plan') {
      if (normalizedItem.billingFrequency === 'annual') {
        if (
          previous &&
          normalizedItem.amountNgn !== previous.amountNgn &&
          normalizedItem.annualPriceNgn === previous.annualPriceNgn
        ) {
          normalizedItem.annualPriceNgn = normalizedItem.amountNgn;
        } else if (
          previous &&
          typeof normalizedItem.annualPriceNgn === 'number' &&
          normalizedItem.annualPriceNgn !== previous.annualPriceNgn &&
          normalizedItem.amountNgn === previous.amountNgn
        ) {
          normalizedItem.amountNgn = normalizedItem.annualPriceNgn;
        } else if (normalizedItem.annualPriceNgn === undefined && normalizedItem.amountNgn > 0) {
          normalizedItem.annualPriceNgn = normalizedItem.amountNgn;
        }
      } else if (normalizedItem.billingFrequency === 'monthly') {
        if (
          previous &&
          normalizedItem.amountNgn !== previous.amountNgn &&
          normalizedItem.annualPriceNgn === previous.annualPriceNgn
        ) {
          if (
            typeof normalizedItem.monthlyPriceNgn === 'number' &&
            normalizedItem.amountNgn !== normalizedItem.monthlyPriceNgn &&
            normalizedItem.amountNgn > normalizedItem.monthlyPriceNgn
          ) {
            normalizedItem.annualPriceNgn = normalizedItem.amountNgn;
          } else if (normalizedItem.monthlyPriceNgn === previous.monthlyPriceNgn) {
            normalizedItem.monthlyPriceNgn = normalizedItem.amountNgn;
          }
        } else if (
          previous &&
          typeof normalizedItem.monthlyPriceNgn === 'number' &&
          normalizedItem.monthlyPriceNgn !== previous.monthlyPriceNgn &&
          normalizedItem.amountNgn === previous.amountNgn
        ) {
          normalizedItem.amountNgn = normalizedItem.monthlyPriceNgn;
        }
      }
    }
    const nextItem: PriceBookItem = {
      ...normalizedItem,
      id: normalizedItem.id || `item_${randomUUID().slice(0, 10)}`,
      version: previous ? previous.version + 1 : 1,
      approvalStatus: DRAFT_PENDING_FINANCE_SIGN_OFF,
      approvedBy: undefined,
      changeReason: actor.reason || normalizedItem.changeReason || 'Admin price update',
      createdBy: actor.email
    };

    if (idx >= 0) {
      book.items[idx] = nextItem;
    } else {
      book.items.push(nextItem);
    }

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: nextItem.itemCategory,
        targetId: nextItem.serviceId,
        targetName: nextItem.displayName,
        action: previous ? 'price_updated' : 'price_created',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: actor.reason || 'Admin price update',
        previousSnapshot: previous ? (previous as unknown as Record<string, unknown>) : undefined,
        newSnapshot: nextItem as unknown as Record<string, unknown>,
        impactSummary: {
          existingSignedContractsRewritten: 0,
          affectsNewOrdersAndRenewalsOnly: true,
          draftVersionCode: book.versionCode
        }
      },
      true
    );

    this.persist();
    return nextItem;
  }

  public archivePriceBookItem(
    serviceId: string,
    actor: { id: string; email: string; reason: string }
  ): PriceBookItem {
    this.assertPersistenceWritable();
    const book = this.getMutableDraftPriceBook(actor);
    const idx = book.items.findIndex(existing => existing.serviceId === serviceId || existing.id === serviceId);
    if (idx < 0) throw new Error(`Price book item not found: ${serviceId}`);
    const previous = { ...book.items[idx] };
    const archived: PriceBookItem = {
      ...book.items[idx],
      isActive: false,
      approvalStatus: 'ARCHIVED',
      version: previous.version + 1,
      changeReason: actor.reason || 'Item archived in draft price book',
      createdBy: actor.email
    };
    book.items[idx] = archived;

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: archived.itemCategory,
        targetId: archived.serviceId,
        targetName: archived.displayName,
        action: 'price_archived',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: archived.changeReason,
        previousSnapshot: previous as unknown as Record<string, unknown>,
        newSnapshot: archived as unknown as Record<string, unknown>
      },
      true
    );

    this.persist();
    return archived;
  }

  public approvePriceBookItem(
    serviceId: string,
    actor: { id: string; email: string; reason: string; publishImmediately?: boolean }
  ): PriceBookItem {
    this.assertPersistenceWritable();
    const book = this.getWorkingDraftPriceBook() || this.getActivePriceBook();
    const item = book.items.find(i => i.serviceId === serviceId);
    if (!item) throw new Error(`Price book item not found: ${serviceId}`);
    if (item.createdBy && item.createdBy.toLowerCase() === actor.email.toLowerCase()) {
      throw new Error('DUAL_APPROVAL_REQUIRED: Checker approving a price item must differ from maker who last edited it.');
    }
    const prev = { ...item };
    item.approvalStatus = actor.publishImmediately ? 'PUBLISHED' : 'APPROVED';
    item.approvedBy = actor.email;
    item.changeReason = actor.reason || 'Finance sign-off approved';

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: item.itemCategory,
        targetId: item.serviceId,
        targetName: item.displayName,
        action: actor.publishImmediately ? 'version_published' : 'version_approved',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: item.changeReason,
        previousSnapshot: prev as unknown as Record<string, unknown>,
        newSnapshot: item as unknown as Record<string, unknown>
      },
      true
    );

    this.persist();
    return item;
  }

  public updateSchedulePolicy(
    patch: {
      annualDiscountPercent?: number;
      monthlyInstalmentSurchargePercent?: number;
      monthlyInstalmentsPerTerm?: number;
      termsPerAcademicYear?: number;
      roundingPolicy?: AuthoritativePriceBook['roundingPolicy'];
    },
    actor: { id: string; email: string; reason: string }
  ): AuthoritativePriceBook {
    this.assertPersistenceWritable();
    const book = this.getMutableDraftPriceBook(actor);
    const prev = {
      annualDiscountPercent: book.annualDiscountPercent,
      monthlyInstalmentSurchargePercent: book.monthlyInstalmentSurchargePercent,
      monthlyInstalmentsPerTerm: book.monthlyInstalmentsPerTerm,
      termsPerAcademicYear: book.termsPerAcademicYear,
      roundingPolicy: book.roundingPolicy
    };
    if (patch.annualDiscountPercent !== undefined) book.annualDiscountPercent = patch.annualDiscountPercent;
    if (patch.monthlyInstalmentSurchargePercent !== undefined) book.monthlyInstalmentSurchargePercent = patch.monthlyInstalmentSurchargePercent;
    if (patch.monthlyInstalmentsPerTerm !== undefined) book.monthlyInstalmentsPerTerm = patch.monthlyInstalmentsPerTerm;
    if (patch.termsPerAcademicYear !== undefined) book.termsPerAcademicYear = patch.termsPerAcademicYear;
    if (patch.roundingPolicy !== undefined) book.roundingPolicy = patch.roundingPolicy;

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: 'payment_schedule_policy',
        targetId: book.id,
        targetName: `${book.versionCode} Payment Schedule Policy`,
        action: 'discount_updated',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: actor.reason || 'Updated annual discount / instalment surcharge policy',
        previousSnapshot: prev,
        newSnapshot: {
          annualDiscountPercent: book.annualDiscountPercent,
          monthlyInstalmentSurchargePercent: book.monthlyInstalmentSurchargePercent,
          monthlyInstalmentsPerTerm: book.monthlyInstalmentsPerTerm,
          termsPerAcademicYear: book.termsPerAcademicYear,
          roundingPolicy: book.roundingPolicy
        }
      },
      true
    );
    this.persist();
    return book;
  }

  public upsertTaxRule(
    rule: TaxPolicyRule,
    actor: { id: string; email: string; reason: string }
  ): TaxPolicyRule {
    this.assertPersistenceWritable();
    const book = this.getMutableDraftPriceBook(actor);
    const idx = book.taxRules.findIndex(r => r.id === rule.id || (r.ruleCode === rule.ruleCode && r.effectiveFrom === rule.effectiveFrom));
    const prev = idx >= 0 ? { ...book.taxRules[idx] } : undefined;
    const saved: TaxPolicyRule = { ...rule, id: rule.id || `tax_${randomUUID().slice(0, 8)}`, createdBy: actor.email };
    if (idx >= 0) book.taxRules[idx] = saved;
    else book.taxRules.push(saved);

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: 'tax_policy',
        targetId: saved.ruleCode,
        targetName: `${saved.taxType} ${saved.ruleCode}`,
        action: 'tax_rule_updated',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: actor.reason || 'Updated Nigerian tax rule',
        previousSnapshot: prev as unknown as Record<string, unknown> | undefined,
        newSnapshot: saved as unknown as Record<string, unknown>
      },
      true
    );
    this.persist();
    return saved;
  }

  public upsertPromoOffer(
    promo: CommercialPromoOffer,
    actor: { id: string; email: string; reason: string }
  ): CommercialPromoOffer {
    this.assertPersistenceWritable();
    const book = this.getMutableDraftPriceBook(actor);
    const idx = book.promoOffers.findIndex(p => p.id === promo.id || p.code.toUpperCase() === promo.code.toUpperCase());
    const prev = idx >= 0 ? { ...book.promoOffers[idx] } : undefined;
    const saved: CommercialPromoOffer = {
      ...promo,
      id: promo.id || `promo_${randomUUID().slice(0, 8)}`,
      code: promo.code.trim().toUpperCase()
    };
    if (idx >= 0) book.promoOffers[idx] = saved;
    else book.promoOffers.push(saved);

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: 'promo_offer',
        targetId: saved.code,
        targetName: saved.title,
        action: 'discount_updated',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: actor.reason || 'Updated promo offer',
        previousSnapshot: prev as unknown as Record<string, unknown> | undefined,
        newSnapshot: saved as unknown as Record<string, unknown>
      },
      true
    );
    this.persist();
    return saved;
  }

  public deletePromoOffer(
    promoIdOrCode: string,
    actor: { id: string; email: string; reason: string }
  ): CommercialPromoOffer {
    this.assertPersistenceWritable();
    const book = this.getMutableDraftPriceBook(actor);
    const key = promoIdOrCode.trim().toUpperCase();
    const idx = book.promoOffers.findIndex(p => p.id === promoIdOrCode || p.code.toUpperCase() === key);
    if (idx < 0) throw new Error(`Promo offer not found: ${promoIdOrCode}`);
    const [removed] = book.promoOffers.splice(idx, 1);

    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: 'promo_offer',
        targetId: removed.code,
        targetName: removed.title,
        action: 'promo_deleted',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: actor.reason || 'Removed promo offer from draft price book',
        previousSnapshot: removed as unknown as Record<string, unknown>,
        newSnapshot: { deleted: true, code: removed.code }
      },
      true
    );
    this.persist();
    return removed;
  }

  public updateStudentOveragePolicy(
    policy: Partial<StudentOveragePolicyConfig>,
    actor: { id: string; email: string; reason: string }
  ): StudentOveragePolicyConfig {
    this.assertPersistenceWritable();
    const book = this.getMutableDraftPriceBook(actor);
    const prev = { ...book.studentOveragePolicy };
    book.studentOveragePolicy = {
      ...book.studentOveragePolicy,
      ...policy,
      blockMidTermEnrolment: false // Mandatory safeguard: never block mid-term enrolment
    };
    this.appendAudit(
      {
        priceBookVersionId: book.id,
        targetCategory: 'student_overage_policy',
        targetId: 'default',
        targetName: 'Student Capacity Soft Grace Policy',
        action: 'overage_policy_updated',
        actorId: actor.id,
        actorEmail: actor.email,
        changeReason: actor.reason || 'Updated student over-limit soft grace policy',
        previousSnapshot: prev as unknown as Record<string, unknown>,
        newSnapshot: book.studentOveragePolicy as unknown as Record<string, unknown>
      },
      true
    );
    this.persist();
    return book.studentOveragePolicy;
  }

  private sanitizePublicItem(item: PriceBookItem): PublicCommercialCatalogItem {
    return {
      serviceId: item.serviceId,
      itemCategory: item.itemCategory,
      ...(item.canonicalSuiteId ? { canonicalSuiteId: item.canonicalSuiteId } : {}),
      ...(item.canonicalFeatureId ? { canonicalFeatureId: item.canonicalFeatureId } : {}),
      ...(item.parentSuiteId ? { parentSuiteId: item.parentSuiteId } : {}),
      displayName: item.displayName,
      description: item.description,
      currency: item.currency,
      billingModel: item.billingModel,
      billingUnit: item.billingUnit,
      billingFrequency: item.billingFrequency,
      amountNgn: item.amountNgn,
      ...(item.monthlyPriceNgn !== undefined ? { monthlyPriceNgn: item.monthlyPriceNgn } : {}),
      ...(item.threeTermPriceNgn !== undefined ? { threeTermPriceNgn: item.threeTermPriceNgn } : {}),
      ...(item.annualPriceNgn !== undefined ? { annualPriceNgn: item.annualPriceNgn } : {}),
      ...(item.oneTimeAcquisitionNgn !== undefined ? { oneTimeAcquisitionNgn: item.oneTimeAcquisitionNgn } : {}),
      ...(item.leaseToOwnPriceNgn !== undefined ? { leaseToOwnPriceNgn: item.leaseToOwnPriceNgn } : {}),
      ...(item.leaseToOwnMonthlyNgn !== undefined ? { leaseToOwnMonthlyNgn: item.leaseToOwnMonthlyNgn } : {}),
      ...(item.leaseDepositPercent !== undefined ? { leaseDepositPercent: item.leaseDepositPercent } : {}),
      ...(item.leaseDurationMonths !== undefined ? { leaseDurationMonths: item.leaseDurationMonths } : {}),
      taxClassification: item.taxClassification,
      annualDiscountEligible: item.annualDiscountEligible,
      ...(item.metadata ? { metadata: { ...item.metadata } } : {})
    };
  }

  private mapPublicPlan(item: PriceBookItem): PublicCommercialPlan {
    const meta = (item.metadata || {}) as Record<string, unknown>;
    const isCustomQuote = Boolean(meta.isCustomQuote) || item.billingFrequency === 'custom_contract';
    const monthlyNgn =
      !isCustomQuote && typeof item.monthlyPriceNgn === 'number' && item.monthlyPriceNgn > 0
        ? item.monthlyPriceNgn
        : !isCustomQuote && item.billingFrequency === 'monthly' && item.amountNgn > 0
          ? item.amountNgn
          : null;
    const yearlyNgn =
      !isCustomQuote && typeof item.annualPriceNgn === 'number' && item.annualPriceNgn > 0
        ? item.annualPriceNgn
        : !isCustomQuote && item.billingFrequency === 'annual' && item.amountNgn > 0
          ? item.amountNgn
          : null;
    const yearlyMonthlyEquivalentNgn =
      yearlyNgn !== null ? roundNgn(yearlyNgn / 12) : null;
    const threeTermNgn =
      !isCustomQuote && typeof item.threeTermPriceNgn === 'number' && item.threeTermPriceNgn > 0
        ? item.threeTermPriceNgn
        : null;
    const leaseDurationMonths =
      !isCustomQuote && typeof item.leaseDurationMonths === 'number' && item.leaseDurationMonths > 0
        ? item.leaseDurationMonths
        : null;
    const leaseToOwnTotalNgn =
      !isCustomQuote && typeof item.leaseToOwnPriceNgn === 'number' && item.leaseToOwnPriceNgn > 0
        ? item.leaseToOwnPriceNgn
        : null;
    const leaseToOwnMonthlyNgn =
      !isCustomQuote && typeof item.leaseToOwnMonthlyNgn === 'number' && item.leaseToOwnMonthlyNgn > 0
        ? item.leaseToOwnMonthlyNgn
        : leaseToOwnTotalNgn !== null && leaseDurationMonths !== null
          ? roundNgn(leaseToOwnTotalNgn / leaseDurationMonths)
          : null;
    const tierKeyRaw = String(meta.tierKey || 'custom');
    const tierKey: PublicCommercialPlan['tierKey'] =
      tierKeyRaw === 'starter' ||
      tierKeyRaw === 'pro' ||
      tierKeyRaw === 'enterprise' ||
      tierKeyRaw === 'lease_to_own' ||
      tierKeyRaw === 'custom'
        ? tierKeyRaw
        : 'custom';

    return {
      planId: String(meta.planId || item.serviceId.toLowerCase()),
      serviceId: item.serviceId,
      tierKey,
      name: item.displayName,
      tagline: String(meta.tagline || item.description),
      description: item.description,
      ...(meta.badgeText ? { badgeText: String(meta.badgeText) } : {}),
      isPopular: Boolean(meta.isPopular),
      isFeatured: Boolean(meta.isFeatured),
      currency: item.currency,
      isCustomQuote,
      ...(meta.customPriceCaption ? { customPriceCaption: String(meta.customPriceCaption) } : {}),
      studentCapacity: typeof meta.studentCapacity === 'number' ? meta.studentCapacity : item.includedAllowance || 0,
      ...(typeof meta.facultyLimit === 'number' ? { facultyLimit: meta.facultyLimit } : {}),
      studentCapacityLabel: String(
        meta.studentCapacityLabel ||
          (item.includedAllowance > 0 ? `Up to ${item.includedAllowance.toLocaleString('en-NG')} Students` : 'Custom Capacity')
      ),
      storageLimitMb: typeof meta.storageLimitMb === 'number' ? meta.storageLimitMb : 5120,
      trialDays: typeof meta.trialDays === 'number' ? meta.trialDays : 14,
      includedSuites: Array.isArray(meta.includedSuites)
        ? (meta.includedSuites.filter(Boolean) as CanonicalSuiteId[])
        : ['administration'],
      features: Array.isArray(meta.features) ? meta.features.map(String) : [item.description],
      ctaLabel: String(meta.ctaLabel || (isCustomQuote ? 'Request Architecture Review' : `Select ${item.displayName}`)),
      sortOrder: typeof meta.sortOrder === 'number' ? meta.sortOrder : 99,
      pricing: {
        monthlyNgn,
        yearlyNgn,
        yearlyMonthlyEquivalentNgn,
        threeTermNgn,
        leaseToOwnMonthlyNgn,
        leaseToOwnTotalNgn,
        leaseToOwnDurationMonths: leaseDurationMonths,
        leaseDepositPercent:
          !isCustomQuote && typeof item.leaseDepositPercent === 'number' ? item.leaseDepositPercent : null,
        oneTimeAcquisitionNgn:
          !isCustomQuote && typeof item.oneTimeAcquisitionNgn === 'number' && item.oneTimeAcquisitionNgn > 0
            ? item.oneTimeAcquisitionNgn
            : null
      }
    };
  }

  /**
   * Returns a STRICTLY SANITIZED customer-facing commercial catalog backed
   * exclusively by the active PUBLISHED price book version.
   *
   * Security & Commercial Authority Guarantees:
   * - Never returns draft, pending_approval, rejected, or archived items.
   * - Never exposes estimatedProviderCostNgn, priceSource, approval notes,
   *   internal actor emails, or admin audit logs.
   * - Never invents fallback prices when no published version exists.
   */
  public getPublicCommercialCatalog(asOfDate = new Date().toISOString()): PublicCommercialCatalog {
    const published = this.getPublishedPriceBook();
    if (!published) {
      return {
        available: false,
        unavailableReason:
          'Approved commercial pricing is awaiting Finance sign-off and publication. Contact our commercial team for an official quotation.',
        priceBookVersionId: null,
        versionCode: null,
        marketCode: 'NG',
        currency: 'NGN',
        status: 'unpublished',
        publishedAt: null,
        effectiveFrom: null,
        annualDiscountPercent: 0,
        monthlyInstalmentSurchargePercent: 0,
        termsPerAcademicYear: 3,
        monthlyInstalmentsPerTerm: 4,
        taxDisplayMode: 'tax_exclusive',
        standardVatRatePercent: 7.5,
        publicPlans: [],
        applicationSuites: [],
        optionalFeatures: [],
        domainServices: [],
        activePromos: [],
        studentCapacityTiers: []
      };
    }

    const targetDay = asOfDate.slice(0, 10);
    const standardVatRule = published.taxRules
      .filter(r => r.taxType === 'VAT' && r.treatment === 'taxable_standard')
      .filter(r => r.effectiveFrom <= targetDay && (!r.effectiveTo || r.effectiveTo >= targetDay))
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];

    const publishedItems = published.items.filter(
      item =>
        item.isActive &&
        item.approvalStatus === 'PUBLISHED' &&
        item.productionReadiness !== 'coming_soon_blocked'
    );

    const publicPlans = publishedItems
      .filter(
        i =>
          i.itemCategory === 'subscription_plan' &&
          (i.metadata as Record<string, unknown> | undefined)?.productType !== 'teachers_suite_individual'
      )
      .map(i => this.mapPublicPlan(i))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const applicationSuites = publishedItems
      .filter(i => i.itemCategory === 'application_suite')
      .map(i => this.sanitizePublicItem(i));

    const optionalFeatures = publishedItems
      .filter(i => i.itemCategory === 'optional_feature')
      .map(i => this.sanitizePublicItem(i));

    const domainServices = publishedItems
      .filter(i => i.itemCategory === 'domain_service')
      .map(i => this.sanitizePublicItem(i));

    const activePromos = published.promoOffers
      .filter(p => {
        if (!p.isActive) return false;
        const fromDay = p.effectiveFrom.slice(0, 10);
        const toDay = p.effectiveTo ? p.effectiveTo.slice(0, 10) : null;
        return fromDay <= targetDay && (!toDay || toDay >= targetDay);
      })
      .map(p => ({
        code: p.code,
        title: p.title,
        description: p.description,
        discountType: p.discountType,
        discountValue: p.discountValue,
        minOrderNgn: p.minOrderNgn,
        ...(p.maxDiscountNgn !== undefined ? { maxDiscountNgn: p.maxDiscountNgn } : {}),
        effectiveFrom: p.effectiveFrom,
        ...(p.effectiveTo ? { effectiveTo: p.effectiveTo } : {})
      }));

    return {
      available: true,
      priceBookVersionId: published.id,
      versionCode: published.versionCode,
      marketCode: published.marketCode,
      currency: published.currency,
      status: 'published',
      publishedAt: published.publishedAt || published.effectiveFrom,
      effectiveFrom: published.effectiveFrom,
      annualDiscountPercent: published.annualDiscountPercent,
      monthlyInstalmentSurchargePercent: published.monthlyInstalmentSurchargePercent,
      termsPerAcademicYear: published.termsPerAcademicYear,
      monthlyInstalmentsPerTerm: published.monthlyInstalmentsPerTerm,
      taxDisplayMode: standardVatRule?.priceDisplayMode || 'tax_exclusive',
      standardVatRatePercent: standardVatRule ? standardVatRule.ratePercent : 7.5,
      publicPlans,
      applicationSuites,
      optionalFeatures,
      domainServices,
      activePromos,
      studentCapacityTiers: published.studentCapacityTiers
        .filter(t => t.isActive)
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map(t => ({
          tierCode: t.tierCode,
          tierName: t.tierName,
          minStudents: t.minStudents,
          maxStudents: t.maxStudents,
          isCustomEnterprise: t.isCustomEnterprise,
          threeTermSurchargeNgn: t.threeTermSurchargeNgn,
          sortOrder: t.sortOrder
        }))
    };
  }

  /**
   * Independently resolves and validates a customer's commercial plan selection
   * against the active PUBLISHED price book on the backend.
   *
   * - Never trusts browser-supplied prices.
   * - Rejects requests referencing an outdated price book version with
   *   `PRICE_BOOK_VERSION_CHANGED` so checkout/registration safely re-confirms.
   * - Rejects tampered client amounts with `CLIENT_PRICE_TAMPERING_DETECTED`.
   */
  public resolveAuthoritativePublicPlanSelection(params: {
    planId?: string;
    serviceId?: string;
    billingCycle: PublicCommercialBillingCycle;
    expectedPriceBookVersionId?: string;
    clientSuppliedAmountNgn?: number;
    asOfDate?: string;
  }): AuthoritativePlanResolutionResult {
    const catalog = this.getPublicCommercialCatalog(params.asOfDate);
    if (!catalog.available || !catalog.priceBookVersionId || !catalog.versionCode) {
      throw new Error('NO_PUBLISHED_PRICE_BOOK: No published commercial price book is currently active.');
    }

    if (
      params.expectedPriceBookVersionId &&
      params.expectedPriceBookVersionId.trim() !== '' &&
      params.expectedPriceBookVersionId !== catalog.priceBookVersionId
    ) {
      throw new Error(
        `PRICE_BOOK_VERSION_CHANGED: Published price book updated to ${catalog.versionCode} (${catalog.priceBookVersionId}). Revalidation is required before checkout.`
      );
    }

    const plan = catalog.publicPlans.find(
      p =>
        (params.serviceId && p.serviceId === params.serviceId) ||
        (params.planId && (p.planId === params.planId || p.serviceId === params.planId))
    );
    if (!plan) {
      throw new Error(`Published commercial plan not found: ${params.serviceId || params.planId || 'unspecified'}`);
    }

    if (plan.isCustomQuote) {
      return {
        priceBookVersionId: catalog.priceBookVersionId,
        versionCode: catalog.versionCode,
        currency: plan.currency,
        billingCycle: params.billingCycle,
        plan,
        authoritativeAmountNgn: null,
        vatRatePercent: catalog.standardVatRatePercent,
        vatAmountNgn: 0,
        grossAmountNgn: null,
        isCustomQuote: true
      };
    }

    let authoritativeAmountNgn: number | null = null;
    if (params.billingCycle === 'monthly') {
      authoritativeAmountNgn = plan.pricing.monthlyNgn;
    } else if (params.billingCycle === 'yearly') {
      authoritativeAmountNgn = plan.pricing.yearlyNgn;
    } else if (params.billingCycle === 'three_terms') {
      authoritativeAmountNgn = plan.pricing.threeTermNgn;
    } else if (params.billingCycle === 'lease_to_own') {
      authoritativeAmountNgn = plan.pricing.leaseToOwnMonthlyNgn;
    }

    if (authoritativeAmountNgn === null || authoritativeAmountNgn <= 0) {
      throw new Error(
        `BILLING_CYCLE_UNAVAILABLE: Billing cycle '${params.billingCycle}' has no approved published price for '${plan.name}'.`
      );
    }

    if (
      params.clientSuppliedAmountNgn !== undefined &&
      Number.isFinite(params.clientSuppliedAmountNgn) &&
      Math.abs(params.clientSuppliedAmountNgn - authoritativeAmountNgn) > 0.01
    ) {
      throw new Error(
        `CLIENT_PRICE_TAMPERING_DETECTED: Submitted amount (${params.clientSuppliedAmountNgn}) does not match authoritative published price (${authoritativeAmountNgn}) for ${plan.serviceId} (${params.billingCycle}).`
      );
    }

    const vatAmountNgn = roundNgn((authoritativeAmountNgn * catalog.standardVatRatePercent) / 100);
    return {
      priceBookVersionId: catalog.priceBookVersionId,
      versionCode: catalog.versionCode,
      currency: plan.currency,
      billingCycle: params.billingCycle,
      plan,
      authoritativeAmountNgn,
      vatRatePercent: catalog.standardVatRatePercent,
      vatAmountNgn,
      grossAmountNgn: roundNgn(authoritativeAmountNgn + vatAmountNgn),
      isCustomQuote: false
    };
  }

  public generatePriceBookReviewReport(): PriceBookReviewReportRow[] {
    const book = this.getWorkingDraftPriceBook() || this.getActivePriceBook();
    return book.items.map(item => {
      const proposed = item.threeTermPriceNgn ?? item.amountNgn;
      const cost = item.estimatedProviderCostNgn;
      const margin = roundNgn(proposed - cost);
      const marginPct = proposed > 0 ? roundNgn((margin / proposed) * 100) : 0;
      return {
        serviceId: item.serviceId,
        category: item.itemCategory,
        description: `${item.displayName} — ${item.description}`,
        proposedPriceNgn: proposed,
        unit: item.billingUnit,
        billingFrequency: item.billingFrequency,
        estimatedProviderCostNgn: cost,
        proposedGrossMarginNgn: margin,
        proposedGrossMarginPercent: marginPct,
        taxTreatment: item.taxClassification,
        priceApprovalStatus: item.approvalStatus,
        priceSource: item.priceSource
      };
    });
  }

  // ===========================================================================
  // 2. EFFECTIVE-DATED NIGERIAN TAX RESOLVER (VAT & WHT)
  // ===========================================================================
  public resolveEffectiveTaxRule(
    taxType: 'VAT' | 'WHT',
    classification: string,
    asOfDate: string
  ): TaxPolicyRule | undefined {
    const book = this.getActivePriceBook();
    const targetDay = asOfDate.slice(0, 10);
    const matching = book.taxRules
      .filter(r => r.taxType === taxType && r.transactionClassification === classification)
      .filter(r => r.effectiveFrom <= targetDay && (!r.effectiveTo || r.effectiveTo >= targetDay))
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
    if (matching.length > 0) return matching[0];

    if (taxType === 'VAT') {
      const fallback = book.taxRules
        .filter(r => r.taxType === 'VAT' && r.treatment === 'taxable_standard')
        .filter(r => r.effectiveFrom <= targetDay && (!r.effectiveTo || r.effectiveTo >= targetDay))
        .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
      return fallback[0];
    }
    return undefined;
  }

  // ===========================================================================
  // 3. DETERMINISTIC QUOTE ENGINE (5 Suites, Selective Features, 3 Models,
  //    Annual -10%, 3 Terms 100%, 12 Monthly Instalments +5%, Deduplication, Tax)
  // ===========================================================================
  public calculateQuote(request: CommercialQuoteRequest): CommercialQuoteResult {
    const book = this.getActivePriceBook();
    const asOfDate = (request.asOfDate || new Date().toISOString()).slice(0, 10);
    const uniqueSuites = Array.from(new Set(request.selectedSuites));
    const lineItems: CommercialQuoteLineItem[] = [];
    const deduplicatedOptionalFeatures: Array<{ featureId: string; includedInSuiteId: CanonicalSuiteId }> = [];
    const rejectedOptionalFeatures: Array<{ featureId: string; reason: string }> = [];
    let containsDraftPrices = false;

    const standardVatRule = this.resolveEffectiveTaxRule('VAT', 'standard_commercial_supply', asOfDate);
    const standardVatRate = standardVatRule ? standardVatRule.ratePercent : 7.5;

    const getVatRate = (classification: 'taxable_standard' | 'exempt' | 'zero_rated'): number => {
      if (classification === 'exempt' || classification === 'zero_rated') return 0;
      return standardVatRate;
    };

    const capacityTier: StudentCapacityTier | undefined =
      book.studentCapacityTiers.find(t => t.tierCode === request.studentCapacityTierCode && t.isActive) ||
      book.studentCapacityTiers.find(t => t.tierCode === 'tier_200' && t.isActive);

    // Build set of canonical features already included via purchased suites
    const includedFeatureToSuite = new Map<string, CanonicalSuiteId>();
    for (const suiteId of uniqueSuites) {
      const feats = CANONICAL_SUITE_INCLUDED_FEATURES[suiteId] || [];
      for (const f of feats) {
        if (!includedFeatureToSuite.has(f)) {
          includedFeatureToSuite.set(f, suiteId);
        }
      }
    }

    let recurringSubscriptionBaseThreeTermNgn = 0;
    let multiSuiteDiscountNgn = 0;
    let annualDiscountNgn = 0;
    let instalmentSurchargeNgn = 0;
    let softwareAcquisitionTotalNgn = 0;
    let continuousServicesSubtotalNgn = 0;
    let infrastructureSubtotalNgn = 0;
    let professionalServicesSubtotalNgn = 0;

    // A. Application Suites Pricing
    const suiteItems = uniqueSuites
      .map(s => book.items.find(i => i.itemCategory === 'application_suite' && i.canonicalSuiteId === s && i.isActive))
      .filter((i): i is PriceBookItem => Boolean(i));

    suiteItems.forEach((suiteItem, index) => {
      if (suiteItem.approvalStatus === DRAFT_PENDING_FINANCE_SIGN_OFF) containsDraftPrices = true;
      const vatRate = getVatRate(suiteItem.taxClassification);

      if (request.acquisitionModel === 'one_time_purchase') {
        const price = suiteItem.oneTimeAcquisitionNgn ?? (suiteItem.threeTermPriceNgn ?? suiteItem.amountNgn) * 10;
        softwareAcquisitionTotalNgn += price;
        lineItems.push({
          lineCategory: 'software_acquisition',
          serviceId: suiteItem.serviceId,
          description: `${suiteItem.displayName} — One-Time Perpetual Software Acquisition`,
          quantity: 1,
          unit: 'perpetual_licence',
          unitPriceNgn: price,
          lineTotalNgn: price,
          taxClassification: suiteItem.taxClassification,
          vatRatePercent: vatRate,
          vatAmountNgn: roundNgn((price * vatRate) / 100),
          approvalStatus: suiteItem.approvalStatus
        });
      } else if (request.acquisitionModel === 'lease_to_own') {
        const price = suiteItem.leaseToOwnPriceNgn ?? (suiteItem.oneTimeAcquisitionNgn ?? suiteItem.amountNgn * 10) * 1.2;
        softwareAcquisitionTotalNgn += price;
        lineItems.push({
          lineCategory: 'lease_to_own_instalment',
          serviceId: suiteItem.serviceId,
          description: `${suiteItem.displayName} — Lease-to-Own Acquisition Principal`,
          quantity: 1,
          unit: 'lease_contract',
          unitPriceNgn: price,
          lineTotalNgn: price,
          taxClassification: suiteItem.taxClassification,
          vatRatePercent: vatRate,
          vatAmountNgn: roundNgn((price * vatRate) / 100),
          approvalStatus: suiteItem.approvalStatus
        });
      } else {
        // Subscription: first-suite minimum price + additional-suite price for 2nd..5th suites
        const suitePrice =
          index === 0
            ? (suiteItem.firstSuiteMinNgn ?? suiteItem.threeTermPriceNgn ?? suiteItem.amountNgn)
            : (suiteItem.additionalSuiteNgn ?? suiteItem.threeTermPriceNgn ?? suiteItem.amountNgn);
        recurringSubscriptionBaseThreeTermNgn += suitePrice;
        lineItems.push({
          lineCategory: 'suite_subscription',
          serviceId: suiteItem.serviceId,
          description: `${suiteItem.displayName} (${index === 0 ? 'Primary Suite' : 'Additional Suite'} — 3 Academic Terms Reference)`,
          quantity: 1,
          unit: 'school_academic_year',
          unitPriceNgn: suitePrice,
          lineTotalNgn: suitePrice,
          taxClassification: suiteItem.taxClassification,
          vatRatePercent: vatRate,
          vatAmountNgn: roundNgn((suitePrice * vatRate) / 100),
          approvalStatus: suiteItem.approvalStatus
        });
      }
    });

    // Apply capacity tier surcharge on subscriptions (for 500, 1200, 5000, custom)
    if (request.acquisitionModel === 'subscription' && capacityTier && capacityTier.threeTermSurchargeNgn > 0 && suiteItems.length > 0) {
      recurringSubscriptionBaseThreeTermNgn += capacityTier.threeTermSurchargeNgn;
      lineItems.push({
        lineCategory: 'suite_subscription',
        serviceId: capacityTier.tierCode,
        description: `Student Capacity Tier Adjustment (${capacityTier.tierName})`,
        quantity: 1,
        unit: 'academic_year',
        unitPriceNgn: capacityTier.threeTermSurchargeNgn,
        lineTotalNgn: capacityTier.threeTermSurchargeNgn,
        taxClassification: 'taxable_standard',
        vatRatePercent: standardVatRate,
        vatAmountNgn: roundNgn((capacityTier.threeTermSurchargeNgn * standardVatRate) / 100),
        approvalStatus: capacityTier.approvalStatus
      });
    }

    // B. Selective Optional Features (Enforce Deduplication, Readiness & Dependencies)
    const rawRequestedFeatures = Array.from(new Set(request.selectedOptionalFeatureIds || []));
    const normalizedRequestedSet = new Set(
      rawRequestedFeatures.map(f => LEGACY_TO_CANONICAL_FEATURE_ALIAS[f] || f)
    );
    const availableFeaturesSet = new Set<string>([
      ...Array.from(includedFeatureToSuite.keys()),
      ...Array.from(normalizedRequestedSet)
    ]);

    for (const rawId of rawRequestedFeatures) {
      const canonicalId = LEGACY_TO_CANONICAL_FEATURE_ALIAS[rawId] || rawId;
      const item = book.items.find(
        i =>
          i.itemCategory === 'optional_feature' &&
          (i.canonicalFeatureId === canonicalId || i.serviceId === rawId) &&
          i.isActive
      );

      // Deduplication check FIRST: never double-bill a capability already in a purchased suite
      const coveredBySuite = includedFeatureToSuite.get(canonicalId);
      if (coveredBySuite) {
        deduplicatedOptionalFeatures.push({ featureId: canonicalId, includedInSuiteId: coveredBySuite });
        continue;
      }

      if (!item) {
        rejectedOptionalFeatures.push({ featureId: rawId, reason: 'Feature is not active in the authoritative price book.' });
        continue;
      }

      // Enforce technical readiness
      if (item.productionReadiness === 'coming_soon_blocked') {
        rejectedOptionalFeatures.push({ featureId: canonicalId, reason: 'Feature is not yet production-ready for sale.' });
        continue;
      }

      // Enforce dependencies (e.g., vehicle tracking integration requires school_transport + campus_logistics)
      const missingDeps = item.dependencies.filter(dep => !availableFeaturesSet.has(dep));
      if (missingDeps.length > 0) {
        rejectedOptionalFeatures.push({
          featureId: canonicalId,
          reason: `Missing required dependency feature(s): ${missingDeps.join(', ')}`
        });
        continue;
      }

      if (item.approvalStatus === DRAFT_PENDING_FINANCE_SIGN_OFF) containsDraftPrices = true;
      const vatRate = getVatRate(item.taxClassification);

      if (request.acquisitionModel === 'one_time_purchase') {
        const price = item.oneTimeAcquisitionNgn ?? (item.threeTermPriceNgn ?? item.amountNgn) * 10;
        softwareAcquisitionTotalNgn += price;
        lineItems.push({
          lineCategory: 'software_acquisition',
          serviceId: item.serviceId,
          description: `${item.displayName} — One-Time Perpetual Feature Acquisition`,
          quantity: 1,
          unit: 'perpetual_licence',
          unitPriceNgn: price,
          lineTotalNgn: price,
          taxClassification: item.taxClassification,
          vatRatePercent: vatRate,
          vatAmountNgn: roundNgn((price * vatRate) / 100),
          approvalStatus: item.approvalStatus
        });
      } else if (request.acquisitionModel === 'lease_to_own') {
        const price = item.leaseToOwnPriceNgn ?? (item.oneTimeAcquisitionNgn ?? item.amountNgn * 10) * 1.2;
        softwareAcquisitionTotalNgn += price;
        lineItems.push({
          lineCategory: 'lease_to_own_instalment',
          serviceId: item.serviceId,
          description: `${item.displayName} — Lease-to-Own Feature Principal`,
          quantity: 1,
          unit: 'lease_contract',
          unitPriceNgn: price,
          lineTotalNgn: price,
          taxClassification: item.taxClassification,
          vatRatePercent: vatRate,
          vatAmountNgn: roundNgn((price * vatRate) / 100),
          approvalStatus: item.approvalStatus
        });
      } else {
        const price = item.threeTermPriceNgn ?? item.amountNgn;
        recurringSubscriptionBaseThreeTermNgn += price;
        lineItems.push({
          lineCategory: 'optional_feature_subscription',
          serviceId: item.serviceId,
          description: `${item.displayName} (3 Academic Terms Reference)`,
          quantity: 1,
          unit: 'school_academic_year',
          unitPriceNgn: price,
          lineTotalNgn: price,
          taxClassification: item.taxClassification,
          vatRatePercent: vatRate,
          vatAmountNgn: roundNgn((price * vatRate) / 100),
          approvalStatus: item.approvalStatus
        });
      }
    }

    // C. Multi-Suite Automatic Discount (for 2–5 suites on subscription or acquisition)
    if (suiteItems.length >= 2) {
      const rule = book.multiSuiteDiscounts.find(
        r =>
          r.isActive &&
          r.discountMode === 'automatic' &&
          suiteItems.length >= r.minSuiteCount &&
          suiteItems.length <= r.maxSuiteCount
      );
      if (rule) {
        const eligibleBase =
          request.acquisitionModel === 'subscription'
            ? recurringSubscriptionBaseThreeTermNgn
            : softwareAcquisitionTotalNgn;
        multiSuiteDiscountNgn =
          rule.discountType === 'percentage'
            ? roundNgn((eligibleBase * rule.discountValue) / 100)
            : Math.min(eligibleBase, rule.discountValue);

        if (multiSuiteDiscountNgn > 0) {
          lineItems.push({
            lineCategory: 'multi_suite_discount',
            description: `Multi-Suite Discount (${suiteItems.length} Suites — ${rule.discountValue}${rule.discountType === 'percentage' ? '%' : ' NGN'})`,
            quantity: 1,
            unit: 'discount',
            unitPriceNgn: -multiSuiteDiscountNgn,
            lineTotalNgn: -multiSuiteDiscountNgn,
            taxClassification: 'taxable_standard',
            vatRatePercent: standardVatRate,
            vatAmountNgn: -roundNgn((multiSuiteDiscountNgn * standardVatRate) / 100)
          });
        }
      }
    }

    const netRecurringThreeTermBase = Math.max(0, roundNgn(recurringSubscriptionBaseThreeTermNgn - multiSuiteDiscountNgn));
    const netAcquisitionPrincipal = Math.max(0, roundNgn(softwareAcquisitionTotalNgn - multiSuiteDiscountNgn));

    // D. Subscription Schedule Adjustments (Annual -10% OR 3 Terms 100% OR 12 Monthly Instalments +5%)
    const schedule = request.acquisitionModel === 'subscription'
      ? (request.subscriptionSchedule || 'three_academic_terms')
      : undefined;

    let finalSubscriptionPayableNgn = netRecurringThreeTermBase;
    if (request.acquisitionModel === 'subscription' && schedule === 'annual_upfront' && netRecurringThreeTermBase > 0) {
      // Annual discount applies ONLY to eligible recurring subscription components (never continuous/infra/pro-services)
      annualDiscountNgn = roundNgn((netRecurringThreeTermBase * book.annualDiscountPercent) / 100);
      finalSubscriptionPayableNgn = roundNgn(netRecurringThreeTermBase - annualDiscountNgn);
      lineItems.push({
        lineCategory: 'annual_discount',
        description: `Annual Upfront Payment Discount (${book.annualDiscountPercent}% on eligible recurring subscription)`,
        quantity: 1,
        unit: 'discount',
        unitPriceNgn: -annualDiscountNgn,
        lineTotalNgn: -annualDiscountNgn,
        taxClassification: 'taxable_standard',
        vatRatePercent: standardVatRate,
        vatAmountNgn: -roundNgn((annualDiscountNgn * standardVatRate) / 100)
      });
    } else if (
      request.acquisitionModel === 'subscription' &&
      schedule === 'monthly_instalments_4_per_term' &&
      netRecurringThreeTermBase > 0
    ) {
      instalmentSurchargeNgn = roundNgn((netRecurringThreeTermBase * book.monthlyInstalmentSurchargePercent) / 100);
      finalSubscriptionPayableNgn = roundNgn(netRecurringThreeTermBase + instalmentSurchargeNgn);
      lineItems.push({
        lineCategory: 'instalment_surcharge',
        description: `Monthly Instalment Plan Administrative Surcharge (${book.monthlyInstalmentSurchargePercent}% across ${book.termsPerAcademicYear * book.monthlyInstalmentsPerTerm} instalments)`,
        quantity: 1,
        unit: 'surcharge',
        unitPriceNgn: instalmentSurchargeNgn,
        lineTotalNgn: instalmentSurchargeNgn,
        taxClassification: 'taxable_standard',
        vatRatePercent: standardVatRate,
        vatAmountNgn: roundNgn((instalmentSurchargeNgn * standardVatRate) / 100)
      });
    }

    // E. Infrastructure & Hosting Upgrades (Never discounted by annual subscription discount)
    for (const infraId of request.selectedInfrastructureServiceIds || []) {
      const item = book.items.find(i => i.itemCategory === 'infrastructure_hosting' && i.serviceId === infraId && i.isActive);
      if (!item) continue;
      if (item.approvalStatus === DRAFT_PENDING_FINANCE_SIGN_OFF) containsDraftPrices = true;
      const vatRate = getVatRate(item.taxClassification);
      infrastructureSubtotalNgn += item.amountNgn;
      lineItems.push({
        lineCategory: 'infrastructure_hosting',
        serviceId: item.serviceId,
        description: `${item.displayName} (${item.billingFrequency.replace(/_/g, ' ')})`,
        quantity: 1,
        unit: item.billingUnit,
        unitPriceNgn: item.amountNgn,
        lineTotalNgn: item.amountNgn,
        taxClassification: item.taxClassification,
        vatRatePercent: vatRate,
        vatAmountNgn: roundNgn((item.amountNgn * vatRate) / 100),
        approvalStatus: item.approvalStatus
      });
    }

    // F. Continuous Services (Domains, Vehicle Tracking, Comms, etc. — Separate from Software Ownership)
    for (const cs of request.selectedContinuousServices || []) {
      const item = book.items.find(i => i.serviceId === cs.serviceId && i.isActive);
      if (!item) continue;
      if (item.approvalStatus === DRAFT_PENDING_FINANCE_SIGN_OFF) containsDraftPrices = true;
      const qty = Math.max(1, cs.quantity ?? 1);
      const total = roundNgn(item.amountNgn * qty);
      const vatRate = getVatRate(item.taxClassification);
      continuousServicesSubtotalNgn += total;
      lineItems.push({
        lineCategory:
          item.itemCategory === 'domain_service'
            ? 'domain_service'
            : item.itemCategory === 'vehicle_tracking'
              ? 'vehicle_tracking'
              : item.itemCategory === 'communication_service'
                ? 'communication_service'
                : 'metered_consumption',
        serviceId: item.serviceId,
        description: `${item.displayName} (Separately Billable Continuous Service)`,
        quantity: qty,
        unit: item.billingUnit,
        unitPriceNgn: item.amountNgn,
        lineTotalNgn: total,
        taxClassification: item.taxClassification,
        vatRatePercent: vatRate,
        vatAmountNgn: roundNgn((total * vatRate) / 100),
        approvalStatus: item.approvalStatus
      });
    }

    // G. One-Time Professional Services
    for (const ps of request.selectedProfessionalServiceIds || []) {
      const item = book.items.find(i => i.itemCategory === 'professional_service' && i.serviceId === ps.serviceId && i.isActive);
      if (!item) continue;
      if (item.approvalStatus === DRAFT_PENDING_FINANCE_SIGN_OFF) containsDraftPrices = true;
      const qty = Math.max(1, ps.quantity ?? 1);
      const total = roundNgn(item.amountNgn * qty);
      const vatRate = getVatRate(item.taxClassification);
      professionalServicesSubtotalNgn += total;
      lineItems.push({
        lineCategory: 'professional_service',
        serviceId: item.serviceId,
        description: `${item.displayName} (One-Time Professional Service)`,
        quantity: qty,
        unit: item.billingUnit,
        unitPriceNgn: item.amountNgn,
        lineTotalNgn: total,
        taxClassification: item.taxClassification,
        vatRatePercent: vatRate,
        vatAmountNgn: roundNgn((total * vatRate) / 100),
        approvalStatus: item.approvalStatus
      });
    }

    // H. Optional Promo Code (Never applied to continuous services unless explicitly permitted)
    let promoDiscountNgn = 0;
    if (request.promoCode) {
      const promo = book.promoOffers.find(
        p => p.isActive && p.code.toUpperCase() === request.promoCode!.trim().toUpperCase()
      );
      if (promo) {
        const promoEligibleBase =
          request.acquisitionModel === 'subscription'
            ? finalSubscriptionPayableNgn
            : netAcquisitionPrincipal;
        if (promoEligibleBase >= promo.minOrderNgn) {
          let calc =
            promo.discountType === 'percentage'
              ? roundNgn((promoEligibleBase * promo.discountValue) / 100)
              : promo.discountValue;
          if (promo.maxDiscountNgn !== undefined) calc = Math.min(calc, promo.maxDiscountNgn);
          promoDiscountNgn = Math.min(promoEligibleBase, calc);
          if (promoDiscountNgn > 0) {
            lineItems.push({
              lineCategory: 'credit_adjustment',
              description: `Promotional Code ${promo.code} (${promo.title})`,
              quantity: 1,
              unit: 'discount',
              unitPriceNgn: -promoDiscountNgn,
              lineTotalNgn: -promoDiscountNgn,
              taxClassification: 'taxable_standard',
              vatRatePercent: standardVatRate,
              vatAmountNgn: -roundNgn((promoDiscountNgn * standardVatRate) / 100)
            });
          }
        }
      }
    }

    // I. Tax-Exclusive Totals & Separate VAT Line
    const taxableSubtotalNgn = roundNgn(lineItems.reduce((sum, li) => sum + li.lineTotalNgn, 0));
    const vatAmountNgn = roundNgn(
      lineItems
        .filter(li => li.taxClassification === 'taxable_standard')
        .reduce((sum, li) => sum + (li.lineTotalNgn * li.vatRatePercent) / 100, 0)
    );
    const grossInvoiceTotalNgn = roundNgn(taxableSubtotalNgn + vatAmountNgn);

    if (vatAmountNgn > 0) {
      lineItems.push({
        lineCategory: 'vat_tax',
        description: `Nigeria VAT (${standardVatRate}% — ${standardVatRule?.legalInstrumentRef || 'Standard VAT'})`,
        quantity: 1,
        unit: 'tax',
        unitPriceNgn: vatAmountNgn,
        lineTotalNgn: vatAmountNgn,
        taxClassification: 'tax_line',
        vatRatePercent: standardVatRate,
        vatAmountNgn: 0
      });
    }

    // J. Optional B2B Withholding Tax (WHT) Estimate (Never reduces gross invoice!)
    let whtEstimate: CommercialQuoteResult['whtEstimate'];
    if (request.customerWhtEligible) {
      const whtClassification = request.whtTransactionClassification || 'software_licence_subscription';
      const whtRule = this.resolveEffectiveTaxRule('WHT', whtClassification, asOfDate);
      if (whtRule && whtRule.ratePercent > 0) {
        // WHT in Nigeria applies on tax-exclusive base subtotal, never reduces gross invoice value
        const whtDeductionNgn = roundNgn((taxableSubtotalNgn * whtRule.ratePercent) / 100);
        whtEstimate = {
          ratePercent: whtRule.ratePercent,
          whtDeductionNgn,
          expectedCashReceivedNgn: roundNgn(grossInvoiceTotalNgn - whtDeductionNgn),
          whtCreditReceivableNgn: whtDeductionNgn
        };
      }
    }

    // K. Build Payment / Instalment Schedule
    const instalmentSchedule = this.buildInstalmentSchedule({
      book,
      acquisitionModel: request.acquisitionModel,
      subscriptionSchedule: schedule,
      subscriptionTotalNgn: Math.max(0, roundNgn(finalSubscriptionPayableNgn - promoDiscountNgn)),
      subscriptionBaseNgn: netRecurringThreeTermBase,
      annualDiscountNgn,
      instalmentSurchargeNgn,
      acquisitionTotalNgn: Math.max(0, roundNgn(netAcquisitionPrincipal - promoDiscountNgn)),
      leaseDepositPercent: request.leaseDepositPercent ?? 15,
      leaseDurationMonths: request.leaseDurationMonths ?? 24,
      asOfDate
    });

    return {
      priceBookVersionId: book.id,
      priceBookVersionCode: book.versionCode,
      currency: book.currency,
      asOfDate,
      acquisitionModel: request.acquisitionModel,
      subscriptionSchedule: schedule,
      selectedSuites: uniqueSuites,
      deduplicatedOptionalFeatures,
      rejectedOptionalFeatures,
      lineItems,
      recurringSubscriptionBaseThreeTermNgn: netRecurringThreeTermBase,
      multiSuiteDiscountNgn,
      annualDiscountNgn,
      instalmentSurchargeNgn,
      softwareAcquisitionTotalNgn: netAcquisitionPrincipal,
      continuousServicesSubtotalNgn,
      infrastructureSubtotalNgn,
      professionalServicesSubtotalNgn,
      promoDiscountNgn,
      taxableSubtotalNgn,
      vatRatePercent: standardVatRate,
      vatAmountNgn,
      grossInvoiceTotalNgn,
      whtEstimate,
      instalmentSchedule,
      continuousServicesNotice:
        request.acquisitionModel === 'one_time_purchase' || request.acquisitionModel === 'lease_to_own'
          ? 'Software acquisition covers institutional software licence rights only. Cloud infrastructure, SMS/WhatsApp messaging, domain renewals, AI consumption and vehicle tracking remain separately billable continuous services.'
          : 'Recurring subscription payment schedules cover software suites & selected features only. Metered consumption, domains, vehicle tracking, infrastructure upgrades and professional services are billed separately.',
      containsDraftPrices
    };
  }

  private buildInstalmentSchedule(params: {
    book: AuthoritativePriceBook;
    acquisitionModel: SoftwareAcquisitionModel;
    subscriptionSchedule?: SubscriptionPaymentSchedule;
    subscriptionTotalNgn: number;
    subscriptionBaseNgn: number;
    annualDiscountNgn: number;
    instalmentSurchargeNgn: number;
    acquisitionTotalNgn: number;
    leaseDepositPercent: number;
    leaseDurationMonths: number;
    asOfDate: string;
  }): CommercialInstalmentPreview[] {
    const { book, acquisitionModel, subscriptionSchedule } = params;
    const terms = book.academicCalendar.terms;

    if (acquisitionModel === 'one_time_purchase') {
      return [
        {
          sequence: 1,
          totalInstalments: 1,
          label: 'Outright One-Time Software Acquisition Payment',
          dueDate: params.asOfDate,
          graceExpiresAt: addDaysIso(params.asOfDate, 14),
          principalNgn: params.acquisitionTotalNgn,
          surchargeNgn: 0,
          discountNgn: 0,
          amountDueNgn: params.acquisitionTotalNgn
        }
      ];
    }

    if (acquisitionModel === 'lease_to_own') {
      const deposit = roundNgn((params.acquisitionTotalNgn * params.leaseDepositPercent) / 100);
      const remaining = roundNgn(params.acquisitionTotalNgn - deposit);
      const months = Math.max(6, params.leaseDurationMonths);
      const perMonth = Math.floor((remaining / months) * 100) / 100;
      const rows: CommercialInstalmentPreview[] = [];
      let allocated = 0;

      if (deposit > 0) {
        rows.push({
          sequence: 1,
          totalInstalments: months + 1,
          label: `Lease-to-Own Initial Deposit (${params.leaseDepositPercent}%)`,
          dueDate: params.asOfDate,
          graceExpiresAt: addDaysIso(params.asOfDate, 14),
          principalNgn: deposit,
          surchargeNgn: 0,
          discountNgn: 0,
          amountDueNgn: deposit
        });
      }

      for (let m = 1; m <= months; m++) {
        const isLast = m === months;
        const amount = isLast ? roundNgn(remaining - allocated) : perMonth;
        allocated = roundNgn(allocated + amount);
        const dueDate = addDaysIso(params.asOfDate, m * 30);
        rows.push({
          sequence: deposit > 0 ? m + 1 : m,
          totalInstalments: deposit > 0 ? months + 1 : months,
          label: `Lease-to-Own Acquisition Instalment #${m} of ${months}`,
          dueDate,
          graceExpiresAt: addDaysIso(dueDate, 14),
          principalNgn: amount,
          surchargeNgn: 0,
          discountNgn: 0,
          amountDueNgn: amount
        });
      }
      return rows;
    }

    // Subscription payment schedules
    if (subscriptionSchedule === 'annual_upfront') {
      const firstTerm = terms[0];
      const due = firstTerm?.paymentDueDate || params.asOfDate;
      return [
        {
          sequence: 1,
          totalInstalments: 1,
          termNumber: 1,
          label: `Annual Upfront Payment (${book.academicCalendar.academicYearLabel})`,
          dueDate: due,
          graceExpiresAt: addDaysIso(due, firstTerm?.gracePeriodDays ?? 14),
          principalNgn: params.subscriptionBaseNgn,
          surchargeNgn: 0,
          discountNgn: params.annualDiscountNgn,
          amountDueNgn: params.subscriptionTotalNgn
        }
      ];
    }

    if (subscriptionSchedule === 'three_academic_terms') {
      const total = params.subscriptionTotalNgn;
      const basePerTerm = Math.floor((total / 3) * 100) / 100;
      let allocated = 0;
      return terms.slice(0, 3).map((term, idx) => {
        const isLast = idx === 2;
        const amt = isLast ? roundNgn(total - allocated) : basePerTerm;
        allocated = roundNgn(allocated + amt);
        return {
          sequence: idx + 1,
          totalInstalments: 3,
          termNumber: term.termNumber,
          label: `${term.termName} Payment`,
          dueDate: term.paymentDueDate,
          graceExpiresAt: addDaysIso(term.paymentDueDate, term.gracePeriodDays),
          principalNgn: amt,
          surchargeNgn: 0,
          discountNgn: 0,
          amountDueNgn: amt
        };
      });
    }

    // Monthly instalments: 4 payments per academic term = 12 instalments per year (+5% surcharge)
    const perTermCount = book.monthlyInstalmentsPerTerm || 4;
    const totalInstalments = (book.termsPerAcademicYear || 3) * perTermCount;
    const total = params.subscriptionTotalNgn;
    const baseSlice = Math.floor((total / totalInstalments) * 100) / 100;
    const surchargeSlice = Math.floor((params.instalmentSurchargeNgn / totalInstalments) * 100) / 100;
    const rows: CommercialInstalmentPreview[] = [];
    let allocated = 0;
    let allocatedSurcharge = 0;
    let seq = 1;

    for (const term of terms.slice(0, book.termsPerAcademicYear || 3)) {
      for (let m = 1; m <= perTermCount; m++) {
        const isLast = seq === totalInstalments;
        const amountDueNgn = isLast ? roundNgn(total - allocated) : baseSlice;
        const surchargeNgn = isLast ? roundNgn(params.instalmentSurchargeNgn - allocatedSurcharge) : surchargeSlice;
        allocated = roundNgn(allocated + amountDueNgn);
        allocatedSurcharge = roundNgn(allocatedSurcharge + surchargeNgn);
        const dueDate = addDaysIso(term.startDate, (m - 1) * 28);
        rows.push({
          sequence: seq,
          totalInstalments,
          termNumber: term.termNumber,
          label: `${term.termName} — Monthly Instalment ${m} of ${perTermCount} (#${seq}/${totalInstalments})`,
          dueDate,
          graceExpiresAt: addDaysIso(dueDate, term.gracePeriodDays),
          principalNgn: roundNgn(amountDueNgn - surchargeNgn),
          surchargeNgn,
          discountNgn: 0,
          amountDueNgn
        });
        seq += 1;
      }
    }
    return rows;
  }

  // ===========================================================================
  // 4. SOFTWARE ACQUISITION (ONE-TIME & LEASE-TO-OWN) & SUBSCRIPTION CREATION
  // ===========================================================================
  public createSoftwareAcquisition(params: {
    tenantId: string;
    schoolName: string;
    acquisitionType: 'one_time_purchase' | 'lease_to_own';
    selectedSuites: CanonicalSuiteId[];
    selectedOptionalFeatureIds?: string[];
    leaseDepositPercent?: number;
    leaseDurationMonths?: number;
    licenceConditions?: string;
    createdBy: string;
    asOfDate?: string;
  }): { contract: SoftwareAcquisitionContract; invoice: CommercialInvoiceRecord } {
    this.assertPersistenceWritable();
    const quote = this.calculateQuote({
      acquisitionModel: params.acquisitionType,
      selectedSuites: params.selectedSuites,
      selectedOptionalFeatureIds: params.selectedOptionalFeatureIds,
      leaseDepositPercent: params.leaseDepositPercent,
      leaseDurationMonths: params.leaseDurationMonths,
      asOfDate: params.asOfDate
    });

    const depositNgn =
      params.acquisitionType === 'lease_to_own'
        ? roundNgn((quote.softwareAcquisitionTotalNgn * (params.leaseDepositPercent ?? 15)) / 100)
        : 0;
    const leaseDuration = params.acquisitionType === 'lease_to_own' ? (params.leaseDurationMonths ?? 24) : undefined;
    const monthlyInstalment =
      leaseDuration ? roundNgn((quote.softwareAcquisitionTotalNgn - depositNgn) / leaseDuration) : undefined;

    const contract: SoftwareAcquisitionContract = {
      id: `acq_${randomUUID().slice(0, 12)}`,
      tenantId: params.tenantId,
      schoolName: params.schoolName,
      acquisitionType: params.acquisitionType,
      status: 'pending_payment',
      priceBookVersionId: quote.priceBookVersionId,
      currency: quote.currency,
      suitesPurchased: quote.selectedSuites,
      optionalFeaturesPurchased: params.selectedOptionalFeatureIds || [],
      acquisitionPriceNgn: quote.softwareAcquisitionTotalNgn,
      initialDepositNgn: depositNgn,
      amountPaidNgn: 0,
      remainingBalanceNgn: quote.softwareAcquisitionTotalNgn,
      instalmentAmountNgn: monthlyInstalment,
      instalmentFrequency: params.acquisitionType === 'lease_to_own' ? 'monthly' : undefined,
      leaseDurationMonths: leaseDuration,
      instalmentsPaidCount: 0,
      gracePeriodDays: 14,
      earlySettlementDiscountPercent: 10,
      licenceConditions:
        params.licenceConditions ||
        'Institutional perpetual software licence upon full payment. Excludes continuous cloud hosting, messaging, domain renewals, AI usage and vehicle tracking.',
      ownershipEntitlementStatus: 'pending_fulfilment',
      continuousServicesExcluded: true,
      signedPriceSnapshot: quote,
      payments: [],
      createdBy: params.createdBy,
      createdAt: new Date().toISOString()
    };

    const invoice = this.createInvoiceFromQuote({
      tenantId: params.tenantId,
      schoolName: params.schoolName,
      invoiceCategory: params.acquisitionType === 'one_time_purchase' ? 'software_acquisition' : 'lease_to_own',
      acquisitionId: contract.id,
      quote,
      dueDate: quote.instalmentSchedule[0]?.dueDate || quote.asOfDate
    });

    this.state.acquisitions.push(contract);
    this.persist();
    return { contract, invoice };
  }

  public recordAcquisitionPayment(params: {
    tenantId: string;
    acquisitionId: string;
    amountNgn: number;
    paymentKind: 'one_time_full' | 'initial_deposit' | 'lease_instalment' | 'early_settlement' | 'approved_adjustment';
    invoiceId: string;
    paymentReference: string;
    notes?: string;
  }): SoftwareAcquisitionContract {
    this.assertPersistenceWritable();
    const contract = this.state.acquisitions.find(a => a.id === params.acquisitionId);
    if (!contract) throw new Error('ACQUISITION_NOT_FOUND');
    if (contract.tenantId !== params.tenantId) throw new Error('CROSS_TENANT_ACCESS_DENIED');

    contract.amountPaidNgn = roundNgn(contract.amountPaidNgn + params.amountNgn);
    contract.remainingBalanceNgn = Math.max(0, roundNgn(contract.acquisitionPriceNgn - contract.amountPaidNgn));
    if (params.paymentKind === 'lease_instalment') {
      contract.instalmentsPaidCount += 1;
    }

    contract.payments.push({
      id: `acqpay_${randomUUID().slice(0, 10)}`,
      paymentKind: params.paymentKind,
      instalmentNumber: params.paymentKind === 'lease_instalment' ? contract.instalmentsPaidCount : undefined,
      amountNgn: params.amountNgn,
      invoiceId: params.invoiceId,
      paymentReference: params.paymentReference,
      recordedAt: new Date().toISOString(),
      notes: params.notes
    });

    if (contract.remainingBalanceNgn <= 0 || params.paymentKind === 'early_settlement') {
      contract.remainingBalanceNgn = 0;
      contract.status = 'completed_owned';
      contract.ownershipEntitlementStatus =
        contract.acquisitionType === 'one_time_purchase' ? 'perpetual_use_granted' : 'ownership_transferred';
      contract.acquisitionDate = contract.acquisitionDate || new Date().toISOString();
      contract.ownershipGrantedAt = new Date().toISOString();
      contract.perpetualCertificateId = `CERT-CS-${contract.id.toUpperCase().slice(-8)}`;
    } else {
      contract.status = 'active';
      contract.ownershipEntitlementStatus = 'lease_equity_accruing';
    }

    const inv = this.state.invoices.find(i => i.id === params.invoiceId && i.tenantId === params.tenantId);
    if (inv) {
      inv.cashPaidNgn = roundNgn(inv.cashPaidNgn + params.amountNgn);
      inv.paymentReference = params.paymentReference;
      if (inv.cashPaidNgn + inv.whtDeductedNgn >= inv.grossTotalNgn) {
        inv.status = 'paid';
        inv.paidAt = new Date().toISOString();
      } else {
        inv.status = 'partially_paid';
      }
    }

    this.persist();
    return contract;
  }

  public createSubscription(params: {
    tenantId: string;
    schoolName: string;
    paymentSchedule: SubscriptionPaymentSchedule;
    selectedSuites: CanonicalSuiteId[];
    selectedOptionalFeatureIds?: string[];
    studentCapacityTierCode?: string;
    promoCode?: string;
    createdBy: string;
    asOfDate?: string;
  }): { subscription: SchoolSubscriptionContract; invoices: CommercialInvoiceRecord[] } {
    this.assertPersistenceWritable();
    const book = this.getActivePriceBook();
    const quote = this.calculateQuote({
      acquisitionModel: 'subscription',
      subscriptionSchedule: params.paymentSchedule,
      selectedSuites: params.selectedSuites,
      selectedOptionalFeatureIds: params.selectedOptionalFeatureIds,
      studentCapacityTierCode: params.studentCapacityTierCode || 'tier_200',
      promoCode: params.promoCode,
      asOfDate: params.asOfDate
    });

    const tier =
      book.studentCapacityTiers.find(t => t.tierCode === (params.studentCapacityTierCode || 'tier_200')) ||
      book.studentCapacityTiers[0];

    const sub: SchoolSubscriptionContract = {
      id: `sub_${randomUUID().slice(0, 12)}`,
      tenantId: params.tenantId,
      schoolName: params.schoolName,
      paymentSchedule: params.paymentSchedule,
      status: 'pending_payment',
      priceBookVersionId: quote.priceBookVersionId,
      currency: quote.currency,
      suites: quote.selectedSuites,
      optionalFeatures: params.selectedOptionalFeatureIds || [],
      studentCapacityTierCode: tier.tierCode,
      licensedStudentCapacity: tier.maxStudents ?? 10000,
      baseThreeTermNgn: quote.recurringSubscriptionBaseThreeTermNgn,
      multiSuiteDiscountNgn: quote.multiSuiteDiscountNgn,
      annualDiscountNgn: quote.annualDiscountNgn,
      instalmentSurchargeNgn: quote.instalmentSurchargeNgn,
      scheduleTotalNgn: roundNgn(
        quote.recurringSubscriptionBaseThreeTermNgn - quote.annualDiscountNgn + quote.instalmentSurchargeNgn - quote.promoDiscountNgn
      ),
      instalments: quote.instalmentSchedule.map(inst => ({ ...inst, status: 'scheduled' })),
      signedPriceSnapshot: quote,
      createdBy: params.createdBy,
      createdAt: new Date().toISOString()
    };

    // Issue invoice(s): 1 for annual_upfront, 3 linked term invoices for three_academic_terms,
    // or first instalment invoice (with 12 linked schedule obligations) for monthly_instalments_4_per_term.
    const generatedInvoices: CommercialInvoiceRecord[] = [];
    const standardVatRate = quote.vatRatePercent;

    const instalmentsToInvoice =
      params.paymentSchedule === 'three_academic_terms'
        ? sub.instalments
        : [sub.instalments[0]];

    for (const inst of instalmentsToInvoice) {
      if (!inst) continue;
      const vatNgn = roundNgn((inst.amountDueNgn * standardVatRate) / 100);
      const inv: CommercialInvoiceRecord = {
        id: `inv_${randomUUID().slice(0, 12)}`,
        invoiceNumber: `INV-CS-${new Date().getUTCFullYear()}-${randomUUID().slice(0, 6).toUpperCase()}`,
        tenantId: params.tenantId,
        schoolName: params.schoolName,
        invoiceCategory: 'subscription',
        subscriptionId: sub.id,
        priceBookVersionId: quote.priceBookVersionId,
        currency: quote.currency,
        subtotalNgn: inst.amountDueNgn,
        discountNgn: inst.discountNgn,
        vatRatePercent: standardVatRate,
        vatNgn,
        grossTotalNgn: roundNgn(inst.amountDueNgn + vatNgn),
        whtDeductedNgn: 0,
        cashPaidNgn: 0,
        status: 'issued',
        dueDate: inst.dueDate,
        lineItems: [
          {
            lineCategory: 'suite_subscription',
            description: `${inst.label} (${sub.suites.join(', ')})`,
            quantity: 1,
            unit: 'instalment',
            unitPriceNgn: inst.principalNgn,
            lineTotalNgn: inst.principalNgn,
            taxClassification: 'taxable_standard',
            vatRatePercent: standardVatRate,
            vatAmountNgn: roundNgn((inst.principalNgn * standardVatRate) / 100)
          },
          ...(inst.surchargeNgn > 0
            ? [
                {
                  lineCategory: 'instalment_surcharge',
                  description: `Monthly Instalment Administrative Surcharge (${book.monthlyInstalmentSurchargePercent}%)`,
                  quantity: 1,
                  unit: 'surcharge',
                  unitPriceNgn: inst.surchargeNgn,
                  lineTotalNgn: inst.surchargeNgn,
                  taxClassification: 'taxable_standard' as const,
                  vatRatePercent: standardVatRate,
                  vatAmountNgn: roundNgn((inst.surchargeNgn * standardVatRate) / 100)
                }
              ]
            : []),
          ...(vatNgn > 0
            ? [
                {
                  lineCategory: 'vat_tax',
                  description: `Nigeria VAT (${standardVatRate}%)`,
                  quantity: 1,
                  unit: 'tax',
                  unitPriceNgn: vatNgn,
                  lineTotalNgn: vatNgn,
                  taxClassification: 'tax_line' as const,
                  vatRatePercent: standardVatRate,
                  vatAmountNgn: 0
                }
              ]
            : [])
        ],
        createdAt: new Date().toISOString()
      };
      inst.status = 'invoiced';
      inst.invoiceId = inv.id;
      this.state.invoices.push(inv);
      generatedInvoices.push(inv);
    }

    this.state.subscriptions.push(sub);
    this.persist();
    return { subscription: sub, invoices: generatedInvoices };
  }

  public createStandaloneServiceInvoice(params: {
    tenantId: string;
    schoolName: string;
    invoiceCategory: CommercialInvoiceRecord['invoiceCategory'];
    serviceIds: Array<{ serviceId: string; quantity?: number; customDescription?: string }>;
    dueDate?: string;
    asOfDate?: string;
  }): CommercialInvoiceRecord {
    this.assertPersistenceWritable();
    const book = this.getActivePriceBook();
    const asOfDate = (params.asOfDate || new Date().toISOString()).slice(0, 10);
    const vatRule = this.resolveEffectiveTaxRule('VAT', 'standard_commercial_supply', asOfDate);
    const vatRate = vatRule ? vatRule.ratePercent : 7.5;

    const lineItems: CommercialQuoteLineItem[] = [];
    for (const entry of params.serviceIds) {
      const item = book.items.find(i => i.serviceId === entry.serviceId && i.isActive);
      if (!item) throw new Error(`Service not found in active price book: ${entry.serviceId}`);
      const qty = Math.max(1, entry.quantity ?? 1);
      const total = roundNgn(item.amountNgn * qty);
      const itemVatRate = item.taxClassification === 'taxable_standard' ? vatRate : 0;
      lineItems.push({
        lineCategory:
          item.itemCategory === 'domain_service'
            ? 'domain_service'
            : item.itemCategory === 'vehicle_tracking'
              ? 'vehicle_tracking'
              : item.itemCategory === 'infrastructure_hosting'
                ? 'infrastructure_hosting'
                : item.itemCategory === 'professional_service'
                  ? 'professional_service'
                  : 'metered_consumption',
        serviceId: item.serviceId,
        description: entry.customDescription || item.displayName,
        quantity: qty,
        unit: item.billingUnit,
        unitPriceNgn: item.amountNgn,
        lineTotalNgn: total,
        taxClassification: item.taxClassification,
        vatRatePercent: itemVatRate,
        vatAmountNgn: roundNgn((total * itemVatRate) / 100),
        approvalStatus: item.approvalStatus
      });
    }

    const subtotalNgn = roundNgn(lineItems.reduce((s, li) => s + li.lineTotalNgn, 0));
    const vatNgn = roundNgn(lineItems.reduce((s, li) => s + li.vatAmountNgn, 0));
    if (vatNgn > 0) {
      lineItems.push({
        lineCategory: 'vat_tax',
        description: `Nigeria VAT (${vatRate}%)`,
        quantity: 1,
        unit: 'tax',
        unitPriceNgn: vatNgn,
        lineTotalNgn: vatNgn,
        taxClassification: 'tax_line',
        vatRatePercent: vatRate,
        vatAmountNgn: 0
      });
    }

    const inv: CommercialInvoiceRecord = {
      id: `inv_${randomUUID().slice(0, 12)}`,
      invoiceNumber: `INV-CS-${new Date().getUTCFullYear()}-${randomUUID().slice(0, 6).toUpperCase()}`,
      tenantId: params.tenantId,
      schoolName: params.schoolName,
      invoiceCategory: params.invoiceCategory,
      priceBookVersionId: book.id,
      currency: book.currency,
      subtotalNgn,
      discountNgn: 0,
      vatRatePercent: vatRate,
      vatNgn,
      grossTotalNgn: roundNgn(subtotalNgn + vatNgn),
      whtDeductedNgn: 0,
      cashPaidNgn: 0,
      status: 'issued',
      dueDate: params.dueDate || addDaysIso(asOfDate, 14),
      lineItems,
      createdAt: new Date().toISOString()
    };

    this.state.invoices.push(inv);
    this.persist();
    return inv;
  }

  private createInvoiceFromQuote(params: {
    tenantId: string;
    schoolName: string;
    invoiceCategory: CommercialInvoiceRecord['invoiceCategory'];
    acquisitionId?: string;
    subscriptionId?: string;
    quote: CommercialQuoteResult;
    dueDate: string;
  }): CommercialInvoiceRecord {
    const inv: CommercialInvoiceRecord = {
      id: `inv_${randomUUID().slice(0, 12)}`,
      invoiceNumber: `INV-CS-${new Date().getUTCFullYear()}-${randomUUID().slice(0, 6).toUpperCase()}`,
      tenantId: params.tenantId,
      schoolName: params.schoolName,
      invoiceCategory: params.invoiceCategory,
      acquisitionId: params.acquisitionId,
      subscriptionId: params.subscriptionId,
      priceBookVersionId: params.quote.priceBookVersionId,
      currency: params.quote.currency,
      subtotalNgn: params.quote.taxableSubtotalNgn,
      discountNgn: roundNgn(params.quote.multiSuiteDiscountNgn + params.quote.annualDiscountNgn + params.quote.promoDiscountNgn),
      vatRatePercent: params.quote.vatRatePercent,
      vatNgn: params.quote.vatAmountNgn,
      grossTotalNgn: params.quote.grossInvoiceTotalNgn,
      whtDeductedNgn: 0,
      cashPaidNgn: 0,
      status: 'issued',
      dueDate: params.dueDate,
      lineItems: params.quote.lineItems,
      createdAt: new Date().toISOString()
    };
    this.state.invoices.push(inv);
    return inv;
  }

  // ===========================================================================
  // 5. WITHHOLDING TAX (WHT) CREDIT RECORDING & RECONCILIATION
  // ===========================================================================
  public recordWhtCreditSettlement(params: {
    tenantId: string;
    invoiceId: string;
    customerWhtStatus: WhtCreditRecord['customerWhtStatus'];
    transactionClassification: string;
    whtRatePercent: number;
    cashReceivedNgn: number;
    certificateNumber?: string;
    remittanceEvidenceRef?: string;
    effectiveDate?: string;
  }): WhtCreditRecord {
    this.assertPersistenceWritable();
    const invoice = this.state.invoices.find(i => i.id === params.invoiceId);
    if (!invoice) throw new Error('INVOICE_NOT_FOUND');
    if (invoice.tenantId !== params.tenantId) throw new Error('CROSS_TENANT_ACCESS_DENIED');

    if (params.customerWhtStatus !== 'wht_deducting_entity') {
      throw new Error('WHT_NOT_APPLICABLE_FOR_CUSTOMER_STATUS');
    }

    // WHT is calculated on tax-exclusive subtotal; gross invoice is NEVER reduced as a discount.
    const whtDeductionNgn = roundNgn((invoice.subtotalNgn * params.whtRatePercent) / 100);
    const expectedCash = roundNgn(invoice.grossTotalNgn - whtDeductionNgn);

    if (Math.abs(params.cashReceivedNgn - expectedCash) > 1) {
      throw new Error(
        `WHT_SETTLEMENT_MISMATCH: Expected cash ${expectedCash} + WHT ${whtDeductionNgn} = gross invoice ${invoice.grossTotalNgn}`
      );
    }

    const record: WhtCreditRecord = {
      id: `wht_${randomUUID().slice(0, 10)}`,
      tenantId: params.tenantId,
      invoiceId: invoice.id,
      customerWhtStatus: params.customerWhtStatus,
      transactionClassification: params.transactionClassification,
      whtRatePercent: params.whtRatePercent,
      grossInvoiceNgn: invoice.grossTotalNgn,
      vatNgn: invoice.vatNgn,
      whtDeductionNgn,
      cashReceivedNgn: params.cashReceivedNgn,
      whtCreditReceivableNgn: whtDeductionNgn,
      certificateNumber: params.certificateNumber,
      remittanceEvidenceRef: params.remittanceEvidenceRef,
      reconciliationStatus: params.certificateNumber ? 'certificate_submitted' : 'pending_certificate',
      effectiveDate: (params.effectiveDate || new Date().toISOString()).slice(0, 10),
      createdAt: new Date().toISOString()
    };

    invoice.whtDeductedNgn = whtDeductionNgn;
    invoice.cashPaidNgn = params.cashReceivedNgn;
    invoice.status = 'paid';
    invoice.paidAt = new Date().toISOString();

    this.state.whtCredits.push(record);
    this.persist();
    return record;
  }

  public reconcileWhtCredit(
    whtCreditId: string,
    params: { certificateNumber: string; remittanceEvidenceRef: string; verifiedBy: string }
  ): WhtCreditRecord {
    this.assertPersistenceWritable();
    const rec = this.state.whtCredits.find(w => w.id === whtCreditId);
    if (!rec) throw new Error('WHT_CREDIT_NOT_FOUND');
    rec.certificateNumber = params.certificateNumber;
    rec.remittanceEvidenceRef = params.remittanceEvidenceRef;
    rec.reconciliationStatus = 'verified_credit_note';
    rec.verifiedBy = params.verifiedBy;
    rec.verifiedAt = new Date().toISOString();
    this.persist();
    return rec;
  }

  // ===========================================================================
  // 6. CONTINUOUS SERVICES, UNIFIED USAGE METERING & PREPAID WALLETS
  // ===========================================================================
  public registerContinuousService(params: {
    tenantId: string;
    schoolName: string;
    serviceId: string;
    activeQuantity?: number;
    renewalDate?: string;
    expiryDate?: string;
    metadata?: Record<string, unknown>;
  }): ContinuousServiceSubscriptionRecord {
    this.assertPersistenceWritable();
    const book = this.getActivePriceBook();
    const item = book.items.find(i => i.serviceId === params.serviceId && i.isActive);
    if (!item) throw new Error(`Continuous service not found in price book: ${params.serviceId}`);

    const existing = this.state.continuousServices.find(
      s => s.tenantId === params.tenantId && s.serviceId === params.serviceId
    );
    if (existing) {
      existing.activeQuantity = params.activeQuantity ?? existing.activeQuantity;
      existing.renewalDate = params.renewalDate ?? existing.renewalDate;
      existing.expiryDate = params.expiryDate ?? existing.expiryDate;
      existing.metadata = { ...(existing.metadata || {}), ...(params.metadata || {}) };
      this.persist();
      return existing;
    }

    const record: ContinuousServiceSubscriptionRecord = {
      id: `cs_${randomUUID().slice(0, 10)}`,
      tenantId: params.tenantId,
      schoolName: params.schoolName,
      serviceId: item.serviceId,
      serviceCategory: item.itemCategory,
      billingModel: item.billingModel,
      billingUnit: item.billingUnit,
      rateNgn: item.amountNgn,
      activeQuantity: params.activeQuantity ?? 1,
      billingFrequency: item.billingFrequency,
      renewalDate: params.renewalDate,
      expiryDate: params.expiryDate,
      status: 'active',
      metadata: params.metadata,
      createdAt: new Date().toISOString()
    };
    this.state.continuousServices.push(record);
    this.persist();
    return record;
  }

  public getOrCreateWallet(
    tenantId: string,
    walletScope: PrepaidWalletRecord['walletScope'] = 'operational_services'
  ): PrepaidWalletRecord {
    let wallet = this.state.wallets.find(w => w.tenantId === tenantId && w.walletScope === walletScope);
    if (!wallet) {
      this.assertPersistenceWritable();
      wallet = {
        id: `wal_${randomUUID().slice(0, 10)}`,
        tenantId,
        walletScope,
        currency: 'NGN',
        balanceMinor: 0,
        lowBalanceThresholdMinor: 500000,
        transactions: []
      };
      this.state.wallets.push(wallet);
      this.persist();
    }
    return wallet;
  }

  public topUpWallet(params: {
    tenantId: string;
    walletScope?: PrepaidWalletRecord['walletScope'];
    amountMinor: number;
    idempotencyKey: string;
    paymentReference: string;
    description?: string;
  }): PrepaidWalletRecord {
    this.assertPersistenceWritable();
    if (params.amountMinor <= 0) throw new Error('TOPUP_AMOUNT_MUST_BE_POSITIVE');
    const wallet = this.getOrCreateWallet(params.tenantId, params.walletScope || 'operational_services');
    if (wallet.transactions.some(t => t.idempotencyKey === params.idempotencyKey)) {
      return wallet;
    }
    wallet.balanceMinor += params.amountMinor;
    wallet.transactions.push({
      id: `wtx_${randomUUID().slice(0, 10)}`,
      transactionType: 'topup',
      amountMinor: params.amountMinor,
      balanceAfterMinor: wallet.balanceMinor,
      idempotencyKey: params.idempotencyKey,
      referenceType: 'payment',
      referenceId: params.paymentReference,
      description: params.description || `Prepaid wallet top-up (${params.paymentReference})`,
      createdAt: new Date().toISOString()
    });
    this.persist();
    return wallet;
  }

  public recordUsageEvent(input: CommercialUsageEventInput): CommercialUsageEventRecord {
    this.assertPersistenceWritable();
    // Idempotency guarantee per tenant
    const existing = this.state.usageEvents.find(
      e => e.tenantId === input.tenantId && e.idempotencyKey === input.idempotencyKey
    );
    if (existing) return existing;

    const book = this.getActivePriceBook();
    const item = book.items.find(i => i.serviceId === input.serviceId || i.meterId === input.meterId);
    const customerRateMinor = item ? Math.round(item.amountNgn * 100) : 0;
    const isBillable = input.processingStatus === 'completed_billable';
    const billableQuantity = isBillable ? input.quantity : 0;
    const billableAmountMinor = isBillable ? Math.round(billableQuantity * customerRateMinor) : 0;

    let settlementMode: CommercialUsageEventRecord['settlementMode'] = 'non_billable';
    let reconciliationStatus: CommercialUsageEventRecord['reconciliationStatus'] = 'excluded_failed';
    let walletTransactionId: string | undefined;

    if (isBillable) {
      const useWallet = item?.billingModel === 'prepaid_wallet' || item?.overagePolicy === 'prepaid_wallet_debit';
      if (useWallet && billableAmountMinor > 0) {
        const walletScope: PrepaidWalletRecord['walletScope'] =
          item?.itemCategory === 'communication_service'
            ? 'messaging'
            : item?.itemCategory === 'vehicle_tracking'
              ? 'vehicle_tracking'
              : 'operational_services';
        const wallet = this.getOrCreateWallet(input.tenantId, walletScope);
        if (wallet.balanceMinor >= billableAmountMinor) {
          wallet.balanceMinor -= billableAmountMinor;
          const txId = `wtx_${randomUUID().slice(0, 10)}`;
          wallet.transactions.push({
            id: txId,
            transactionType: 'usage_debit',
            amountMinor: billableAmountMinor,
            balanceAfterMinor: wallet.balanceMinor,
            idempotencyKey: `debit:${input.idempotencyKey}`,
            referenceType: input.sourceSystem,
            referenceId: input.sourceReference,
            description: `${item?.displayName || input.serviceId} (${input.quantity} ${input.unit})`,
            createdAt: new Date().toISOString()
          });
          walletTransactionId = txId;
          settlementMode = 'prepaid_wallet';
          reconciliationStatus = 'wallet_debited';
        } else {
          settlementMode = 'postpaid_statement';
          reconciliationStatus = 'unreconciled';
        }
      } else {
        settlementMode = 'postpaid_statement';
        reconciliationStatus = 'unreconciled';
      }
    }

    const record: CommercialUsageEventRecord = {
      ...input,
      id: `usg_${randomUUID().slice(0, 12)}`,
      currency: input.currency || book.currency,
      serviceCategory: item?.itemCategory || 'metered_consumption',
      customerRateMinor,
      allowanceConsumed: 0,
      billableQuantity,
      billableAmountMinor,
      settlementMode,
      reconciliationStatus,
      walletTransactionId,
      occurredAt: input.occurredAt || new Date().toISOString(),
      recordedAt: new Date().toISOString()
    };

    this.state.usageEvents.push(record);
    this.persist();
    return record;
  }

  public generatePostpaidUsageInvoice(params: {
    tenantId: string;
    schoolName: string;
    periodLabel: string;
    asOfDate?: string;
  }): CommercialInvoiceRecord {
    this.assertPersistenceWritable();
    const book = this.getActivePriceBook();
    const asOfDate = (params.asOfDate || new Date().toISOString()).slice(0, 10);
    const vatRule = this.resolveEffectiveTaxRule('VAT', 'standard_commercial_supply', asOfDate);
    const vatRate = vatRule ? vatRule.ratePercent : 7.5;

    const pendingEvents = this.state.usageEvents.filter(
      e =>
        e.tenantId === params.tenantId &&
        e.processingStatus === 'completed_billable' &&
        e.settlementMode === 'postpaid_statement' &&
        e.reconciliationStatus === 'unreconciled' &&
        e.billableAmountMinor > 0
    );

    // Group by serviceId
    const byService = new Map<string, { qty: number; unit: string; amountMinor: number; category: string }>();
    for (const ev of pendingEvents) {
      const cur = byService.get(ev.serviceId) || { qty: 0, unit: ev.unit, amountMinor: 0, category: ev.serviceCategory };
      cur.qty += ev.billableQuantity;
      cur.amountMinor += ev.billableAmountMinor;
      byService.set(ev.serviceId, cur);
    }

    const lineItems: CommercialQuoteLineItem[] = [];
    for (const [serviceId, agg] of byService.entries()) {
      const totalNgn = roundNgn(agg.amountMinor / 100);
      const unitNgn = agg.qty > 0 ? roundNgn(totalNgn / agg.qty) : totalNgn;
      lineItems.push({
        lineCategory: agg.category === 'vehicle_tracking' ? 'vehicle_tracking' : 'metered_consumption',
        serviceId,
        description: `Metered Consumption (${params.periodLabel}) — ${serviceId}`,
        quantity: agg.qty,
        unit: agg.unit,
        unitPriceNgn: unitNgn,
        lineTotalNgn: totalNgn,
        taxClassification: 'taxable_standard',
        vatRatePercent: vatRate,
        vatAmountNgn: roundNgn((totalNgn * vatRate) / 100)
      });
    }

    const subtotalNgn = roundNgn(lineItems.reduce((s, li) => s + li.lineTotalNgn, 0));
    const vatNgn = roundNgn(lineItems.reduce((s, li) => s + li.vatAmountNgn, 0));
    if (vatNgn > 0) {
      lineItems.push({
        lineCategory: 'vat_tax',
        description: `Nigeria VAT (${vatRate}%)`,
        quantity: 1,
        unit: 'tax',
        unitPriceNgn: vatNgn,
        lineTotalNgn: vatNgn,
        taxClassification: 'tax_line',
        vatRatePercent: vatRate,
        vatAmountNgn: 0
      });
    }

    const inv: CommercialInvoiceRecord = {
      id: `inv_${randomUUID().slice(0, 12)}`,
      invoiceNumber: `INV-USG-${new Date().getUTCFullYear()}-${randomUUID().slice(0, 6).toUpperCase()}`,
      tenantId: params.tenantId,
      schoolName: params.schoolName,
      invoiceCategory: 'metered_consumption',
      priceBookVersionId: book.id,
      currency: book.currency,
      subtotalNgn,
      discountNgn: 0,
      vatRatePercent: vatRate,
      vatNgn,
      grossTotalNgn: roundNgn(subtotalNgn + vatNgn),
      whtDeductedNgn: 0,
      cashPaidNgn: 0,
      status: 'issued',
      dueDate: addDaysIso(asOfDate, 14),
      lineItems,
      createdAt: new Date().toISOString()
    };

    for (const ev of pendingEvents) {
      ev.reconciliationStatus = 'invoiced';
      ev.usageStatementId = inv.id;
    }

    this.state.invoices.push(inv);
    this.persist();
    return inv;
  }

  // ===========================================================================
  // 7. STUDENT CAPACITY SOFT OVER-LIMIT POLICY & AUTO NEXT-TERM UPGRADE INVOICE
  // ===========================================================================
  public evaluateStudentCapacity(params: {
    tenantId: string;
    schoolName: string;
    subscriptionId?: string;
    licensedCapacity: number;
    currentStudentCount: number;
    noticeRecipients: string[];
    evaluatedAt?: string;
    generateNextTermInvoice?: boolean;
  }): {
    withinLicensedLimit: boolean;
    enrolmentBlocked: false;
    withinSoftGraceBuffer: boolean;
    overageEvent?: StudentOverageEventRecord;
    upgradeInvoice?: CommercialInvoiceRecord;
  } {
    const book = this.getActivePriceBook();
    const policy = book.studentOveragePolicy;
    const nowIso = params.evaluatedAt || new Date().toISOString();

    if (params.currentStudentCount <= params.licensedCapacity) {
      return {
        withinLicensedLimit: true,
        enrolmentBlocked: false,
        withinSoftGraceBuffer: true
      };
    }

    this.assertPersistenceWritable();

    const softGraceLimit = Math.ceil(params.licensedCapacity * (1 + policy.softGraceBufferPercent / 100));
    const overLimitCount = params.currentStudentCount - params.licensedCapacity;
    const withinSoftGraceBuffer = params.currentStudentCount <= softGraceLimit;

    // Identify next capacity tier from configured tiers (200, 500, 1200, 5000, custom)
    const sortedTiers = [...book.studentCapacityTiers]
      .filter(t => t.isActive)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const nextTier =
      sortedTiers.find(t => (t.maxStudents === null ? true : t.maxStudents >= params.currentStudentCount)) ||
      sortedTiers[sortedTiers.length - 1];

    const graceExpiresAt = new Date(
      new Date(nowIso).getTime() + Math.max(14, policy.minNoticeDays) * 24 * 60 * 60 * 1000
    ).toISOString();

    const event: StudentOverageEventRecord = {
      id: `ovr_${randomUUID().slice(0, 10)}`,
      tenantId: params.tenantId,
      schoolName: params.schoolName,
      subscriptionId: params.subscriptionId,
      licensedCapacity: params.licensedCapacity,
      softGraceLimit,
      recordedStudentCount: params.currentStudentCount,
      overLimitStudentCount: overLimitCount,
      thresholdExceededAt: nowIso,
      noticeSentAt: nowIso,
      noticeRecipients: params.noticeRecipients,
      graceExpiresAt,
      nextTierCode: nextTier.tierCode,
      nextTierName: nextTier.tierName,
      nextTierCapacity: nextTier.maxStudents,
      nextTierPriceNgn: nextTier.threeTermSurchargeNgn,
      enrolmentBlocked: false,
      status: 'notice_sent'
    };

    let upgradeInvoice: CommercialInvoiceRecord | undefined;
    if ((params.generateNextTermInvoice ?? policy.autoGenerateNextTermUpgradeInvoice) && nextTier.threeTermSurchargeNgn > 0) {
      const nextTermDueDate = book.academicCalendar.terms[1]?.paymentDueDate || addDaysIso(nowIso.slice(0, 10), 30);
      const vatRule = this.resolveEffectiveTaxRule('VAT', 'standard_commercial_supply', nowIso.slice(0, 10));
      const vatRate = vatRule ? vatRule.ratePercent : 7.5;
      // Next-term proportional capacity upgrade delta (1 term = 1/3 of 3-term surcharge)
      const nextTermDeltaNgn = roundNgn(nextTier.threeTermSurchargeNgn / 3);
      const vatNgn = roundNgn((nextTermDeltaNgn * vatRate) / 100);
      upgradeInvoice = {
        id: `inv_${randomUUID().slice(0, 12)}`,
        invoiceNumber: `INV-CAP-${new Date().getUTCFullYear()}-${randomUUID().slice(0, 6).toUpperCase()}`,
        tenantId: params.tenantId,
        schoolName: params.schoolName,
        invoiceCategory: 'capacity_upgrade',
        subscriptionId: params.subscriptionId,
        priceBookVersionId: book.id,
        currency: book.currency,
        subtotalNgn: nextTermDeltaNgn,
        discountNgn: 0,
        vatRatePercent: vatRate,
        vatNgn,
        grossTotalNgn: roundNgn(nextTermDeltaNgn + vatNgn),
        whtDeductedNgn: 0,
        cashPaidNgn: 0,
        status: 'issued',
        dueDate: nextTermDueDate,
        lineItems: [
          {
            lineCategory: 'student_capacity_upgrade',
            serviceId: nextTier.tierCode,
            description: `Next-Term Student Capacity Tier Upgrade to ${nextTier.tierName} (Recorded ${params.currentStudentCount} students vs ${params.licensedCapacity} limit)`,
            quantity: 1,
            unit: 'academic_term',
            unitPriceNgn: nextTermDeltaNgn,
            lineTotalNgn: nextTermDeltaNgn,
            taxClassification: 'taxable_standard',
            vatRatePercent: vatRate,
            vatAmountNgn: vatNgn
          },
          ...(vatNgn > 0
            ? [
                {
                  lineCategory: 'vat_tax',
                  description: `Nigeria VAT (${vatRate}%)`,
                  quantity: 1,
                  unit: 'tax',
                  unitPriceNgn: vatNgn,
                  lineTotalNgn: vatNgn,
                  taxClassification: 'tax_line' as const,
                  vatRatePercent: vatRate,
                  vatAmountNgn: 0
                }
              ]
            : [])
        ],
        createdAt: new Date().toISOString()
      };
      this.state.invoices.push(upgradeInvoice);
      event.nextTermUpgradeInvoiceId = upgradeInvoice.id;
      event.status = 'upgrade_invoiced';
    }

    this.state.studentOverages.push(event);
    this.persist();
    return {
      withinLicensedLimit: false,
      enrolmentBlocked: false,
      withinSoftGraceBuffer,
      overageEvent: event,
      upgradeInvoice
    };
  }

  public approveStudentOverageException(
    overageId: string,
    params: { approvedBy: string; reason: string }
  ): StudentOverageEventRecord {
    this.assertPersistenceWritable();
    const rec = this.state.studentOverages.find(o => o.id === overageId);
    if (!rec) throw new Error('OVERAGE_EVENT_NOT_FOUND');
    rec.status = 'exception_approved';
    rec.exceptionApprovedBy = params.approvedBy;
    rec.exceptionReason = params.reason;
    rec.exceptionApprovedAt = new Date().toISOString();
    this.persist();
    return rec;
  }

  // ===========================================================================
  // 8. TENANT-SCOPED QUERIES (Cross-Tenant Enforcement)
  // ===========================================================================
  public getTenantCommercialProfile(requestedTenantId: string, callerTenantId: string, isPlatformAdmin: boolean) {
    if (!isPlatformAdmin && requestedTenantId !== callerTenantId) {
      throw new Error('CROSS_TENANT_ACCESS_DENIED');
    }
    return {
      tenantId: requestedTenantId,
      acquisitions: this.state.acquisitions.filter(a => a.tenantId === requestedTenantId),
      subscriptions: this.state.subscriptions.filter(s => s.tenantId === requestedTenantId),
      invoices: this.state.invoices.filter(i => i.tenantId === requestedTenantId),
      continuousServices: this.state.continuousServices.filter(c => c.tenantId === requestedTenantId),
      wallets: this.state.wallets.filter(w => w.tenantId === requestedTenantId),
      usageEvents: this.state.usageEvents.filter(u => u.tenantId === requestedTenantId),
      whtCredits: this.state.whtCredits.filter(w => w.tenantId === requestedTenantId),
      studentOverages: this.state.studentOverages.filter(o => o.tenantId === requestedTenantId)
    };
  }

  // ===========================================================================
  // 9. 19-LINE FINANCIAL REPORTING DASHBOARD (Actuals vs Estimates vs Drafts)
  // ===========================================================================
  public getFinancialReportingSummary(): FinancialReportingSummary {
    const book = this.getActivePriceBook();
    const sumLines = (pred: (inv: CommercialInvoiceRecord, li: CommercialQuoteLineItem) => boolean): number =>
      roundNgn(
        this.state.invoices.reduce((acc, inv) => {
          return acc + inv.lineItems.filter(li => pred(inv, li)).reduce((s, li) => s + li.lineTotalNgn, 0);
        }, 0)
      );

    const oneTimeSoftwareSalesNgn = roundNgn(
      this.state.acquisitions
        .filter(a => a.acquisitionType === 'one_time_purchase')
        .reduce((s, a) => s + a.amountPaidNgn, 0)
    );
    const leaseToOwnReceivablesNgn = roundNgn(
      this.state.acquisitions
        .filter(a => a.acquisitionType === 'lease_to_own')
        .reduce((s, a) => s + a.remainingBalanceNgn, 0)
    );
    const leaseToOwnCollectedNgn = roundNgn(
      this.state.acquisitions
        .filter(a => a.acquisitionType === 'lease_to_own')
        .reduce((s, a) => s + a.amountPaidNgn, 0)
    );
    const subscriptionRevenueNgn = roundNgn(
      this.state.invoices
        .filter(i => i.invoiceCategory === 'subscription' || i.invoiceCategory === 'capacity_upgrade')
        .reduce((s, i) => s + i.subtotalNgn, 0)
    );
    const annualSubscriptionDiscountsNgn = roundNgn(
      this.state.subscriptions.reduce((s, sub) => s + sub.annualDiscountNgn, 0)
    );
    const threeTermCollectionsNgn = roundNgn(
      this.state.subscriptions
        .filter(s => s.paymentSchedule === 'three_academic_terms')
        .reduce((s, sub) => s + sub.instalments.filter(i => i.status === 'paid').reduce((x, i) => x + i.amountDueNgn, 0), 0)
    );
    const monthlyInstalmentCollectionsNgn = roundNgn(
      this.state.subscriptions
        .filter(s => s.paymentSchedule === 'monthly_instalments_4_per_term')
        .reduce((s, sub) => s + sub.instalments.filter(i => i.status === 'paid').reduce((x, i) => x + i.amountDueNgn, 0), 0)
    );
    const optionalFeatureSubscriptionsNgn = sumLines((_, li) => li.lineCategory === 'optional_feature_subscription');
    const meteredConsumptionRevenueNgn = roundNgn(
      this.state.usageEvents
        .filter(e => e.processingStatus === 'completed_billable')
        .reduce((s, e) => s + e.billableAmountMinor / 100, 0)
    );
    const communicationRevenueNgn = roundNgn(
      this.state.usageEvents
        .filter(e => e.processingStatus === 'completed_billable' && e.serviceCategory === 'communication_service')
        .reduce((s, e) => s + e.billableAmountMinor / 100, 0)
    );
    const domainRegistrationAndRenewalRevenueNgn = sumLines((_, li) => li.lineCategory === 'domain_service');
    const vehicleTrackingRevenueNgn = roundNgn(
      sumLines((_, li) => li.lineCategory === 'vehicle_tracking') +
        this.state.usageEvents
          .filter(e => e.processingStatus === 'completed_billable' && e.serviceCategory === 'vehicle_tracking')
          .reduce((s, e) => s + e.billableAmountMinor / 100, 0)
    );
    const infrastructureAndHostingRevenueNgn = sumLines((_, li) => li.lineCategory === 'infrastructure_hosting');
    const professionalServicesRevenueNgn = sumLines((_, li) => li.lineCategory === 'professional_service');
    const providerExpenditureActualNgn = roundNgn(
      this.state.usageEvents.reduce((s, e) => s + e.providerCostMinor / 100, 0)
    );
    const vatPayableNgn = roundNgn(this.state.invoices.reduce((s, i) => s + i.vatNgn, 0));
    const whtCreditsReceivableNgn = roundNgn(
      this.state.whtCredits
        .filter(w => w.reconciliationStatus !== 'verified_credit_note')
        .reduce((s, w) => s + w.whtCreditReceivableNgn, 0)
    );
    const whtCreditsVerifiedNgn = roundNgn(
      this.state.whtCredits
        .filter(w => w.reconciliationStatus === 'verified_credit_note')
        .reduce((s, w) => s + w.whtCreditReceivableNgn, 0)
    );
    const refundsAndCreditsNgn = roundNgn(
      this.state.invoices.filter(i => i.status === 'refunded').reduce((s, i) => s + i.grossTotalNgn, 0)
    );
    const outstandingReceivablesNgn = roundNgn(
      this.state.invoices
        .filter(i => i.status === 'issued' || i.status === 'partially_paid' || i.status === 'overdue')
        .reduce((s, i) => s + Math.max(0, i.grossTotalNgn - i.cashPaidNgn - i.whtDeductedNgn), 0) +
        leaseToOwnReceivablesNgn
    );

    const totalInvoicedExVat = roundNgn(this.state.invoices.reduce((s, i) => s + i.subtotalNgn, 0));
    const grossMarginActualNgn = roundNgn(totalInvoicedExVat - providerExpenditureActualNgn);

    // Group by school
    const schoolMap = new Map<string, { schoolName: string; revenue: number; cost: number }>();
    for (const inv of this.state.invoices) {
      const cur = schoolMap.get(inv.tenantId) || { schoolName: inv.schoolName, revenue: 0, cost: 0 };
      cur.revenue += inv.subtotalNgn;
      schoolMap.set(inv.tenantId, cur);
    }
    for (const ev of this.state.usageEvents) {
      const cur = schoolMap.get(ev.tenantId) || { schoolName: ev.tenantId, revenue: 0, cost: 0 };
      cur.cost += ev.providerCostMinor / 100;
      schoolMap.set(ev.tenantId, cur);
    }

    const grossMarginBySchool = Array.from(schoolMap.entries()).map(([tenantId, d]) => {
      const margin = roundNgn(d.revenue - d.cost);
      return {
        tenantId,
        schoolName: d.schoolName,
        invoicedRevenueNgn: roundNgn(d.revenue),
        providerCostNgn: roundNgn(d.cost),
        costBasis: 'provider_actual' as const,
        grossMarginNgn: margin,
        grossMarginPercent: d.revenue > 0 ? roundNgn((margin / d.revenue) * 100) : 0
      };
    });

    // Group by service
    const serviceMap = new Map<string, { category: string; revenue: number; cost: number }>();
    for (const ev of this.state.usageEvents) {
      const cur = serviceMap.get(ev.serviceId) || { category: ev.serviceCategory, revenue: 0, cost: 0 };
      cur.revenue += ev.billableAmountMinor / 100;
      cur.cost += ev.providerCostMinor / 100;
      serviceMap.set(ev.serviceId, cur);
    }
    const grossMarginByService = Array.from(serviceMap.entries()).map(([serviceId, d]) => {
      const margin = roundNgn(d.revenue - d.cost);
      return {
        serviceId,
        serviceCategory: d.category,
        revenueNgn: roundNgn(d.revenue),
        providerCostNgn: roundNgn(d.cost),
        grossMarginNgn: margin,
        grossMarginPercent: d.revenue > 0 ? roundNgn((margin / d.revenue) * 100) : 0
      };
    });

    return {
      generatedAt: new Date().toISOString(),
      currency: book.currency,
      basisNotice:
        'Actual financial records are derived strictly from recorded invoices, verified acquisition/subscription payments, WHT credit records and usage ledger events. Draft price book figures are never mixed into actual revenue.',
      actuals: {
        oneTimeSoftwareSalesNgn,
        leaseToOwnReceivablesNgn,
        leaseToOwnCollectedNgn,
        subscriptionRevenueNgn,
        annualSubscriptionDiscountsNgn,
        threeTermCollectionsNgn,
        monthlyInstalmentCollectionsNgn,
        optionalFeatureSubscriptionsNgn,
        meteredConsumptionRevenueNgn,
        communicationRevenueNgn,
        domainRegistrationAndRenewalRevenueNgn,
        vehicleTrackingRevenueNgn,
        infrastructureAndHostingRevenueNgn,
        professionalServicesRevenueNgn,
        providerExpenditureActualNgn,
        providerExpenditureEstimatedNgn: 0,
        vatPayableNgn,
        whtCreditsReceivableNgn,
        whtCreditsVerifiedNgn,
        refundsAndCreditsNgn,
        outstandingReceivablesNgn,
        grossMarginActualNgn
      },
      grossMarginBySchool,
      grossMarginByService,
      draftPriceBookItemCount: book.items.filter(i => i.approvalStatus === DRAFT_PENDING_FINANCE_SIGN_OFF).length
    };
  }
}

let singletonEngine: CommercialPlatformEngine | null = null;
export function getCommercialPlatformEngine(): CommercialPlatformEngine {
  if (!singletonEngine) {
    singletonEngine = new CommercialPlatformEngine();
  }
  return singletonEngine;
}
