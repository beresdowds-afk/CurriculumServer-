import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';

export const CANONICAL_SCHOOL_FINANCE_FEATURE_ID = 'school_finance' as const;
export const CANONICAL_SCHOOL_FINANCE_FEATURE_CODE = 'F11' as const;
export const CANONICAL_SCHOOL_FINANCE_TEMPLATE_ID = 'school-finance-v1' as const;
export const CANONICAL_SCHOOL_FINANCE_TEMPLATE_VERSION = '2.1.0' as const;

/** @deprecated Backward-compatible export aliases preserved for existing callers; School Finance is canonical F11. */
export const CANONICAL_F20_FEATURE_ID = CANONICAL_SCHOOL_FINANCE_FEATURE_ID;
export const CANONICAL_F20_FEATURE_CODE = CANONICAL_SCHOOL_FINANCE_FEATURE_CODE;
export const CANONICAL_F20_TEMPLATE_ID = CANONICAL_SCHOOL_FINANCE_TEMPLATE_ID;
export const CANONICAL_F20_TEMPLATE_VERSION = CANONICAL_SCHOOL_FINANCE_TEMPLATE_VERSION;

export const RETIRED_LEGACY_F11_IDENTIFIERS = [
  'F20_FINANCE_LEGACY',
  'feat_bursary_billing',
  'bursary_psp_multi_split',
  'bursary_finance',
  'tpl_school_finance',
  'school-finance'
] as const;

export type RetiredLegacyF11Identifier = (typeof RETIRED_LEGACY_F11_IDENTIFIERS)[number];

export interface PreservationCountFailureDetail {
  readonly category: string;
  readonly table: string;
  readonly error: string;
}

export class LegacyF11MigrationError extends Error {
  constructor(
    public readonly code:
      | 'RETIRED_FEATURE_ACTIVATION_PROHIBITED'
      | 'VALIDATION_ERROR'
      | 'TENANT_BOUNDARY_VIOLATION'
      | 'MIGRATION_CONFLICT'
      | 'PRESERVATION_VERIFICATION_FAILED',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: {
      readonly failedCategories?: readonly PreservationCountFailureDetail[];
    }
  ) {
    super(message);
    this.name = 'LegacyF11MigrationError';
  }
}

export interface LegacyF11MigrationResult {
  tenantId: string;
  applicationInstanceId: string;
  migrated: boolean;
  alreadyCanonical: boolean;
  migratedFromLegacyIds: string[];
  canonicalFeatureId: typeof CANONICAL_F20_FEATURE_ID;
  canonicalFeatureCode: typeof CANONICAL_F20_FEATURE_CODE;
  canonicalTemplateId: typeof CANONICAL_F20_TEMPLATE_ID;
  canonicalTemplateVersion: typeof CANONICAL_F20_TEMPLATE_VERSION;
  preservedBursaryMultiSplitCapability: boolean;
  preservedPaymentRuntimeBindings: number;
  preservedFeePolicyCount: number;
  preservedInvoiceCount: number;
  preservedSubledgerJournalCount: number;
  preservedGeneralLedgerJournalCount: number;
  idempotentReplaySafe: true;
}

export function isRetiredLegacyF11Identifier(identifier: string): boolean {
  return (RETIRED_LEGACY_F11_IDENTIFIERS as readonly string[]).includes(identifier);
}

/**
 * Hard guard rejecting any attempt to independently activate, select, or reactivate
 * retired legacy F11 identifiers outside explicit historical migration workflows.
 */
export function assertLegacyF11NotIndependentlyActivated(featureId: string): void {
  const normalized = (featureId || '').trim();
  if (isRetiredLegacyF11Identifier(normalized)) {
    throw new LegacyF11MigrationError(
      'RETIRED_FEATURE_ACTIVATION_PROHIBITED',
      `Legacy School Finance alias '${normalized}' is formally retired and cannot be independently activated or provisioned. Use canonical F11 ('${CANONICAL_SCHOOL_FINANCE_FEATURE_ID}', template '${CANONICAL_SCHOOL_FINANCE_TEMPLATE_ID}@${CANONICAL_SCHOOL_FINANCE_TEMPLATE_VERSION}') instead.`,
      400
    );
  }
}

