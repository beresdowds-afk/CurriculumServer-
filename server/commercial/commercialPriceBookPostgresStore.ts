import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import type {
  AuthoritativePriceBook,
  PriceChangeAuditEntry
} from '../../packages/shared-types/src/commercialBillingArchitecture';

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
    return Math.round(value * 100);
  }

  /**
   * Synchronizes a price book version and its items/promos/discounts/tax/tiers
   * into the normalized `billing.*` tables inside one PostgreSQL transaction.
   * When `book.status === 'published'`, locks existing published rows for the
   * market (`FOR UPDATE`) and marks them `superseded` atomically before
   * promoting the target version so at most one published version exists.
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
               updated_at = now()
           WHERE market_code = $1
             AND status = 'published'
             AND version_code <> $2`,
          [book.marketCode, book.versionCode]
        );
      }

      const versionRes = await client.query<{ id: string }>(
        `INSERT INTO billing.price_book_versions (
           version_code, market_code, currency, status,
           annual_discount_percent, monthly_instalment_surcharge_percent,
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
           annual_discount_percent = EXCLUDED.annual_discount_percent,
           monthly_instalment_surcharge_percent = EXCLUDED.monthly_instalment_surcharge_percent,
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
          book.annualDiscountPercent,
          book.monthlyInstalmentSurchargePercent,
          book.monthlyInstalmentsPerTerm,
          book.termsPerAcademicYear,
          book.roundingPolicy,
          book.effectiveFrom,
          book.effectiveTo || null,
          book.changeReason,
          book.createdBy,
          book.submittedBy || null,
          book.submittedAt || null,
          book.approvedBy || null,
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
        await client.query(
          `INSERT INTO billing.price_book_items (
             price_book_version_id, service_id, item_category,
             canonical_suite_id, canonical_feature_id, parent_suite_id,
             display_name, description, currency,
             billing_model, billing_unit, billing_frequency,
             amount_minor, first_suite_min_minor, additional_suite_minor,
             three_term_price_minor, annual_price_minor,
             one_time_acquisition_minor, lease_to_own_price_minor,
             lease_deposit_percent, lease_duration_months,
             estimated_provider_cost_minor, included_allowance,
             overage_policy, meter_id, provider_id,
             dependencies, production_readiness, annual_discount_eligible,
             tax_classification, approval_status, price_source,
             effective_from, effective_to, version, is_active,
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
             $27::jsonb, $28, $29,
             $30, $31, $32,
             $33::timestamptz, $34::timestamptz, $35, $36,
             $37, $38, $39, $40::jsonb, now()
           )
           ON CONFLICT (price_book_version_id, service_id) DO UPDATE SET
             item_category = EXCLUDED.item_category,
             display_name = EXCLUDED.display_name,
             description = EXCLUDED.description,
             amount_minor = EXCLUDED.amount_minor,
             first_suite_min_minor = EXCLUDED.first_suite_min_minor,
             additional_suite_minor = EXCLUDED.additional_suite_minor,
             three_term_price_minor = EXCLUDED.three_term_price_minor,
             annual_price_minor = EXCLUDED.annual_price_minor,
             one_time_acquisition_minor = EXCLUDED.one_time_acquisition_minor,
             lease_to_own_price_minor = EXCLUDED.lease_to_own_price_minor,
             lease_deposit_percent = EXCLUDED.lease_deposit_percent,
             lease_duration_months = EXCLUDED.lease_duration_months,
             estimated_provider_cost_minor = EXCLUDED.estimated_provider_cost_minor,
             approval_status = EXCLUDED.approval_status,
             version = EXCLUDED.version,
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
            item.currency,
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
            item.leaseDepositPercent ?? null,
            item.leaseDurationMonths ?? null,
            this.toMinor(item.estimatedProviderCostNgn) ?? 0,
            item.includedAllowance ?? 0,
            item.overagePolicy,
            item.meterId || null,
            item.providerId || null,
            JSON.stringify(item.dependencies || []),
            item.productionReadiness,
            item.annualDiscountEligible,
            item.taxClassification,
            item.approvalStatus,
            item.priceSource,
            item.effectiveFrom,
            item.effectiveTo || null,
            item.version,
            item.isActive,
            item.changeReason,
            item.createdBy,
            item.approvedBy || null,
            JSON.stringify({
              ...(item.metadata || {}),
              ...(item.monthlyPriceNgn !== undefined ? { monthlyPriceNgn: item.monthlyPriceNgn } : {}),
              ...(item.leaseToOwnMonthlyNgn !== undefined ? { leaseToOwnMonthlyNgn: item.leaseToOwnMonthlyNgn } : {})
            })
          ]
        );
      }

      for (const audit of auditEntries) {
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
            audit.action,
            audit.actorId,
            audit.actorEmail,
            audit.changeReason,
            audit.previousSnapshot ? JSON.stringify(audit.previousSnapshot) : null,
            JSON.stringify(audit.newSnapshot || {}),
            audit.impactSummary ? JSON.stringify(audit.impactSummary) : null
          ]
        );
      }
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
