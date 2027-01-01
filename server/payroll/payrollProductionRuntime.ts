/**
 * F21 Production Runtime Wiring
 *
 * Bridges StaffPayrollService cleanly to existing Curriculum Server infrastructure:
 *   1. PostgreSQL Migration 117 (`PostgresPayrollRepository`)
 *   2. Authoritative F3 HR staff directory (`production.staff`)
 *   3. Canonical F20 School Finance Accounting (`SchoolFinanceAccountingService`)
 *   4. Existing School PSP Infrastructure (`school_finance.payment_runtime_provisioning` + SCME)
 *   5. Platform Notification Service (`NotificationService`)
 *
 * Never creates a duplicate HR master, general ledger, or PSP credential registry.
 */

import type { Pool } from 'pg';
import type { PayrollPspProviderCode } from '../../packages/shared-types/src/staffPayroll';
import {
  createVerifiedTenantPrincipal,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type { F20AccountingPort, F20JournalPostRequest } from './payrollF20Bridge';
import {
  FailClosedSchoolPspDiscoveryPort,
  PayrollPspDisbursementService,
  type LeasedPspCredentials,
  type SchoolProvisionedPspSnapshot,
  type SchoolPspDiscoveryPort
} from './payrollPspDisbursementService';
import { PostgresPayrollRepository } from './payrollRepository';
import {
  StaffPayrollService,
  type HrEmployeeDirectoryPort,
  type HrEmployeeMasterSnapshot,
  type PayrollNotificationEvent,
  type PayrollNotificationPort
} from './payrollService';

export class PostgresHrEmployeeDirectoryPort implements HrEmployeeDirectoryPort {
  constructor(private readonly getPool: () => Pool | null) {}

  async isAvailableForSchool(tenantId: string, schoolId: string): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try {
      const res = await pool.query<{ exists: boolean }>(
        `SELECT EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_schema = 'production' AND table_name = 'staff'
        ) AS exists`
      );
      return Boolean(res.rows[0]?.exists && tenantId && schoolId);
    } catch {
      return false;
    }
  }

  async listAuthoritativeEmployees(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly HrEmployeeMasterSnapshot[]> {
    const pool = this.getPool();
    if (!pool) return [];
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, user_id, staff_number, first_name, last_name, staff_category, status
         FROM production.staff
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY lower(last_name), lower(first_name)`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(r => {
        const rawStatus = String(r.status || 'active').toLowerCase();
        const employmentStatus: HrEmployeeMasterSnapshot['employmentStatus'] =
          rawStatus === 'suspended'
            ? 'suspended'
            : rawStatus === 'inactive'
              ? 'inactive'
              : rawStatus === 'terminated' || rawStatus === 'separated'
                ? 'terminated'
                : rawStatus === 'probation' || rawStatus === 'newly_appointed'
                  ? 'newly_appointed'
                  : 'active';
        const rawCat = String(r.staff_category || 'teaching').toLowerCase();
        const staffCategory: HrEmployeeMasterSnapshot['staffCategory'] =
          rawCat.includes('lead') || rawCat.includes('principal')
            ? 'leadership'
            : rawCat.includes('non')
              ? 'non_teaching'
              : rawCat.includes('contract')
                ? 'contract'
                : rawCat.includes('support')
                  ? 'support'
                  : 'teaching';

        return {
          hrEmployeeId: String(r.id),
          userId: r.user_id ? String(r.user_id) : null,
          csuid: null,
          staffNumber: String(r.staff_number || `STF-${String(r.id).slice(0, 6)}`),
          fullName: `${String(r.first_name || '')} ${String(r.last_name || '')}`.trim() || 'Staff Member',
          staffCategory,
          employmentStatus
        };
      });
    });
  }
}

export class PostgresF20AccountingPort implements F20AccountingPort {
  constructor(private readonly getPool: () => Pool | null) {}

  async isAvailableForSchool(tenantId: string, schoolId: string): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try {
      const res = await pool.query<{ exists: boolean }>(
        `SELECT EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_schema = 'school_finance' AND table_name = 'journal_entries'
        ) AS exists`
      );
      return Boolean(res.rows[0]?.exists && tenantId && schoolId);
    } catch {
      return false;
    }
  }

  async postIdempotentJournalEntry(
    request: F20JournalPostRequest
  ): Promise<{ readonly journalEntryId: string }> {
    const pool = this.getPool();
    if (!pool) {
      throw new Error('F20 PostgreSQL pool is unavailable.');
    }

    const now = Math.floor(Date.now() / 1000);
    const principal: VerifiedTenantPrincipal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: request.tenantId,
        appId: 'app_curriculum_flow',
        schoolName: 'School Instance',
        subscriptionTier: 'standard',
        status: 'ACTIVE',
        databaseName: 'school_tenant_db',
        storageNamespace: `tenants/${request.tenantId}`,
        issuer: 'curriculum-server-internal-f21-f20-bridge',
        audience: 'school_finance',
        role: 'principal',
        issuedAt: now,
        expiresAt: now + 120,
        tokenSignature: 'internal-bridge-verified',
        permissions: ['payroll.finalize', 'finance.ledger.post'],
        userId: request.postedBy
      }
    });

    return withTenantTransaction(pool, principal, async client => {
      // Idempotency lookup by (tenant_id, school_id, source_type, source_reference_id)
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM school_finance.journal_entries
         WHERE tenant_id = $1 AND school_id = $2
           AND source_type = 'payroll' AND source_reference_id = $3
         LIMIT 1`,
        [request.tenantId, request.schoolId, request.idempotencyKey]
      );
      if (existing.rows[0]?.id) {
        return { journalEntryId: existing.rows[0].id };
      }

      const accountsRes = await client.query<{ id: string; code: string }>(
        `SELECT id, code FROM school_finance.chart_of_accounts
         WHERE tenant_id = $1 AND school_id = $2 AND active = true`,
        [request.tenantId, request.schoolId]
      );
      const accountByCode = new Map(accountsRes.rows.map(r => [r.code, r.id]));
      for (const line of request.lines) {
        if (!accountByCode.has(line.accountCode)) {
          throw new Error(
            `F20 Chart of Accounts code '${line.accountCode}' is not seeded for school ${request.schoolId}.`
          );
        }
      }

      const totalDebits = request.lines.reduce((s, l) => s + l.debitMinor, 0);
      const totalCredits = request.lines.reduce((s, l) => s + l.creditMinor, 0);
      if (totalDebits !== totalCredits || totalDebits <= 0) {
        throw new Error('F20 journal entry must be strictly balanced with positive totals.');
      }

      const entryNumber = `F21-${Date.now()}-${request.idempotencyKey.slice(-6).toUpperCase()}`;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO school_finance.journal_entries (
          tenant_id, school_id, entry_number, entry_date, source_type, source_reference_id,
          description, currency, total_debit_minor, total_credit_minor, status, posted_by
        ) VALUES ($1,$2,$3,$4,'payroll',$5,$6,$7,$8,$9,'posted',$10)
        RETURNING id`,
        [
          request.tenantId,
          request.schoolId,
          entryNumber,
          request.entryDate,
          request.idempotencyKey,
          request.description,
          request.currencyCode,
          totalDebits,
          totalCredits,
          request.postedBy
        ]
      );

      const journalEntryId = inserted.rows[0].id;
      for (const line of request.lines) {
        await client.query(
          `INSERT INTO school_finance.journal_lines (
            tenant_id, school_id, journal_entry_id, account_id, debit_minor, credit_minor, description
          ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            request.tenantId,
            request.schoolId,
            journalEntryId,
            accountByCode.get(line.accountCode),
            line.debitMinor,
            line.creditMinor,
            line.description
          ]
        );
      }

      return { journalEntryId };
    });
  }
}