/**
 * Pure deterministic normalization helper for legacy school installation feature lists
 * and configuration records. Consolidates any legacy F11 / feat_bursary_billing /
 * bursary_psp_multi_split entries into a single canonical F20 (`school_finance`) entry
 * while preserving optional multi-split capability flags and preventing duplicates.
 */
export function normalizeLegacySchoolFinanceFeatureList(inputFeatures: readonly string[]): {
  canonicalFeatures: string[];
  migratedLegacyIds: string[];
  enableBursaryMultiSplitCapability: boolean;
} {
  const migratedLegacyIds: string[] = [];
  let hasSchoolFinance = false;
  let enableBursaryMultiSplitCapability = false;
  const output: string[] = [];

  for (const rawId of inputFeatures) {
    if (rawId === CANONICAL_F20_FEATURE_ID) {
      hasSchoolFinance = true;
      continue;
    }
    if (isRetiredLegacyF11Identifier(rawId)) {
      migratedLegacyIds.push(rawId);
      hasSchoolFinance = true;
      if (rawId === 'bursary_psp_multi_split') {
        enableBursaryMultiSplitCapability = true;
      }
      continue;
    }
    if (!output.includes(rawId)) {
      output.push(rawId);
    }
  }

  if (hasSchoolFinance && !output.includes(CANONICAL_F20_FEATURE_ID)) {
    output.push(CANONICAL_F20_FEATURE_ID);
  }

  return {
    canonicalFeatures: output,
    migratedLegacyIds: [...new Set(migratedLegacyIds)],
    enableBursaryMultiSplitCapability
  };
}

/**
 * Controlled, deterministic, idempotent migration service for existing school
 * installations carrying legacy F11 (`feat_bursary_billing` / `bursary_psp_multi_split`)
 * feature registrations in PostgreSQL.
 *
 * Guarantees:
 * - Preserves tenant ownership and school ownership boundaries
 * - Preserves payment provider runtime & SCME bindings
 * - Preserves all historical fee policies, invoices, receipts, subledger journals, and GL journals
 * - Prevents duplicate provisioning and blocks reactivation of retired F11
 * - Safe to run repeatedly (idempotent)
 */
export class LegacyF11ToF20MigrationService {
  constructor(private readonly pool: DatabasePool) {}

