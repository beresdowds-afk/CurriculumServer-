import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import type {
  AuthoritativePriceBook,
  CanonicalSuiteId,
  PriceApprovalStatus,
  PriceBookItem,
  PriceBookItemCategory,
  PriceBookVersionStatus,
  PriceChangeAuditEntry
} from '../../packages/shared-types/src/commercialBillingArchitecture';
import {
  createInitialNigeriaDraftPriceBook,
  DRAFT_PENDING_FINANCE_SIGN_OFF
} from './defaultDraftPriceBook';

const ALLOWED_DB_ITEM_APPROVAL_STATUSES = new Set([
  'DRAFT — PENDING FINANCE SIGN-OFF',
  'APPROVED',
  'PUBLISHED',
  'ARCHIVED'
]);

const VALID_PRICE_APPROVAL_STATUSES: ReadonlySet<PriceApprovalStatus> = new Set<PriceApprovalStatus>([
  'DRAFT — PENDING FINANCE SIGN-OFF',
  'PENDING APPROVAL',
  'APPROVED',
  'PUBLISHED',
  'REJECTED',
  'SUPERSEDED',
  'ARCHIVED'
]);

function toPriceApprovalStatus(raw: unknown): PriceApprovalStatus {
  if (typeof raw === 'string' && VALID_PRICE_APPROVAL_STATUSES.has(raw as PriceApprovalStatus)) {
    return raw as PriceApprovalStatus;
  }
  return DRAFT_PENDING_FINANCE_SIGN_OFF;
}

const ALLOWED_DB_AUDIT_ACTIONS = new Set([
  'price_created',
  'price_updated',
  'price_archived',
  'version_created',
  'approval_submitted',
  'version_approved',
  'version_rejected',
  'version_published',
  'version_superseded',
  'tax_rule_updated',
  'tax_rule_approved',
  'discount_updated',
  'promo_deleted',
  'calendar_updated',
  'overage_policy_updated'
]);

interface DbPriceBookVersionRow {
  id: string;
  version_code: string;
  market_code: string;
  currency: string;
  status: PriceBookVersionStatus;
  annual_discount_bps: number | string;
  monthly_instalment_surcharge_bps: number | string;
  monthly_instalments_per_term: number | string;
  terms_per_academic_year: number | string;
  rounding_policy: AuthoritativePriceBook['roundingPolicy'];
  effective_from: string | Date;
  effective_to: string | Date | null;
  change_reason: string;
  created_by: string;
  submitted_by: string | null;
  submitted_at: string | Date | null;
  approved_by: string | null;
  approved_at: string | Date | null;
  rejected_by: string | null;
  rejected_at: string | Date | null;
  rejection_reason: string | null;
  published_by: string | null;
  published_at: string | Date | null;
  superseded_at: string | Date | null;
}

interface DbPriceBookItemRow {
  id: string;
  price_book_version_id: string;
  service_id: string;
  item_category: PriceBookItemCategory;
  canonical_suite_id: CanonicalSuiteId | null;
  canonical_feature_id: string | null;
  parent_suite_id: CanonicalSuiteId | null;
  display_name: string;
  description: string;
  currency: string;
  billing_model: PriceBookItem['billingModel'];
  billing_unit: string;
  billing_frequency: PriceBookItem['billingFrequency'];
  amount_minor: number | string;
  first_suite_min_minor: number | string | null;
  additional_suite_minor: number | string | null;
  three_term_price_minor: number | string | null;
  annual_price_minor: number | string | null;
  one_time_acquisition_minor: number | string | null;
  lease_to_own_price_minor: number | string | null;
  lease_deposit_bps: number | string | null;
  lease_duration_months: number | string | null;
  estimated_provider_cost_minor: number | string;
  included_allowance: number | string;
  overage_policy: PriceBookItem['overagePolicy'];
  meter_id: string | null;
  provider_id: string | null;
  dependencies: string[] | null;
  production_readiness: PriceBookItem['productionReadiness'];
  annual_discount_eligible: boolean;
  tax_classification: PriceBookItem['taxClassification'];
  approval_status: string;
  price_source: PriceBookItem['priceSource'];
  effective_from: string | Date;
  effective_to: string | Date | null;
  version_number: number | string;
  is_active: boolean;
  change_reason: string;
  created_by: string;
  approved_by: string | null;
  metadata: Record<string, unknown> | string | null;
}