export class PostgresSchoolPspDiscoveryPort implements SchoolPspDiscoveryPort {
  constructor(private readonly getPool: () => Pool | null) {}

  async listSchoolProvisionedPsps(
    tenantId: string,
    schoolId: string
  ): Promise<readonly SchoolProvisionedPspSnapshot[]> {
    const pool = this.getPool();
    if (!pool) return [];
    try {
      const res = await pool.query<Record<string, unknown>>(
        `SELECT provider, environment, provisioning_status, active
         FROM school_finance.payment_runtime_provisioning
         WHERE tenant_id = $1 AND school_id = $2`,
        [tenantId, schoolId]
      );
      const validProviders = new Set<PayrollPspProviderCode>([
        'paystack',
        'flutterwave',
        'opay',
        'interswitch'
      ]);
      const results: SchoolProvisionedPspSnapshot[] = [];
      for (const r of res.rows) {
        const provider = String(r.provider || '').toLowerCase() as PayrollPspProviderCode;
        if (!validProviders.has(provider)) continue;
        const active = Boolean(r.active);
        const status = String(r.provisioning_status || '').toLowerCase();
        results.push({
          providerCode: provider,
          displayName: provider.charAt(0).toUpperCase() + provider.slice(1),
          credentialStatus: active && status === 'active' ? 'active' : 'inactive',
          runtimeProvisioned: status === 'active',
          environment:
            String(r.environment || '').toLowerCase() === 'production'
              ? 'production'
              : String(r.environment || '').toLowerCase() === 'sandbox'
                ? 'sandbox'
                : 'unknown'
        });
      }
      return results;
    } catch {
      return [];
    }
  }

  async leaseServerSideCredentials(): Promise<LeasedPspCredentials | null> {
    // Live server-side credential lease MUST come from SCME (ScmeRuntimeCredentialClient)
    // in the deployed Cloud Run runtime with Secret Manager IAM bindings; fail closed if unconfigured.
    return null;
  }
}

export function createProductionStaffPayrollService(options: {
  readonly getPool: () => Pool | null;
  readonly pspDiscoveryPort?: SchoolPspDiscoveryPort;
  readonly notificationPort?: PayrollNotificationPort | null;
}): StaffPayrollService | null {
  const pool = options.getPool();
  if (!pool) return null;
  const discoveryPort =
    options.pspDiscoveryPort ??
    (pool ? new PostgresSchoolPspDiscoveryPort(options.getPool) : new FailClosedSchoolPspDiscoveryPort());

  return new StaffPayrollService({
    repository: new PostgresPayrollRepository(pool),
    pspService: new PayrollPspDisbursementService(discoveryPort),
    hrPort: new PostgresHrEmployeeDirectoryPort(options.getPool),
    f20Port: new PostgresF20AccountingPort(options.getPool),
    notificationPort: options.notificationPort ?? null
  });
}

export type { PayrollNotificationEvent };