  async migrateSchoolInstanceToCanonicalF20(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId?: string;
    }
  ): Promise<LegacyF11MigrationResult> {
    if (!input.applicationInstanceId?.trim()) {
      throw new LegacyF11MigrationError('VALIDATION_ERROR', 'applicationInstanceId is required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async (client: DatabaseClient) => {
      // 1. Inspect existing feature registrations for this tenant + instance
      const existingRes = await client.query<{
        id: string;
        feature_id: string;
        state: string;
        config: Record<string, unknown> | null;
      }>(
        `SELECT id, feature_id, state, config
         FROM production.instance_feature_states
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND feature_id = ANY($3::text[])
         ORDER BY feature_id ASC`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          [CANONICAL_F20_FEATURE_ID, ...RETIRED_LEGACY_F11_IDENTIFIERS]
        ]
      );

      const canonicalRow = existingRes.rows.find(r => r.feature_id === CANONICAL_F20_FEATURE_ID);
      const allLegacyRows = existingRes.rows.filter(r => r.feature_id !== CANONICAL_F20_FEATURE_ID);
      const legacyRows = allLegacyRows.filter(r => r.state !== 'disabled');
      const migratedLegacyIds = legacyRows.map(r => r.feature_id);
      const preservedBursaryMultiSplitCapability =
        allLegacyRows.some(r => r.feature_id === 'bursary_psp_multi_split') ||
        Boolean((canonicalRow?.config as Record<string, unknown> | null)?.enableBursaryPspMultiSplit);

      const mergedConfig: Record<string, unknown> = {
        ...(legacyRows.reduce<Record<string, unknown>>(
          (acc, row) => ({ ...acc, ...(row.config || {}) }),
          {}
        )),
        ...(canonicalRow?.config || {}),
        canonicalFeatureCode: CANONICAL_F20_FEATURE_CODE,
        canonicalFeatureId: CANONICAL_F20_FEATURE_ID,
        templateId: CANONICAL_F20_TEMPLATE_ID,
        templateVersion: CANONICAL_F20_TEMPLATE_VERSION,
        enableBursaryPspMultiSplit: preservedBursaryMultiSplitCapability,
        migratedFromLegacyIds: [
          ...new Set([
            ...((canonicalRow?.config?.migratedFromLegacyIds as string[] | undefined) || []),
            ...migratedLegacyIds
          ])
        ]
      };

      const strongestState =
        canonicalRow?.state ||
        (legacyRows.some(r => r.state === 'operational')
          ? 'operational'
          : legacyRows.some(r => r.state === 'enabled')
            ? 'enabled'
            : legacyRows[0]?.state || 'configured');

      let migrated = false;

      if (legacyRows.length > 0) {
        // Upsert single canonical school_finance row
        await client.query(
          `INSERT INTO production.instance_feature_states (
             tenant_id, application_instance_id, feature_id, state, config, updated_by
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           ON CONFLICT (tenant_id, application_instance_id, feature_id)
           DO UPDATE SET
             config = EXCLUDED.config,
             state = CASE
               WHEN production.instance_feature_states.state IN ('operational', 'enabled')
                 THEN production.instance_feature_states.state
               ELSE EXCLUDED.state
             END,
             updated_at = now(),
             updated_by = EXCLUDED.updated_by`,
          [
            principal.tenantId,
            input.applicationInstanceId,
            CANONICAL_F20_FEATURE_ID,
            strongestState,
            JSON.stringify(mergedConfig),
            principal.userId || null
          ]
        );

        // Retire legacy rows into disabled/migrated state (preserving immutable audit history — never deleting records)
        for (const legacyRow of legacyRows) {
          await client.query(
            `UPDATE production.instance_feature_states
             SET state = 'disabled',
                 config = COALESCE(config, '{}'::jsonb) || jsonb_build_object(
                   'retiredIntoCanonicalFeature', $3::text,
                   'retiredAt', now(),
                   'independentReactivationProhibited', true
                 ),
                 updated_at = now(),
                 updated_by = $4
             WHERE tenant_id = $1 AND id = $2`,
            [principal.tenantId, legacyRow.id, CANONICAL_F20_FEATURE_ID, principal.userId || null]
          );
        }
        migrated = true;
      }

      // 2. Verify historical data preservation counts (strictly tenant-scoped, FAIL CLOSED on any SQL error)
      const schoolFilter = input.schoolId ? ' AND school_id = $2' : '';
      const filterParams = input.schoolId ? [principal.tenantId, input.schoolId] : [principal.tenantId];

      const preservationTargets: ReadonlyArray<{
        readonly category: string;
        readonly table: string;
        readonly sql: string;
      }> = [
        {
          category: 'payment_runtime_bindings',
          table: 'school_finance.payment_runtime_provisioning',
          sql: `SELECT COUNT(*)::text AS cnt FROM school_finance.payment_runtime_provisioning WHERE tenant_id = $1${schoolFilter}`
        },
        {
          category: 'fee_policies',
          table: 'school_finance.fee_policies',
          sql: `SELECT COUNT(*)::text AS cnt FROM school_finance.fee_policies WHERE tenant_id = $1${schoolFilter}`
        },
        {
          category: 'student_invoices',
          table: 'school_finance.student_invoices',
          sql: `SELECT COUNT(*)::text AS cnt FROM school_finance.student_invoices WHERE tenant_id = $1${schoolFilter}`
        },
        {
          category: 'subledger_journals',
          table: 'school_finance.ledger_journals',
          sql: `SELECT COUNT(*)::text AS cnt FROM school_finance.ledger_journals WHERE tenant_id = $1${schoolFilter}`
        },
        {
          category: 'general_ledger_journals',
          table: 'school_finance.journal_entries',
          sql: `SELECT COUNT(*)::text AS cnt FROM school_finance.journal_entries WHERE tenant_id = $1${schoolFilter}`
        }
      ];

      const countResults = await Promise.allSettled(
        preservationTargets.map(async target => {
          const r = await client.query<{ cnt: string }>(target.sql, filterParams);
          if (!r.rows || r.rows.length === 0 || r.rows[0]?.cnt === undefined || r.rows[0]?.cnt === null) {
            throw new Error(`Count query returned empty or missing cnt row for ${target.table}`);
          }
          const parsed = Number(r.rows[0].cnt);
          if (!Number.isInteger(parsed) || parsed < 0) {
            throw new Error(`Count query returned invalid non-integer count '${String(r.rows[0].cnt)}' for ${target.table}`);
          }
          return { category: target.category, count: parsed };
        })
      );

      const failedCategories: PreservationCountFailureDetail[] = [];
      const countsByCategory = new Map<string, number>();

      for (let i = 0; i < preservationTargets.length; i += 1) {
        const target = preservationTargets[i];
        const settled = countResults[i];
        if (settled.status === 'fulfilled') {
          countsByCategory.set(target.category, settled.value.count);
        } else {
          failedCategories.push({
            category: target.category,
            table: target.table,
            error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason)
          });
        }
      }

      if (failedCategories.length > 0) {
        const categoryList = failedCategories.map(f => `${f.category} (${f.table})`).join(', ');
        throw new LegacyF11MigrationError(
          'PRESERVATION_VERIFICATION_FAILED',
          `F20 historical data preservation verification failed closed for data categor(ies): ${categoryList}. Migration transaction rolled back.`,
          500,
          { failedCategories }
        );
      }

      const preservedPaymentRuntimeBindings = countsByCategory.get('payment_runtime_bindings') ?? 0;
      const preservedFeePolicyCount = countsByCategory.get('fee_policies') ?? 0;
      const preservedInvoiceCount = countsByCategory.get('student_invoices') ?? 0;
      const preservedSubledgerJournalCount = countsByCategory.get('subledger_journals') ?? 0;
      const preservedGeneralLedgerJournalCount = countsByCategory.get('general_ledger_journals') ?? 0;

      try {
        TamperEvidentAuditService.logPlatformAction({
          actor: principal.userId || 'system',
          actorRole: principal.role || 'tenant_admin',
          action: 'FEATURE_LEGACY_F11_MIGRATED_TO_F20' as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
          target: `instance:${input.applicationInstanceId}:school_finance`,
          tenantId: principal.tenantId,
          result: 'SUCCESS',
          outcome: 'SUCCESS',
          details: JSON.stringify({
            migrated,
            migratedLegacyIds,
            canonicalFeatureId: CANONICAL_F20_FEATURE_ID,
            canonicalTemplateVersion: CANONICAL_F20_TEMPLATE_VERSION,
            preservedPaymentRuntimeBindings,
            preservedFeePolicyCount,
            preservedInvoiceCount,
            preservedSubledgerJournalCount,
            preservedGeneralLedgerJournalCount
          })
        });
      } catch {
        // Non-blocking tamper-evident audit emission
      }

      return {
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        migrated,
        alreadyCanonical: Boolean(canonicalRow) && legacyRows.length === 0,
        migratedFromLegacyIds: migratedLegacyIds,
        canonicalFeatureId: CANONICAL_F20_FEATURE_ID,
        canonicalFeatureCode: CANONICAL_F20_FEATURE_CODE,
        canonicalTemplateId: CANONICAL_F20_TEMPLATE_ID,
        canonicalTemplateVersion: CANONICAL_F20_TEMPLATE_VERSION,
        preservedBursaryMultiSplitCapability,
        preservedPaymentRuntimeBindings,
        preservedFeePolicyCount,
        preservedInvoiceCount,
        preservedSubledgerJournalCount,
        preservedGeneralLedgerJournalCount,
        idempotentReplaySafe: true
      };
    });
  }
}