interface DbPriceChangeAuditRow {
  id: string;
  price_book_version_id: string | null;
  target_category: string;
  target_id: string;
  target_name: string;
  action: PriceChangeAuditEntry['action'];
  actor_id: string;
  actor_email: string;
  change_reason: string;
  previous_snapshot: Record<string, unknown> | string | null;
  new_snapshot: Record<string, unknown> | string;
  impact_summary: Record<string, unknown> | string | null;
  created_at: string | Date;
}

function toIso(value: string | Date | null | undefined): string | undefined {
  if (!value) return undefined;
  return value instanceof Date ? value.toISOString() : String(value);
}

function parseJsonObject(raw: Record<string, unknown> | string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return raw;
}

function normalizeDbItemApprovalStatus(raw: string | undefined): string {
  const value = (raw || '').trim();
  if (ALLOWED_DB_ITEM_APPROVAL_STATUSES.has(value)) return value;
  if (value === 'SUPERSEDED') return 'ARCHIVED';
  return DRAFT_PENDING_FINANCE_SIGN_OFF;
}

function clampBps(percent: number | undefined, maxBps: number): number | null {
  if (percent === undefined || percent === null || !Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(maxBps, Math.round(percent * 100)));
}

/**
 * Relational PostgreSQL persistence helper for normalized billing.price_book_*
 * tables (Migrations 069 & 084).
 *
 * All SQL statements are strictly parameterized and run inside a single
 * ACID transaction so version publication, supersession, item synchronization,
 * and immutable audit logging succeed or roll back atomically.
 */
export class CommercialPriceBookPostgresStore {
  constructor(private readonly pool: DatabasePool) {}

  private toMinor(value?: number): number | null {
    if (value === undefined || value === null || !Number.isFinite(value)) return null;
    return Math.max(0, Math.round(value * 100));
  }

  private fromMinor(value?: number | string | null): number | undefined {
    if (value === undefined || value === null) return undefined;
    const n = Number(value);
    if (!Number.isFinite(n)) return undefined;
    return Math.round(n) / 100;
  }

  /**
   * Synchronizes a price book version and its items + audit entries into the
   * normalized `billing.price_book_versions`, `billing.price_book_items`, and
   * `billing.price_change_audit_logs` tables inside one PostgreSQL transaction.
   *
   * Column names strictly match Migrations 069 & 084:
   *  - `annual_discount_bps`, `monthly_instalment_surcharge_bps`
   *  - `lease_deposit_bps`, `dependencies` (`text[]`), `version_number`
   *
   * When `book.status === 'published'`, marks any prior published version for
   * the same market as `superseded` atomically before promoting the target
   * version so `ux_billing_price_book_single_published_per_market` is upheld.
   */
  public async syncPriceBookVersionAtomic(
    book: AuthoritativePriceBook,
    auditEntries: PriceChangeAuditEntry[] = []
  ): Promise<void> {
    await inTransaction(this.pool, async (client: DatabaseClient) => {
      await applyControlPlaneContextIfConfigured(client, `commercial-price-book:${book.versionCode}`);

      if (book.status === 'published') {
        await client.query(
          `UPDATE billing.price_book_versions
           SET status = 'superseded',
               superseded_at = COALESCE(superseded_at, now()),
               effective_to = COALESCE(effective_to, now()),
               updated_at = now()
           WHERE market_code = $1
             AND status = 'published'
             AND version_code <> $2`,
          [book.marketCode, book.versionCode]
        );

        // If this published version was promoted from a `<versionCode>-DRAFT` row,
        // rename the draft row in place so its UUID, items, and audit trail stay unified.
        if (!book.versionCode.endsWith('-DRAFT')) {
          await client.query(
            `UPDATE billing.price_book_versions
             SET version_code = $2,
                 updated_at = now()
             WHERE market_code = $1
               AND version_code = $3
               AND NOT EXISTS (
                 SELECT 1 FROM billing.price_book_versions WHERE version_code = $2
               )`,
            [book.marketCode, book.versionCode, `${book.versionCode}-DRAFT`]
          );
        }
      }

      const annualDiscountBps = clampBps(book.annualDiscountPercent, 5000) ?? 1000;
      const monthlySurchargeBps = clampBps(book.monthlyInstalmentSurchargePercent, 3000) ?? 500;
      const effectiveTo =
        book.effectiveTo && book.effectiveTo > book.effectiveFrom ? book.effectiveTo : null;
      const safeApprovedBy =
        book.approvedBy && book.approvedBy.trim().toLowerCase() !== book.createdBy.trim().toLowerCase()
          ? book.approvedBy
          : null;

      const versionRes = await client.query<{ id: string }>(
        `INSERT INTO billing.price_book_versions (
           version_code, market_code, currency, status,
           annual_discount_bps, monthly_instalment_surcharge_bps,
           monthly_instalments_per_term, terms_per_academic_year, rounding_policy,
           effective_from, effective_to, change_reason,
           created_by, submitted_by, submitted_at,
           approved_by, approved_at, rejected_by, rejected_at, rejection_reason,
           published_by, published_at, superseded_at, updated_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6,
           $7, $8, $9,
           $10::timestamptz, $11::timestamptz, $12,
           $13, $14, $15::timestamptz,
           $16, $17::timestamptz, $18, $19::timestamptz, $20,
           $21, $22::timestamptz, $23::timestamptz, now()
         )
         ON CONFLICT (version_code) DO UPDATE SET
           status = EXCLUDED.status,
           annual_discount_bps = EXCLUDED.annual_discount_bps,
           monthly_instalment_surcharge_bps = EXCLUDED.monthly_instalment_surcharge_bps,
           monthly_instalments_per_term = EXCLUDED.monthly_instalments_per_term,
           terms_per_academic_year = EXCLUDED.terms_per_academic_year,
           rounding_policy = EXCLUDED.rounding_policy,
           effective_from = EXCLUDED.effective_from,
           effective_to = EXCLUDED.effective_to,
           change_reason = EXCLUDED.change_reason,
           submitted_by = EXCLUDED.submitted_by,
           submitted_at = EXCLUDED.submitted_at,
           approved_by = EXCLUDED.approved_by,
           approved_at = EXCLUDED.approved_at,
           rejected_by = EXCLUDED.rejected_by,
           rejected_at = EXCLUDED.rejected_at,
           rejection_reason = EXCLUDED.rejection_reason,
           published_by = EXCLUDED.published_by,
           published_at = EXCLUDED.published_at,
           superseded_at = EXCLUDED.superseded_at,
           updated_at = now()
         RETURNING id`,
        [
          book.versionCode,
          book.marketCode,
          book.currency,
          book.status,
          annualDiscountBps,
          monthlySurchargeBps,
          Math.max(1, Math.min(6, Math.round(book.monthlyInstalmentsPerTerm || 4))),
          Math.max(1, Math.min(4, Math.round(book.termsPerAcademicYear || 3))),
          book.roundingPolicy || 'final_instalment_adjustment',
          book.effectiveFrom,
          effectiveTo,
          book.changeReason || 'Authoritative commercial price book update',
          book.createdBy || 'system',
          book.submittedBy || null,
          book.submittedAt || null,
          safeApprovedBy,
          book.approvedAt || null,
          book.rejectedBy || null,
          book.rejectedAt || null,
          book.rejectionReason || null,
          book.publishedBy || null,
          book.publishedAt || null,
          book.supersededAt || null
        ]
      );

      const dbVersionId = versionRes.rows[0]?.id;
      if (!dbVersionId) {
        throw new Error(`Failed to upsert billing.price_book_versions row for ${book.versionCode}`);
      }

      for (const item of book.items) {
        const dbApprovalStatus = normalizeDbItemApprovalStatus(item.approvalStatus);
        const leaseDepositBps = clampBps(item.leaseDepositPercent, 5000);
        const leaseDurationMonths =
          typeof item.leaseDurationMonths === 'number' && Number.isFinite(item.leaseDurationMonths)
            ? Math.max(6, Math.min(60, Math.round(item.leaseDurationMonths)))
            : null;
        const itemMetadata: Record<string, unknown> = {
          ...(item.metadata || {}),
          ...(item.monthlyPriceNgn !== undefined ? { monthlyPriceNgn: item.monthlyPriceNgn } : {}),
          ...(item.leaseToOwnMonthlyNgn !== undefined ? { leaseToOwnMonthlyNgn: item.leaseToOwnMonthlyNgn } : {}),
          ...(item.approvalStatus !== dbApprovalStatus ? { detailedApprovalStatus: item.approvalStatus } : {})
        };

        await client.query(
          `INSERT INTO billing.price_book_items (
             price_book_version_id, service_id, item_category,
             canonical_suite_id, canonical_feature_id, parent_suite_id,
             display_name, description, currency,
             billing_model, billing_unit, billing_frequency,
             amount_minor, first_suite_min_minor, additional_suite_minor,
             three_term_price_minor, annual_price_minor,
             one_time_acquisition_minor, lease_to_own_price_minor,
             lease_deposit_bps, lease_duration_months,
             estimated_provider_cost_minor, included_allowance,
             overage_policy, meter_id, provider_id,
             dependencies, production_readiness, annual_discount_eligible,
             tax_classification, approval_status, price_source,
             effective_from, effective_to, version_number, is_active,
             change_reason, created_by, approved_by, metadata, updated_at
           ) VALUES (
             $1, $2, $3,
             $4, $5, $6,
             $7, $8, $9,
             $10, $11, $12,
             $13, $14, $15,
             $16, $17,
             $18, $19,
             $20, $21,
             $22, $23,
             $24, $25, $26,
             $27::text[], $28, $29,
             $30, $31, $32,
             $33::timestamptz, $34::timestamptz, $35, $36,
             $37, $38, $39, $40::jsonb, now()
           )
           ON CONFLICT (price_book_version_id, service_id) DO UPDATE SET
             item_category = EXCLUDED.item_category,
             canonical_suite_id = EXCLUDED.canonical_suite_id,
             canonical_feature_id = EXCLUDED.canonical_feature_id,
             parent_suite_id = EXCLUDED.parent_suite_id,
             display_name = EXCLUDED.display_name,
             description = EXCLUDED.description,
             billing_model = EXCLUDED.billing_model,
             billing_unit = EXCLUDED.billing_unit,
             billing_frequency = EXCLUDED.billing_frequency,
             amount_minor = EXCLUDED.amount_minor,
             first_suite_min_minor = EXCLUDED.first_suite_min_minor,
             additional_suite_minor = EXCLUDED.additional_suite_minor,
             three_term_price_minor = EXCLUDED.three_term_price_minor,
             annual_price_minor = EXCLUDED.annual_price_minor,
             one_time_acquisition_minor = EXCLUDED.one_time_acquisition_minor,
             lease_to_own_price_minor = EXCLUDED.lease_to_own_price_minor,
             lease_deposit_bps = EXCLUDED.lease_deposit_bps,
             lease_duration_months = EXCLUDED.lease_duration_months,
             estimated_provider_cost_minor = EXCLUDED.estimated_provider_cost_minor,
             included_allowance = EXCLUDED.included_allowance,
             overage_policy = EXCLUDED.overage_policy,
             dependencies = EXCLUDED.dependencies,
             production_readiness = EXCLUDED.production_readiness,
             annual_discount_eligible = EXCLUDED.annual_discount_eligible,
             tax_classification = EXCLUDED.tax_classification,
             approval_status = EXCLUDED.approval_status,
             version_number = EXCLUDED.version_number,
             is_active = EXCLUDED.is_active,
             change_reason = EXCLUDED.change_reason,
             approved_by = EXCLUDED.approved_by,
             metadata = EXCLUDED.metadata,
             updated_at = now()`,
          [
            dbVersionId,
            item.serviceId,
            item.itemCategory,
            item.canonicalSuiteId || null,
            item.canonicalFeatureId || null,
            item.parentSuiteId || null,
            item.displayName,
            item.description,
            item.currency || 'NGN',
            item.billingModel,
            item.billingUnit,
            item.billingFrequency,
            this.toMinor(item.amountNgn) ?? 0,
            this.toMinor(item.firstSuiteMinNgn),
            this.toMinor(item.additionalSuiteNgn),
            this.toMinor(item.threeTermPriceNgn),
            this.toMinor(item.annualPriceNgn),
            this.toMinor(item.oneTimeAcquisitionNgn),
            this.toMinor(item.leaseToOwnPriceNgn),
            leaseDepositBps,
            leaseDurationMonths,
            this.toMinor(item.estimatedProviderCostNgn) ?? 0,
            Math.max(0, Math.round(item.includedAllowance ?? 0)),
            item.overagePolicy,
            item.meterId || null,
            item.providerId || null,
            Array.isArray(item.dependencies) ? item.dependencies.map(String) : [],
            item.productionReadiness,
            Boolean(item.annualDiscountEligible),
            item.taxClassification,
            dbApprovalStatus,
            item.priceSource,
            item.effectiveFrom,
            item.effectiveTo || null,
            Math.max(1, Math.round(item.version || 1)),
            Boolean(item.isActive),
            item.changeReason || 'Authoritative catalogue item update',
            item.createdBy || 'system',
            item.approvedBy || null,
            JSON.stringify(itemMetadata)
          ]
        );
      }

      for (const audit of auditEntries) {
        const action = ALLOWED_DB_AUDIT_ACTIONS.has(audit.action) ? audit.action : 'price_updated';
        await client.query(
          `INSERT INTO billing.price_change_audit_logs (
             price_book_version_id, target_category, target_id, target_name,
             action, actor_id, actor_email, change_reason,
             previous_snapshot, new_snapshot, impact_summary
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb)`,
          [
            dbVersionId,
            audit.targetCategory,
            audit.targetId,
            audit.targetName,
            action,
            audit.actorId,
            audit.actorEmail,
            audit.changeReason,
            audit.previousSnapshot ? JSON.stringify(audit.previousSnapshot) : null,
            JSON.stringify(audit.newSnapshot || {}),
            JSON.stringify(audit.impactSummary || {})
          ]
        );
      }
    });
  }

  /**
   * Loads authoritative price book versions, their items, and recent audit logs
   * directly from the normalized `billing.price_book_*` PostgreSQL tables.
   * Used as a durable hydration fallback when `control_plane.durable_engine_states`
   * has not yet been seeded or after a direct relational migration/restore.
   */
  public async loadAuthoritativePriceBooks(): Promise<{
    priceBooks: AuthoritativePriceBook[];
    auditLogs: PriceChangeAuditEntry[];
  }> {
    return inTransaction(this.pool, async (client: DatabaseClient) => {
      await applyControlPlaneContextIfConfigured(client, 'commercial-price-book:hydrate');

      const versionsRes = await client.query<DbPriceBookVersionRow>(
        `SELECT id, version_code, market_code, currency, status,
                annual_discount_bps, monthly_instalment_surcharge_bps,
                monthly_instalments_per_term, terms_per_academic_year, rounding_policy,
                effective_from, effective_to, change_reason,
                created_by, submitted_by, submitted_at,
                approved_by, approved_at, rejected_by, rejected_at, rejection_reason,
                published_by, published_at, superseded_at
         FROM billing.price_book_versions
         ORDER BY created_at ASC`
      );

      if (!versionsRes.rows || versionsRes.rows.length === 0) {
        return { priceBooks: [], auditLogs: [] };
      }

      const itemsRes = await client.query<DbPriceBookItemRow>(
        `SELECT id, price_book_version_id, service_id, item_category,
                canonical_suite_id, canonical_feature_id, parent_suite_id,
                display_name, description, currency,
                billing_model, billing_unit, billing_frequency,
                amount_minor, first_suite_min_minor, additional_suite_minor,
                three_term_price_minor, annual_price_minor,
                one_time_acquisition_minor, lease_to_own_price_minor,
                lease_deposit_bps, lease_duration_months,
                estimated_provider_cost_minor, included_allowance,
                overage_policy, meter_id, provider_id,
                dependencies, production_readiness, annual_discount_eligible,
                tax_classification, approval_status, price_source,
                effective_from, effective_to, version_number, is_active,
                change_reason, created_by, approved_by, metadata
         FROM billing.price_book_items
         ORDER BY created_at ASC`
      );

      const auditsRes = await client.query<DbPriceChangeAuditRow>(
        `SELECT id, price_book_version_id, target_category, target_id, target_name,
                action, actor_id, actor_email, change_reason,
                previous_snapshot, new_snapshot, impact_summary, created_at
         FROM billing.price_change_audit_logs
         ORDER BY created_at DESC
         LIMIT 250`
      );

      const itemsByVersion = new Map<string, PriceBookItem[]>();
      for (const row of itemsRes.rows || []) {
        const meta = parseJsonObject(row.metadata);
        const monthlyPriceNgn =
          typeof meta.monthlyPriceNgn === 'number' ? meta.monthlyPriceNgn : undefined;
        const leaseToOwnMonthlyNgn =
          typeof meta.leaseToOwnMonthlyNgn === 'number' ? meta.leaseToOwnMonthlyNgn : undefined;
        const detailedApprovalStatus: PriceApprovalStatus = toPriceApprovalStatus(
          typeof meta.detailedApprovalStatus === 'string' && meta.detailedApprovalStatus
            ? meta.detailedApprovalStatus
            : row.approval_status
        );

        const mappedItem: PriceBookItem = {
          id: row.id,
          serviceId: row.service_id,
          itemCategory: row.item_category,
          canonicalSuiteId: row.canonical_suite_id || undefined,
          canonicalFeatureId: row.canonical_feature_id || undefined,
          parentSuiteId: row.parent_suite_id || undefined,
          displayName: row.display_name,
          description: row.description,
          currency: row.currency || 'NGN',
          billingModel: row.billing_model,
          billingUnit: row.billing_unit,
          billingFrequency: row.billing_frequency,
          amountNgn: this.fromMinor(row.amount_minor) ?? 0,
          monthlyPriceNgn,
          firstSuiteMinNgn: this.fromMinor(row.first_suite_min_minor),
          additionalSuiteNgn: this.fromMinor(row.additional_suite_minor),
          threeTermPriceNgn: this.fromMinor(row.three_term_price_minor),
          annualPriceNgn: this.fromMinor(row.annual_price_minor),
          oneTimeAcquisitionNgn: this.fromMinor(row.one_time_acquisition_minor),
          leaseToOwnPriceNgn: this.fromMinor(row.lease_to_own_price_minor),
          leaseToOwnMonthlyNgn,
          leaseDepositPercent:
            row.lease_deposit_bps !== null && row.lease_deposit_bps !== undefined
              ? Number(row.lease_deposit_bps) / 100
              : undefined,
          leaseDurationMonths:
            row.lease_duration_months !== null && row.lease_duration_months !== undefined
              ? Number(row.lease_duration_months)
              : undefined,
          estimatedProviderCostNgn: this.fromMinor(row.estimated_provider_cost_minor) ?? 0,
          includedAllowance: Number(row.included_allowance || 0),
          overagePolicy: row.overage_policy,
          meterId: row.meter_id || undefined,
          providerId: row.provider_id || undefined,
          dependencies: Array.isArray(row.dependencies) ? row.dependencies.map(String) : [],
          productionReadiness: row.production_readiness,
          annualDiscountEligible: Boolean(row.annual_discount_eligible),
          taxClassification: row.tax_classification,
          approvalStatus: detailedApprovalStatus,
          priceSource: row.price_source,
          effectiveFrom: toIso(row.effective_from) || new Date().toISOString(),
          effectiveTo: toIso(row.effective_to),
          version: Number(row.version_number || 1),
          isActive: Boolean(row.is_active),
          changeReason: row.change_reason,
          createdBy: row.created_by,
          approvedBy: row.approved_by || undefined,
          metadata: meta
        };
        const existing = itemsByVersion.get(row.price_book_version_id) || [];
        existing.push(mappedItem);
        itemsByVersion.set(row.price_book_version_id, existing);
      }

      const defaults = createInitialNigeriaDraftPriceBook();
      const priceBooks: AuthoritativePriceBook[] = versionsRes.rows.map(v => ({
        id: v.id,
        versionCode: v.version_code,
        marketCode: v.market_code || 'NG',
        currency: v.currency || 'NGN',
        status: v.status,
        annualDiscountPercent: Number(v.annual_discount_bps || 0) / 100,
        monthlyInstalmentSurchargePercent: Number(v.monthly_instalment_surcharge_bps || 0) / 100,
        monthlyInstalmentsPerTerm: Number(v.monthly_instalments_per_term || 4),
        termsPerAcademicYear: Number(v.terms_per_academic_year || 3),
        roundingPolicy: v.rounding_policy || 'final_instalment_adjustment',
        effectiveFrom: toIso(v.effective_from) || new Date().toISOString(),
        effectiveTo: toIso(v.effective_to),
        changeReason: v.change_reason,
        createdBy: v.created_by,
        submittedBy: v.submitted_by || undefined,
        submittedAt: toIso(v.submitted_at),
        approvedBy: v.approved_by || undefined,
        approvedAt: toIso(v.approved_at),
        rejectedBy: v.rejected_by || undefined,
        rejectedAt: toIso(v.rejected_at),
        rejectionReason: v.rejection_reason || undefined,
        publishedBy: v.published_by || undefined,
        publishedAt: toIso(v.published_at),
        supersededAt: toIso(v.superseded_at),
        items: itemsByVersion.get(v.id) || [],
        multiSuiteDiscounts: defaults.multiSuiteDiscounts,
        promoOffers: defaults.promoOffers,
        academicCalendar: defaults.academicCalendar,
        taxRules: defaults.taxRules,
        studentCapacityTiers: defaults.studentCapacityTiers,
        studentOveragePolicy: defaults.studentOveragePolicy
      }));

      const auditLogs: PriceChangeAuditEntry[] = (auditsRes.rows || []).map(a => ({
        id: a.id,
        priceBookVersionId: a.price_book_version_id || '',
        targetCategory: a.target_category,
        targetId: a.target_id,
        targetName: a.target_name,
        action: a.action,
        actorId: a.actor_id,
        actorEmail: a.actor_email,
        changeReason: a.change_reason,
        previousSnapshot: a.previous_snapshot ? parseJsonObject(a.previous_snapshot) : undefined,
        newSnapshot: parseJsonObject(a.new_snapshot),
        impactSummary: a.impact_summary ? parseJsonObject(a.impact_summary) : undefined,
        createdAt: toIso(a.created_at) || new Date().toISOString()
      }));

      return { priceBooks, auditLogs };
    });
  }
}

export async function syncPriceBookVersionAtomic(
  pool: DatabasePool,
  book: AuthoritativePriceBook,
  auditEntries: PriceChangeAuditEntry[] = []
): Promise<void> {
  const store = new CommercialPriceBookPostgresStore(pool);
  return store.syncPriceBookVersionAtomic(book, auditEntries);
}
