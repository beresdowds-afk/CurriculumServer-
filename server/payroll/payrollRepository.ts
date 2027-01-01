/**
 * F21 Payroll Persistence Layer
 *
 * Provides:
 *   - `PayrollRepository` contract enforcing tenant isolation, finalized-batch
 *     immutability, idempotency keys, duplicate disbursement prevention, and
 *     append-only audit logs.
 *   - `PostgresPayrollRepository`: 100% parameterized SQL targeting Migration 117
 *     `school_payroll.*` tables inside `withTenantTransaction`.
 *   - `InMemoryPayrollRepository`: faithful test mirror enforcing identical
 *     constraints for deterministic automated verification.
 */

import crypto from 'node:crypto';
import type { Pool } from 'pg';
import type {
  PayrollAllowanceRecord,
  PayrollApprovalRecord,
  PayrollAuditEventRecord,
  PayrollBatchRecord,
  PayrollDeductionRecord,
  PayrollEmployeeProfileRecord,
  PayrollF20AccountingEventRecord,
  PayrollGovernanceConfigRecord,
  PayrollLineItemRecord,
  PayrollPaymentInstructionRecord,
  PayrollPaymentReconciliationRecord,
  PayrollPayslipRecord,
  PayrollSalaryGradeRecord,
  PayrollSalaryHistoryRecord
} from '../../packages/shared-types/src/staffPayroll';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { DEFAULT_NIGERIA_PAYE_RULES } from './payrollTaxEngine';

export const FINALIZED_OR_LATER_STATUSES = new Set<PayrollBatchRecord['status']>([
  'FINALIZED',
  'PAYMENT_AUTHORIZED',
  'PAYMENT_INITIATED',
  'PROCESSING',
  'PAID',
  'PARTIALLY_PAID',
  'FAILED',
  'RECONCILIATION_REQUIRED'
]);

const ACTIVE_DISBURSEMENT_STATUSES = new Set<PayrollPaymentInstructionRecord['status']>([
  'prepared',
  'authorized',
  'submitted',
  'processing',
  'paid',
  'pending_verification',
  'reconciliation_required'
]);

export interface PayrollRepository {
  getGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<PayrollGovernanceConfigRecord | null>;
  upsertGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    config: PayrollGovernanceConfigRecord
  ): Promise<PayrollGovernanceConfigRecord>;

  listSalaryGrades(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollSalaryGradeRecord[]>;
  saveSalaryGrade(
    principal: VerifiedTenantPrincipal,
    grade: PayrollSalaryGradeRecord
  ): Promise<PayrollSalaryGradeRecord>;

  listEmployeeProfiles(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollEmployeeProfileRecord[]>;
  getEmployeeProfile(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    profileId: string
  ): Promise<PayrollEmployeeProfileRecord | null>;
  findEmployeeProfileByHrId(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    hrEmployeeId: string
  ): Promise<PayrollEmployeeProfileRecord | null>;
  saveEmployeeProfile(
    principal: VerifiedTenantPrincipal,
    profile: PayrollEmployeeProfileRecord,
    encryptedAccountNumber?: string | null
  ): Promise<PayrollEmployeeProfileRecord>;
  getEmployeeDecryptedBankAccount(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    profileId: string
  ): Promise<string | null>;

  appendSalaryHistory(
    principal: VerifiedTenantPrincipal,
    entry: PayrollSalaryHistoryRecord
  ): Promise<PayrollSalaryHistoryRecord>;
  listSalaryHistory(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId: string
  ): Promise<readonly PayrollSalaryHistoryRecord[]>;

  saveAllowance(
    principal: VerifiedTenantPrincipal,
    allowance: PayrollAllowanceRecord
  ): Promise<PayrollAllowanceRecord>;
  listAllowances(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId?: string
  ): Promise<readonly PayrollAllowanceRecord[]>;

  saveDeduction(
    principal: VerifiedTenantPrincipal,
    deduction: PayrollDeductionRecord
  ): Promise<PayrollDeductionRecord>;
  listDeductions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId?: string
  ): Promise<readonly PayrollDeductionRecord[]>;

  saveBatch(
    principal: VerifiedTenantPrincipal,
    batch: PayrollBatchRecord
  ): Promise<PayrollBatchRecord>;
  getBatch(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<PayrollBatchRecord | null>;
  listBatches(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollBatchRecord[]>;

  replaceDraftBatchLineItems(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string,
    lineItems: readonly PayrollLineItemRecord[]
  ): Promise<readonly PayrollLineItemRecord[]>;
  listBatchLineItems(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollLineItemRecord[]>;

  appendApproval(
    principal: VerifiedTenantPrincipal,
    approval: PayrollApprovalRecord
  ): Promise<PayrollApprovalRecord>;
  listBatchApprovals(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollApprovalRecord[]>;

  createPaymentInstruction(
    principal: VerifiedTenantPrincipal,
    instruction: PayrollPaymentInstructionRecord
  ): Promise<PayrollPaymentInstructionRecord>;
  updatePaymentInstruction(
    principal: VerifiedTenantPrincipal,
    instruction: PayrollPaymentInstructionRecord
  ): Promise<PayrollPaymentInstructionRecord>;
  getPaymentInstruction(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    instructionId: string
  ): Promise<PayrollPaymentInstructionRecord | null>;
  findPaymentInstructionByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    idempotencyKey: string
  ): Promise<PayrollPaymentInstructionRecord | null>;
  listBatchPaymentInstructions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPaymentInstructionRecord[]>;

  appendReconciliation(
    principal: VerifiedTenantPrincipal,
    record: PayrollPaymentReconciliationRecord
  ): Promise<PayrollPaymentReconciliationRecord>;
  listBatchReconciliations(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPaymentReconciliationRecord[]>;

  upsertPayslip(
    principal: VerifiedTenantPrincipal,
    payslip: PayrollPayslipRecord
  ): Promise<PayrollPayslipRecord>;
  listEmployeePayslips(
    principal: VerifiedTenantPrincipal,
    filter: { readonly schoolId?: string; readonly csuid?: string | null; readonly userId?: string | null; readonly hrEmployeeId?: string | null }
  ): Promise<readonly PayrollPayslipRecord[]>;
  listBatchPayslips(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPayslipRecord[]>;

  upsertF20AccountingEvent(
    principal: VerifiedTenantPrincipal,
    event: PayrollF20AccountingEventRecord
  ): Promise<PayrollF20AccountingEventRecord>;
  listF20AccountingEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId?: string
  ): Promise<readonly PayrollF20AccountingEventRecord[]>;

  appendAuditEvent(
    principal: VerifiedTenantPrincipal,
    event: PayrollAuditEventRecord
  ): Promise<PayrollAuditEventRecord>;
  listAuditEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit?: number
  ): Promise<readonly PayrollAuditEventRecord[]>;
}

/**
 * In-Memory Repository mirroring PostgreSQL Migration 117 constraints:
 *   - Strict tenant_id isolation on every query
 *   - Finalized batch / line-item immutability enforcement
 *   - Unique idempotency key & single active disbursement per line item
 *   - Append-only history, approvals, and audit log
 */
export class InMemoryPayrollRepository implements PayrollRepository {
  private readonly configs = new Map<string, PayrollGovernanceConfigRecord>();
  private readonly grades = new Map<string, PayrollSalaryGradeRecord>();
  private readonly profiles = new Map<string, PayrollEmployeeProfileRecord>();
  private readonly encryptedBankAccounts = new Map<string, string>();
  private readonly salaryHistory: PayrollSalaryHistoryRecord[] = [];
  private readonly allowances = new Map<string, PayrollAllowanceRecord>();
  private readonly deductions = new Map<string, PayrollDeductionRecord>();
  private readonly batches = new Map<string, PayrollBatchRecord>();
  private readonly lineItems = new Map<string, PayrollLineItemRecord[]>();
  private readonly approvals: PayrollApprovalRecord[] = [];
  private readonly instructions = new Map<string, PayrollPaymentInstructionRecord>();
  private readonly reconciliations: PayrollPaymentReconciliationRecord[] = [];
  private readonly payslips = new Map<string, PayrollPayslipRecord>();
  private readonly f20Events = new Map<string, PayrollF20AccountingEventRecord>();
  private readonly auditEvents: PayrollAuditEventRecord[] = [];

  private schoolKey(tenantId: string, schoolId: string): string {
    return `${tenantId}::${schoolId}`;
  }

  async getGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<PayrollGovernanceConfigRecord | null> {
    return this.configs.get(this.schoolKey(principal.tenantId, schoolId)) ?? null;
  }

  async upsertGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    config: PayrollGovernanceConfigRecord
  ): Promise<PayrollGovernanceConfigRecord> {
    if (config.tenantId !== principal.tenantId) {
      throw new Error('TENANT_ISOLATION_VIOLATION');
    }
    this.configs.set(this.schoolKey(principal.tenantId, config.schoolId), { ...config });
    return { ...config };
  }

  async listSalaryGrades(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollSalaryGradeRecord[]> {
    return [...this.grades.values()].filter(
      g => g.tenantId === principal.tenantId && g.schoolId === schoolId
    );
  }

  async saveSalaryGrade(
    principal: VerifiedTenantPrincipal,
    grade: PayrollSalaryGradeRecord
  ): Promise<PayrollSalaryGradeRecord> {
    if (grade.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.grades.set(grade.id, { ...grade });
    return { ...grade };
  }

  async listEmployeeProfiles(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollEmployeeProfileRecord[]> {
    return [...this.profiles.values()].filter(
      p => p.tenantId === principal.tenantId && p.schoolId === schoolId
    );
  }

  async getEmployeeProfile(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    profileId: string
  ): Promise<PayrollEmployeeProfileRecord | null> {
    const found = this.profiles.get(profileId);
    if (!found || found.tenantId !== principal.tenantId || found.schoolId !== schoolId) return null;
    return { ...found };
  }

  async findEmployeeProfileByHrId(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    hrEmployeeId: string
  ): Promise<PayrollEmployeeProfileRecord | null> {
    for (const p of this.profiles.values()) {
      if (
        p.tenantId === principal.tenantId &&
        p.schoolId === schoolId &&
        p.hrEmployeeId === hrEmployeeId
      ) {
        return { ...p };
      }
    }
    return null;
  }

  async saveEmployeeProfile(
    principal: VerifiedTenantPrincipal,
    profile: PayrollEmployeeProfileRecord,
    encryptedAccountNumber?: string | null
  ): Promise<PayrollEmployeeProfileRecord> {
    if (profile.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.profiles.set(profile.id, { ...profile });
    if (encryptedAccountNumber) {
      this.encryptedBankAccounts.set(`${principal.tenantId}::${profile.id}`, encryptedAccountNumber);
    }
    return { ...profile };
  }

  async getEmployeeDecryptedBankAccount(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    profileId: string
  ): Promise<string | null> {
    const profile = await this.getEmployeeProfile(principal, schoolId, profileId);
    if (!profile) return null;
    return this.encryptedBankAccounts.get(`${principal.tenantId}::${profileId}`) ?? null;
  }

  async appendSalaryHistory(
    principal: VerifiedTenantPrincipal,
    entry: PayrollSalaryHistoryRecord
  ): Promise<PayrollSalaryHistoryRecord> {
    if (entry.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.salaryHistory.push({ ...entry });
    return { ...entry };
  }

  async listSalaryHistory(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId: string
  ): Promise<readonly PayrollSalaryHistoryRecord[]> {
    return this.salaryHistory
      .filter(
        h =>
          h.tenantId === principal.tenantId &&
          h.schoolId === schoolId &&
          h.employeeProfileId === employeeProfileId
      )
      .sort((a, b) => b.changedAt.localeCompare(a.changedAt));
  }

  async saveAllowance(
    principal: VerifiedTenantPrincipal,
    allowance: PayrollAllowanceRecord
  ): Promise<PayrollAllowanceRecord> {
    if (allowance.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.allowances.set(allowance.id, { ...allowance });
    return { ...allowance };
  }

  async listAllowances(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId?: string
  ): Promise<readonly PayrollAllowanceRecord[]> {
    return [...this.allowances.values()].filter(
      a =>
        a.tenantId === principal.tenantId &&
        a.schoolId === schoolId &&
        (!employeeProfileId || a.employeeProfileId === employeeProfileId)
    );
  }

  async saveDeduction(
    principal: VerifiedTenantPrincipal,
    deduction: PayrollDeductionRecord
  ): Promise<PayrollDeductionRecord> {
    if (deduction.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.deductions.set(deduction.id, { ...deduction });
    return { ...deduction };
  }

  async listDeductions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId?: string
  ): Promise<readonly PayrollDeductionRecord[]> {
    return [...this.deductions.values()].filter(
      d =>
        d.tenantId === principal.tenantId &&
        d.schoolId === schoolId &&
        (!employeeProfileId || d.employeeProfileId === employeeProfileId)
    );
  }

  async saveBatch(
    principal: VerifiedTenantPrincipal,
    batch: PayrollBatchRecord
  ): Promise<PayrollBatchRecord> {
    if (batch.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    const existing = this.batches.get(batch.id);
    if (existing && FINALIZED_OR_LATER_STATUSES.has(existing.status)) {
      if (!FINALIZED_OR_LATER_STATUSES.has(batch.status)) {
        throw new Error(
          `F21_FINALIZED_BATCH_IMMUTABLE: Cannot revert finalized payroll batch ${batch.id} to ${batch.status}.`
        );
      }
      if (
        existing.totalBasicMinor !== batch.totalBasicMinor ||
        existing.totalAllowancesMinor !== batch.totalAllowancesMinor ||
        existing.totalGrossMinor !== batch.totalGrossMinor ||
        existing.totalEmployeeDeductionsMinor !== batch.totalEmployeeDeductionsMinor ||
        existing.totalEmployerContributionsMinor !== batch.totalEmployerContributionsMinor ||
        existing.totalNetMinor !== batch.totalNetMinor ||
        existing.employeeCount !== batch.employeeCount
      ) {
        throw new Error(
          `F21_FINALIZED_BATCH_IMMUTABLE: Financial totals of finalized payroll batch ${batch.id} cannot be mutated.`
        );
      }
    }
    this.batches.set(batch.id, { ...batch });
    return { ...batch };
  }

  async getBatch(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<PayrollBatchRecord | null> {
    const b = this.batches.get(batchId);
    if (!b || b.tenantId !== principal.tenantId || b.schoolId !== schoolId) return null;
    return { ...b };
  }

  async listBatches(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollBatchRecord[]> {
    return [...this.batches.values()]
      .filter(b => b.tenantId === principal.tenantId && b.schoolId === schoolId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async replaceDraftBatchLineItems(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string,
    lineItems: readonly PayrollLineItemRecord[]
  ): Promise<readonly PayrollLineItemRecord[]> {
    const batch = await this.getBatch(principal, schoolId, batchId);
    if (!batch) throw new Error('BATCH_NOT_FOUND');
    if (FINALIZED_OR_LATER_STATUSES.has(batch.status)) {
      throw new Error(
        `F21_FINALIZED_LINE_IMMUTABLE: Cannot modify line items for finalized batch ${batchId}.`
      );
    }
    const seen = new Set<string>();
    for (const item of lineItems) {
      if (item.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
      if (seen.has(item.employeeProfileId)) {
        throw new Error(`DUPLICATE_EMPLOYEE_IN_BATCH: Employee ${item.employeeProfileId} appears more than once.`);
      }
      seen.add(item.employeeProfileId);
    }
    const cloned = lineItems.map(l => ({ ...l }));
    this.lineItems.set(batchId, cloned);
    return cloned;
  }

  async listBatchLineItems(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollLineItemRecord[]> {
    const batch = await this.getBatch(principal, schoolId, batchId);
    if (!batch) return [];
    return (this.lineItems.get(batchId) ?? []).map(l => ({ ...l }));
  }

  async appendApproval(
    principal: VerifiedTenantPrincipal,
    approval: PayrollApprovalRecord
  ): Promise<PayrollApprovalRecord> {
    if (approval.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.approvals.push({ ...approval });
    return { ...approval };
  }

  async listBatchApprovals(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollApprovalRecord[]> {
    return this.approvals.filter(
      a => a.tenantId === principal.tenantId && a.schoolId === schoolId && a.payrollBatchId === batchId
    );
  }

  async createPaymentInstruction(
    principal: VerifiedTenantPrincipal,
    instruction: PayrollPaymentInstructionRecord
  ): Promise<PayrollPaymentInstructionRecord> {
    if (instruction.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    for (const existing of this.instructions.values()) {
      if (existing.tenantId !== principal.tenantId) continue;
      if (existing.idempotencyKey === instruction.idempotencyKey) {
        throw new Error(`DUPLICATE_PAYMENT_IDEMPOTENCY_KEY: ${instruction.idempotencyKey}`);
      }
      if (
        existing.payrollBatchId === instruction.payrollBatchId &&
        existing.payrollLineItemId === instruction.payrollLineItemId &&
        ACTIVE_DISBURSEMENT_STATUSES.has(existing.status) &&
        ACTIVE_DISBURSEMENT_STATUSES.has(instruction.status)
      ) {
        throw new Error(
          `DUPLICATE_ACTIVE_DISBURSEMENT: Line item ${instruction.payrollLineItemId} already has an active or paid instruction (${existing.id}, status=${existing.status}).`
        );
      }
    }
    this.instructions.set(instruction.id, { ...instruction });
    return { ...instruction };
  }

  async updatePaymentInstruction(
    principal: VerifiedTenantPrincipal,
    instruction: PayrollPaymentInstructionRecord
  ): Promise<PayrollPaymentInstructionRecord> {
    const existing = this.instructions.get(instruction.id);
    if (!existing || existing.tenantId !== principal.tenantId) {
      throw new Error('PAYMENT_INSTRUCTION_NOT_FOUND');
    }
    this.instructions.set(instruction.id, { ...instruction });
    return { ...instruction };
  }

  async getPaymentInstruction(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    instructionId: string
  ): Promise<PayrollPaymentInstructionRecord | null> {
    const found = this.instructions.get(instructionId);
    if (!found || found.tenantId !== principal.tenantId || found.schoolId !== schoolId) return null;
    return { ...found };
  }

  async findPaymentInstructionByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    idempotencyKey: string
  ): Promise<PayrollPaymentInstructionRecord | null> {
    for (const item of this.instructions.values()) {
      if (item.tenantId === principal.tenantId && item.idempotencyKey === idempotencyKey) {
        return { ...item };
      }
    }
    return null;
  }

  async listBatchPaymentInstructions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPaymentInstructionRecord[]> {
    return [...this.instructions.values()]
      .filter(
        i =>
          i.tenantId === principal.tenantId &&
          i.schoolId === schoolId &&
          i.payrollBatchId === batchId
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async appendReconciliation(
    principal: VerifiedTenantPrincipal,
    record: PayrollPaymentReconciliationRecord
  ): Promise<PayrollPaymentReconciliationRecord> {
    if (record.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.reconciliations.push({ ...record });
    return { ...record };
  }

  async listBatchReconciliations(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPaymentReconciliationRecord[]> {
    return this.reconciliations.filter(
      r => r.tenantId === principal.tenantId && r.schoolId === schoolId && r.payrollBatchId === batchId
    );
  }

  async upsertPayslip(
    principal: VerifiedTenantPrincipal,
    payslip: PayrollPayslipRecord
  ): Promise<PayrollPayslipRecord> {
    if (payslip.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.payslips.set(`${principal.tenantId}::${payslip.payrollLineItemId}`, { ...payslip });
    return { ...payslip };
  }

  async listEmployeePayslips(
    principal: VerifiedTenantPrincipal,
    filter: {
      readonly schoolId?: string;
      readonly csuid?: string | null;
      readonly userId?: string | null;
      readonly hrEmployeeId?: string | null;
    }
  ): Promise<readonly PayrollPayslipRecord[]> {
    return [...this.payslips.values()]
      .filter(p => {
        if (p.tenantId !== principal.tenantId) return false;
        if (filter.schoolId && p.schoolId !== filter.schoolId) return false;
        const matchesCsuid = Boolean(filter.csuid && p.csuid && p.csuid === filter.csuid);
        const matchesUser = Boolean(filter.userId && p.userId && p.userId === filter.userId);
        const matchesHr = Boolean(
          filter.hrEmployeeId && p.hrEmployeeId && p.hrEmployeeId === filter.hrEmployeeId
        );
        return matchesCsuid || matchesUser || matchesHr;
      })
      .sort((a, b) => b.periodCode.localeCompare(a.periodCode));
  }

  async listBatchPayslips(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPayslipRecord[]> {
    return [...this.payslips.values()].filter(
      p => p.tenantId === principal.tenantId && p.schoolId === schoolId && p.payrollBatchId === batchId
    );
  }

  async upsertF20AccountingEvent(
    principal: VerifiedTenantPrincipal,
    event: PayrollF20AccountingEventRecord
  ): Promise<PayrollF20AccountingEventRecord> {
    if (event.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    const key = `${principal.tenantId}::${event.idempotencyKey}`;
    const existing = this.f20Events.get(key);
    const merged: PayrollF20AccountingEventRecord = existing
      ? {
          ...existing,
          ...event,
          id: existing.id
        }
      : { ...event };
    this.f20Events.set(key, merged);
    return { ...merged };
  }

  async listF20AccountingEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId?: string
  ): Promise<readonly PayrollF20AccountingEventRecord[]> {
    return [...this.f20Events.values()]
      .filter(
        e =>
          e.tenantId === principal.tenantId &&
          e.schoolId === schoolId &&
          (!batchId || e.payrollBatchId === batchId)
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async appendAuditEvent(
    principal: VerifiedTenantPrincipal,
    event: PayrollAuditEventRecord
  ): Promise<PayrollAuditEventRecord> {
    if (event.tenantId !== principal.tenantId) throw new Error('TENANT_ISOLATION_VIOLATION');
    this.auditEvents.push({ ...event });
    return { ...event };
  }

  async listAuditEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<readonly PayrollAuditEventRecord[]> {
    return this.auditEvents
      .filter(e => e.tenantId === principal.tenantId && e.schoolId === schoolId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
}

/**
 * Durable PostgreSQL implementation targeting Migration 117 (`school_payroll.*`).
 * Every query executes inside `withTenantTransaction` with 100% parameterized bindings.
 */
export class PostgresPayrollRepository implements PayrollRepository {
  constructor(private readonly pool: Pool) {}

  async getGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<PayrollGovernanceConfigRecord | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.governance_configs
         WHERE tenant_id = $1 AND school_id = $2 LIMIT 1`,
        [principal.tenantId, schoolId]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: String(row.id),
        tenantId: String(row.tenant_id),
        schoolId: String(row.school_id),
        applicationInstanceId: String(row.application_instance_id),
        featureStatus: String(row.feature_status) as PayrollGovernanceConfigRecord['featureStatus'],
        governanceMode: String(row.governance_mode) as PayrollGovernanceConfigRecord['governanceMode'],
        finalizingAuthorityRole: String(
          row.finalizing_authority_role
        ) as PayrollGovernanceConfigRecord['finalizingAuthorityRole'],
        bursarRequired: Boolean(row.bursar_required),
        defaultPspProvider: row.default_psp_provider
          ? (String(row.default_psp_provider) as PayrollGovernanceConfigRecord['defaultPspProvider'])
          : null,
        currencyCode: String(row.currency_code),
        defaultPayFrequency: String(
          row.default_pay_frequency
        ) as PayrollGovernanceConfigRecord['defaultPayFrequency'],
        taxJurisdiction: String(row.tax_jurisdiction),
        payeEnabled: Boolean(row.paye_enabled),
        payeRules:
          row.paye_rules_json && typeof row.paye_rules_json === 'object' && 'bands' in (row.paye_rules_json as object)
            ? (row.paye_rules_json as PayrollGovernanceConfigRecord['payeRules'])
            : DEFAULT_NIGERIA_PAYE_RULES,
        pensionEnabled: Boolean(row.pension_enabled),
        pensionEmployeeRateBps: Number(row.pension_employee_rate_bps),
        pensionEmployerRateBps: Number(row.pension_employer_rate_bps),
        f20AutoPostEnabled: Boolean(row.f20_auto_post_enabled),
        retentionPolicyYears: Number(row.retention_policy_years),
        updatedBy: row.updated_by ? String(row.updated_by) : null,
        createdAt: new Date(String(row.created_at)).toISOString(),
        updatedAt: new Date(String(row.updated_at)).toISOString()
      };
    });
  }

  async upsertGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    config: PayrollGovernanceConfigRecord
  ): Promise<PayrollGovernanceConfigRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.governance_configs (
          id, tenant_id, school_id, application_instance_id, feature_status,
          governance_mode, finalizing_authority_role, bursar_required,
          default_psp_provider, currency_code, default_pay_frequency,
          tax_jurisdiction, paye_enabled, paye_rules_json, pension_enabled,
          pension_employee_rate_bps, pension_employer_rate_bps,
          f20_auto_post_enabled, retention_policy_years, updated_by, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, $20, now()
        )
        ON CONFLICT (tenant_id, school_id) DO UPDATE SET
          feature_status = EXCLUDED.feature_status,
          governance_mode = EXCLUDED.governance_mode,
          finalizing_authority_role = EXCLUDED.finalizing_authority_role,
          bursar_required = EXCLUDED.bursar_required,
          default_psp_provider = EXCLUDED.default_psp_provider,
          currency_code = EXCLUDED.currency_code,
          default_pay_frequency = EXCLUDED.default_pay_frequency,
          tax_jurisdiction = EXCLUDED.tax_jurisdiction,
          paye_enabled = EXCLUDED.paye_enabled,
          paye_rules_json = EXCLUDED.paye_rules_json,
          pension_enabled = EXCLUDED.pension_enabled,
          pension_employee_rate_bps = EXCLUDED.pension_employee_rate_bps,
          pension_employer_rate_bps = EXCLUDED.pension_employer_rate_bps,
          f20_auto_post_enabled = EXCLUDED.f20_auto_post_enabled,
          retention_policy_years = EXCLUDED.retention_policy_years,
          updated_by = EXCLUDED.updated_by,
          updated_at = now()`,
        [
          config.id,
          principal.tenantId,
          config.schoolId,
          config.applicationInstanceId,
          config.featureStatus,
          config.governanceMode,
          config.finalizingAuthorityRole,
          config.bursarRequired,
          config.defaultPspProvider,
          config.currencyCode,
          config.defaultPayFrequency,
          config.taxJurisdiction,
          config.payeEnabled,
          JSON.stringify(config.payeRules),
          config.pensionEnabled,
          config.pensionEmployeeRateBps,
          config.pensionEmployerRateBps,
          config.f20AutoPostEnabled,
          config.retentionPolicyYears,
          config.updatedBy
        ]
      );
      return config;
    });
  }

  async listSalaryGrades(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollSalaryGradeRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.salary_grades
         WHERE tenant_id = $1 AND school_id = $2 ORDER BY code ASC`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        code: String(r.code),
        name: String(r.name),
        staffCategory: String(r.staff_category) as PayrollSalaryGradeRecord['staffCategory'],
        minBasicMinor: Number(r.min_basic_minor),
        maxBasicMinor: Number(r.max_basic_minor),
        defaultBasicMinor: Number(r.default_basic_minor),
        currencyCode: String(r.currency_code),
        active: Boolean(r.active),
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString()
      }));
    });
  }

  async saveSalaryGrade(
    principal: VerifiedTenantPrincipal,
    grade: PayrollSalaryGradeRecord
  ): Promise<PayrollSalaryGradeRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.salary_grades (
          id, tenant_id, school_id, code, name, staff_category,
          min_basic_minor, max_basic_minor, default_basic_minor, currency_code, active, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now())
        ON CONFLICT (tenant_id, school_id, code) DO UPDATE SET
          name = EXCLUDED.name,
          staff_category = EXCLUDED.staff_category,
          min_basic_minor = EXCLUDED.min_basic_minor,
          max_basic_minor = EXCLUDED.max_basic_minor,
          default_basic_minor = EXCLUDED.default_basic_minor,
          active = EXCLUDED.active,
          updated_at = now()`,
        [
          grade.id,
          principal.tenantId,
          grade.schoolId,
          grade.code,
          grade.name,
          grade.staffCategory,
          grade.minBasicMinor,
          grade.maxBasicMinor,
          grade.defaultBasicMinor,
          grade.currencyCode,
          grade.active
        ]
      );
      return grade;
    });
  }

  private mapEmployeeRow(r: Record<string, unknown>): PayrollEmployeeProfileRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      hrEmployeeId: String(r.hr_employee_id),
      userId: r.user_id ? String(r.user_id) : null,
      csuid: r.csuid ? String(r.csuid) : null,
      staffNumber: String(r.staff_number),
      displayName: String(r.display_name_cache),
      staffCategory: String(r.staff_category) as PayrollEmployeeProfileRecord['staffCategory'],
      employmentStatus: String(
        r.employment_status
      ) as PayrollEmployeeProfileRecord['employmentStatus'],
      payrollEligible: Boolean(r.payroll_eligible),
      salaryGradeId: r.salary_grade_id ? String(r.salary_grade_id) : null,
      compensationType: String(
        r.compensation_type
      ) as PayrollEmployeeProfileRecord['compensationType'],
      basicSalaryMinor: Number(r.basic_salary_minor),
      payFrequency: String(r.pay_frequency) as PayrollEmployeeProfileRecord['payFrequency'],
      effectiveFrom: String(r.effective_from).slice(0, 10),
      payeExempt: Boolean(r.paye_exempt),
      pensionEnrolled: Boolean(r.pension_enrolled),
      pensionPin: r.pension_pin ? String(r.pension_pin) : null,
      taxIdNumber: r.tax_id_number ? String(r.tax_id_number) : null,
      bankCode: r.bank_code ? String(r.bank_code) : null,
      bankName: r.bank_name ? String(r.bank_name) : null,
      accountName: r.account_name ? String(r.account_name) : null,
      accountNumberMasked: r.account_number_masked ? String(r.account_number_masked) : null,
      pspRecipientRefs:
        r.psp_recipient_refs_json && typeof r.psp_recipient_refs_json === 'object'
          ? (r.psp_recipient_refs_json as Record<string, string>)
          : {},
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async listEmployeeProfiles(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollEmployeeProfileRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.employee_profiles
         WHERE tenant_id = $1 AND school_id = $2 ORDER BY display_name_cache ASC`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(r => this.mapEmployeeRow(r));
    });
  }

  async getEmployeeProfile(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    profileId: string
  ): Promise<PayrollEmployeeProfileRecord | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.employee_profiles
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 LIMIT 1`,
        [principal.tenantId, schoolId, profileId]
      );
      return res.rows[0] ? this.mapEmployeeRow(res.rows[0]) : null;
    });
  }

  async findEmployeeProfileByHrId(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    hrEmployeeId: string
  ): Promise<PayrollEmployeeProfileRecord | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.employee_profiles
         WHERE tenant_id = $1 AND school_id = $2 AND hr_employee_id = $3 LIMIT 1`,
        [principal.tenantId, schoolId, hrEmployeeId]
      );
      return res.rows[0] ? this.mapEmployeeRow(res.rows[0]) : null;
    });
  }

  async saveEmployeeProfile(
    principal: VerifiedTenantPrincipal,
    profile: PayrollEmployeeProfileRecord,
    encryptedAccountNumber?: string | null
  ): Promise<PayrollEmployeeProfileRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.employee_profiles (
          id, tenant_id, school_id, hr_employee_id, user_id, csuid, staff_number,
          display_name_cache, staff_category, employment_status, payroll_eligible,
          salary_grade_id, compensation_type, basic_salary_minor, pay_frequency,
          effective_from, paye_exempt, pension_enrolled, pension_pin, tax_id_number,
          bank_code, bank_name, account_name, account_number_masked,
          account_number_ciphertext, psp_recipient_refs_json, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26::jsonb,now()
        )
        ON CONFLICT (tenant_id, school_id, hr_employee_id) DO UPDATE SET
          user_id = EXCLUDED.user_id,
          csuid = EXCLUDED.csuid,
          staff_number = EXCLUDED.staff_number,
          display_name_cache = EXCLUDED.display_name_cache,
          staff_category = EXCLUDED.staff_category,
          employment_status = EXCLUDED.employment_status,
          payroll_eligible = EXCLUDED.payroll_eligible,
          salary_grade_id = EXCLUDED.salary_grade_id,
          compensation_type = EXCLUDED.compensation_type,
          basic_salary_minor = EXCLUDED.basic_salary_minor,
          pay_frequency = EXCLUDED.pay_frequency,
          effective_from = EXCLUDED.effective_from,
          paye_exempt = EXCLUDED.paye_exempt,
          pension_enrolled = EXCLUDED.pension_enrolled,
          pension_pin = EXCLUDED.pension_pin,
          tax_id_number = EXCLUDED.tax_id_number,
          bank_code = EXCLUDED.bank_code,
          bank_name = EXCLUDED.bank_name,
          account_name = EXCLUDED.account_name,
          account_number_masked = EXCLUDED.account_number_masked,
          account_number_ciphertext = COALESCE(EXCLUDED.account_number_ciphertext, school_payroll.employee_profiles.account_number_ciphertext),
          psp_recipient_refs_json = EXCLUDED.psp_recipient_refs_json,
          updated_at = now()`,
        [
          profile.id,
          principal.tenantId,
          profile.schoolId,
          profile.hrEmployeeId,
          profile.userId,
          profile.csuid,
          profile.staffNumber,
          profile.displayName,
          profile.staffCategory,
          profile.employmentStatus,
          profile.payrollEligible,
          profile.salaryGradeId,
          profile.compensationType,
          profile.basicSalaryMinor,
          profile.payFrequency,
          profile.effectiveFrom,
          profile.payeExempt,
          profile.pensionEnrolled,
          profile.pensionPin,
          profile.taxIdNumber,
          profile.bankCode,
          profile.bankName,
          profile.accountName,
          profile.accountNumberMasked,
          encryptedAccountNumber ?? null,
          JSON.stringify(profile.pspRecipientRefs)
        ]
      );
      return profile;
    });
  }

  async getEmployeeDecryptedBankAccount(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    profileId: string
  ): Promise<string | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<{ account_number_ciphertext: string | null }>(
        `SELECT account_number_ciphertext FROM school_payroll.employee_profiles
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 LIMIT 1`,
        [principal.tenantId, schoolId, profileId]
      );
      return res.rows[0]?.account_number_ciphertext ?? null;
    });
  }

  async appendSalaryHistory(
    principal: VerifiedTenantPrincipal,
    entry: PayrollSalaryHistoryRecord
  ): Promise<PayrollSalaryHistoryRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.salary_history (
          id, tenant_id, school_id, employee_profile_id, previous_basic_minor,
          new_basic_minor, change_type, effective_date, retroactive_adjustment_minor,
          reason, changed_by, changed_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          entry.id,
          principal.tenantId,
          entry.schoolId,
          entry.employeeProfileId,
          entry.previousBasicMinor,
          entry.newBasicMinor,
          entry.changeType,
          entry.effectiveDate,
          entry.retroactiveAdjustmentMinor,
          entry.reason,
          entry.changedBy,
          entry.changedAt
        ]
      );
      return entry;
    });
  }

  async listSalaryHistory(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId: string
  ): Promise<readonly PayrollSalaryHistoryRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.salary_history
         WHERE tenant_id = $1 AND school_id = $2 AND employee_profile_id = $3
         ORDER BY changed_at DESC`,
        [principal.tenantId, schoolId, employeeProfileId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        employeeProfileId: String(r.employee_profile_id),
        previousBasicMinor: Number(r.previous_basic_minor),
        newBasicMinor: Number(r.new_basic_minor),
        changeType: String(r.change_type) as PayrollSalaryHistoryRecord['changeType'],
        effectiveDate: String(r.effective_date).slice(0, 10),
        retroactiveAdjustmentMinor: Number(r.retroactive_adjustment_minor),
        reason: String(r.reason),
        changedBy: String(r.changed_by),
        changedAt: new Date(String(r.changed_at)).toISOString()
      }));
    });
  }

  async saveAllowance(
    principal: VerifiedTenantPrincipal,
    allowance: PayrollAllowanceRecord
  ): Promise<PayrollAllowanceRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.employee_allowances (
          id, tenant_id, school_id, employee_profile_id, category_code, label,
          recurrence, calculation_mode, amount_minor, percentage_bps, taxable,
          pensionable, effective_from, effective_to, applies_to_period, active, authorized_by, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,now())
        ON CONFLICT (id) DO UPDATE SET
          label = EXCLUDED.label,
          amount_minor = EXCLUDED.amount_minor,
          percentage_bps = EXCLUDED.percentage_bps,
          taxable = EXCLUDED.taxable,
          pensionable = EXCLUDED.pensionable,
          effective_to = EXCLUDED.effective_to,
          active = EXCLUDED.active,
          updated_at = now()`,
        [
          allowance.id,
          principal.tenantId,
          allowance.schoolId,
          allowance.employeeProfileId,
          allowance.categoryCode,
          allowance.label,
          allowance.recurrence,
          allowance.calculationMode,
          allowance.amountMinor,
          allowance.percentageBps,
          allowance.taxable,
          allowance.pensionable,
          allowance.effectiveFrom,
          allowance.effectiveTo,
          allowance.appliesToPeriod,
          allowance.active,
          allowance.authorizedBy
        ]
      );
      return allowance;
    });
  }

  async listAllowances(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId?: string
  ): Promise<readonly PayrollAllowanceRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        employeeProfileId
          ? `SELECT * FROM school_payroll.employee_allowances
             WHERE tenant_id = $1 AND school_id = $2 AND employee_profile_id = $3 ORDER BY created_at DESC`
          : `SELECT * FROM school_payroll.employee_allowances
             WHERE tenant_id = $1 AND school_id = $2 ORDER BY created_at DESC`,
        employeeProfileId ? [principal.tenantId, schoolId, employeeProfileId] : [principal.tenantId, schoolId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        employeeProfileId: String(r.employee_profile_id),
        categoryCode: String(r.category_code),
        categoryKind: 'custom',
        label: String(r.label),
        recurrence: String(r.recurrence) as PayrollAllowanceRecord['recurrence'],
        calculationMode: String(r.calculation_mode) as PayrollAllowanceRecord['calculationMode'],
        amountMinor: Number(r.amount_minor),
        percentageBps: Number(r.percentage_bps),
        taxable: Boolean(r.taxable),
        pensionable: Boolean(r.pensionable),
        effectiveFrom: String(r.effective_from).slice(0, 10),
        effectiveTo: r.effective_to ? String(r.effective_to).slice(0, 10) : null,
        appliesToPeriod: r.applies_to_period ? String(r.applies_to_period) : null,
        active: Boolean(r.active),
        authorizedBy: r.authorized_by ? String(r.authorized_by) : null,
        createdAt: new Date(String(r.created_at)).toISOString()
      }));
    });
  }

  async saveDeduction(
    principal: VerifiedTenantPrincipal,
    deduction: PayrollDeductionRecord
  ): Promise<PayrollDeductionRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.employee_deductions (
          id, tenant_id, school_id, employee_profile_id, category_code, label,
          deduction_kind, borne_by, recurrence, calculation_mode, amount_minor,
          percentage_bps, remaining_balance_minor, effective_from, effective_to,
          applies_to_period, active, approved_by, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,now())
        ON CONFLICT (id) DO UPDATE SET
          label = EXCLUDED.label,
          amount_minor = EXCLUDED.amount_minor,
          percentage_bps = EXCLUDED.percentage_bps,
          remaining_balance_minor = EXCLUDED.remaining_balance_minor,
          effective_to = EXCLUDED.effective_to,
          active = EXCLUDED.active,
          updated_at = now()`,
        [
          deduction.id,
          principal.tenantId,
          deduction.schoolId,
          deduction.employeeProfileId,
          deduction.categoryCode,
          deduction.label,
          deduction.deductionKind,
          deduction.borneBy,
          deduction.recurrence,
          deduction.calculationMode,
          deduction.amountMinor,
          deduction.percentageBps,
          deduction.remainingBalanceMinor,
          deduction.effectiveFrom,
          deduction.effectiveTo,
          deduction.appliesToPeriod,
          deduction.active,
          deduction.approvedBy
        ]
      );
      return deduction;
    });
  }

  async listDeductions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    employeeProfileId?: string
  ): Promise<readonly PayrollDeductionRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        employeeProfileId
          ? `SELECT * FROM school_payroll.employee_deductions
             WHERE tenant_id = $1 AND school_id = $2 AND employee_profile_id = $3 ORDER BY created_at DESC`
          : `SELECT * FROM school_payroll.employee_deductions
             WHERE tenant_id = $1 AND school_id = $2 ORDER BY created_at DESC`,
        employeeProfileId ? [principal.tenantId, schoolId, employeeProfileId] : [principal.tenantId, schoolId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        employeeProfileId: String(r.employee_profile_id),
        categoryCode: String(r.category_code),
        label: String(r.label),
        deductionKind: String(r.deduction_kind) as PayrollDeductionRecord['deductionKind'],
        borneBy: String(r.borne_by) as PayrollDeductionRecord['borneBy'],
        recurrence: String(r.recurrence) as PayrollDeductionRecord['recurrence'],
        calculationMode: String(r.calculation_mode) as PayrollDeductionRecord['calculationMode'],
        amountMinor: Number(r.amount_minor),
        percentageBps: Number(r.percentage_bps),
        remainingBalanceMinor: r.remaining_balance_minor !== null ? Number(r.remaining_balance_minor) : null,
        effectiveFrom: String(r.effective_from).slice(0, 10),
        effectiveTo: r.effective_to ? String(r.effective_to).slice(0, 10) : null,
        appliesToPeriod: r.applies_to_period ? String(r.applies_to_period) : null,
        active: Boolean(r.active),
        approvedBy: r.approved_by ? String(r.approved_by) : null,
        createdAt: new Date(String(r.created_at)).toISOString()
      }));
    });
  }

  private mapBatchRow(r: Record<string, unknown>): PayrollBatchRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      applicationInstanceId: String(r.application_instance_id),
      periodCode: String(r.period_code),
      batchNumber: String(r.batch_number),
      title: String(r.title),
      currencyCode: String(r.currency_code),
      governanceModeSnapshot: String(
        r.governance_mode_snapshot
      ) as PayrollBatchRecord['governanceModeSnapshot'],
      finalizingAuthorityRoleSnapshot: String(
        r.finalizing_authority_role_snapshot
      ) as PayrollBatchRecord['finalizingAuthorityRoleSnapshot'],
      status: String(r.status) as PayrollBatchRecord['status'],
      isSupplementary: Boolean(r.is_supplementary),
      adjustsBatchId: r.adjusts_batch_id ? String(r.adjusts_batch_id) : null,
      selectedPspProvider: r.selected_psp_provider
        ? (String(r.selected_psp_provider) as PayrollBatchRecord['selectedPspProvider'])
        : null,
      employeeCount: Number(r.employee_count),
      totalBasicMinor: Number(r.total_basic_minor),
      totalAllowancesMinor: Number(r.total_allowances_minor),
      totalGrossMinor: Number(r.total_gross_minor),
      totalEmployeeDeductionsMinor: Number(r.total_employee_deductions_minor),
      totalEmployerContributionsMinor: Number(r.total_employer_contributions_minor),
      totalNetMinor: Number(r.total_net_minor),
      validationWarnings: Array.isArray(r.validation_warnings_json)
        ? (r.validation_warnings_json as PayrollBatchRecord['validationWarnings'])
        : [],
      preparedBy: String(r.prepared_by),
      preparedByRole: String(r.prepared_by_role),
      reviewedBy: r.reviewed_by ? String(r.reviewed_by) : null,
      reviewedAt: r.reviewed_at ? new Date(String(r.reviewed_at)).toISOString() : null,
      submittedBy: r.submitted_by ? String(r.submitted_by) : null,
      submittedAt: r.submitted_at ? new Date(String(r.submitted_at)).toISOString() : null,
      approvedBy: r.approved_by ? String(r.approved_by) : null,
      approvedAt: r.approved_at ? new Date(String(r.approved_at)).toISOString() : null,
      finalizedBy: r.finalized_by ? String(r.finalized_by) : null,
      finalizedByRole: r.finalized_by_role ? String(r.finalized_by_role) : null,
      finalizedAt: r.finalized_at ? new Date(String(r.finalized_at)).toISOString() : null,
      sameActorFinalized: Boolean(r.same_actor_finalized),
      paymentAuthorizedBy: r.payment_authorized_by ? String(r.payment_authorized_by) : null,
      paymentAuthorizedByRole: r.payment_authorized_by_role ? String(r.payment_authorized_by_role) : null,
      paymentAuthorizedAt: r.payment_authorized_at
        ? new Date(String(r.payment_authorized_at)).toISOString()
        : null,
      paymentInitiatedBy: r.payment_initiated_by ? String(r.payment_initiated_by) : null,
      paymentInitiatedAt: r.payment_initiated_at
        ? new Date(String(r.payment_initiated_at)).toISOString()
        : null,
      rejectionReason: r.rejection_reason ? String(r.rejection_reason) : null,
      version: Number(r.version),
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async saveBatch(
    principal: VerifiedTenantPrincipal,
    batch: PayrollBatchRecord
  ): Promise<PayrollBatchRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.payroll_batches (
          id, tenant_id, school_id, application_instance_id, period_code, batch_number,
          title, currency_code, governance_mode_snapshot, finalizing_authority_role_snapshot,
          status, is_supplementary, adjusts_batch_id, selected_psp_provider,
          employee_count, total_basic_minor, total_allowances_minor, total_gross_minor,
          total_employee_deductions_minor, total_employer_contributions_minor, total_net_minor,
          validation_warnings_json, prepared_by, prepared_by_role,
          reviewed_by, reviewed_at, submitted_by, submitted_at, approved_by, approved_at,
          finalized_by, finalized_by_role, finalized_at, same_actor_finalized,
          payment_authorized_by, payment_authorized_by_role, payment_authorized_at,
          payment_initiated_by, payment_initiated_at, rejection_reason, version, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,
          $23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,now()
        )
        ON CONFLICT (id) DO UPDATE SET
          status = EXCLUDED.status,
          selected_psp_provider = EXCLUDED.selected_psp_provider,
          employee_count = EXCLUDED.employee_count,
          total_basic_minor = EXCLUDED.total_basic_minor,
          total_allowances_minor = EXCLUDED.total_allowances_minor,
          total_gross_minor = EXCLUDED.total_gross_minor,
          total_employee_deductions_minor = EXCLUDED.total_employee_deductions_minor,
          total_employer_contributions_minor = EXCLUDED.total_employer_contributions_minor,
          total_net_minor = EXCLUDED.total_net_minor,
          validation_warnings_json = EXCLUDED.validation_warnings_json,
          reviewed_by = EXCLUDED.reviewed_by,
          reviewed_at = EXCLUDED.reviewed_at,
          submitted_by = EXCLUDED.submitted_by,
          submitted_at = EXCLUDED.submitted_at,
          approved_by = EXCLUDED.approved_by,
          approved_at = EXCLUDED.approved_at,
          finalized_by = EXCLUDED.finalized_by,
          finalized_by_role = EXCLUDED.finalized_by_role,
          finalized_at = EXCLUDED.finalized_at,
          same_actor_finalized = EXCLUDED.same_actor_finalized,
          payment_authorized_by = EXCLUDED.payment_authorized_by,
          payment_authorized_by_role = EXCLUDED.payment_authorized_by_role,
          payment_authorized_at = EXCLUDED.payment_authorized_at,
          payment_initiated_by = EXCLUDED.payment_initiated_by,
          payment_initiated_at = EXCLUDED.payment_initiated_at,
          rejection_reason = EXCLUDED.rejection_reason,
          version = EXCLUDED.version,
          updated_at = now()`,
        [
          batch.id,
          principal.tenantId,
          batch.schoolId,
          batch.applicationInstanceId,
          batch.periodCode,
          batch.batchNumber,
          batch.title,
          batch.currencyCode,
          batch.governanceModeSnapshot,
          batch.finalizingAuthorityRoleSnapshot,
          batch.status,
          batch.isSupplementary,
          batch.adjustsBatchId,
          batch.selectedPspProvider,
          batch.employeeCount,
          batch.totalBasicMinor,
          batch.totalAllowancesMinor,
          batch.totalGrossMinor,
          batch.totalEmployeeDeductionsMinor,
          batch.totalEmployerContributionsMinor,
          batch.totalNetMinor,
          JSON.stringify(batch.validationWarnings),
          batch.preparedBy,
          batch.preparedByRole,
          batch.reviewedBy,
          batch.reviewedAt,
          batch.submittedBy,
          batch.submittedAt,
          batch.approvedBy,
          batch.approvedAt,
          batch.finalizedBy,
          batch.finalizedByRole,
          batch.finalizedAt,
          batch.sameActorFinalized,
          batch.paymentAuthorizedBy,
          batch.paymentAuthorizedByRole,
          batch.paymentAuthorizedAt,
          batch.paymentInitiatedBy,
          batch.paymentInitiatedAt,
          batch.rejectionReason,
          batch.version
        ]
      );
      return batch;
    });
  }

  async getBatch(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<PayrollBatchRecord | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payroll_batches
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 LIMIT 1`,
        [principal.tenantId, schoolId, batchId]
      );
      return res.rows[0] ? this.mapBatchRow(res.rows[0]) : null;
    });
  }

  async listBatches(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly PayrollBatchRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payroll_batches
         WHERE tenant_id = $1 AND school_id = $2 ORDER BY created_at DESC`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(r => this.mapBatchRow(r));
    });
  }

  async replaceDraftBatchLineItems(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string,
    lineItems: readonly PayrollLineItemRecord[]
  ): Promise<readonly PayrollLineItemRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `DELETE FROM school_payroll.payroll_line_items
         WHERE tenant_id = $1 AND school_id = $2 AND payroll_batch_id = $3`,
        [principal.tenantId, schoolId, batchId]
      );
      for (const item of lineItems) {
        await client.query(
          `INSERT INTO school_payroll.payroll_line_items (
            id, tenant_id, school_id, payroll_batch_id, employee_profile_id, hr_employee_id,
            csuid, staff_number, employee_name, staff_category, employment_status_snapshot,
            basic_salary_minor, allowances_total_minor, additional_earnings_minor, gross_pay_minor,
            paye_tax_minor, pension_employee_minor, pension_employer_minor,
            other_employee_deductions_minor, total_employee_deductions_minor,
            total_employer_contributions_minor, net_pay_minor,
            allowances_breakdown_json, deductions_breakdown_json, validation_warnings_json,
            bank_code_snapshot, bank_name_snapshot, account_name_snapshot, account_number_masked_snapshot
          ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
            $23::jsonb,$24::jsonb,$25::jsonb,$26,$27,$28,$29
          )`,
          [
            item.id,
            principal.tenantId,
            schoolId,
            batchId,
            item.employeeProfileId,
            item.hrEmployeeId,
            item.csuid,
            item.staffNumber,
            item.employeeName,
            item.staffCategory,
            item.employmentStatusSnapshot,
            item.basicSalaryMinor,
            item.allowancesTotalMinor,
            item.additionalEarningsMinor,
            item.grossPayMinor,
            item.payeTaxMinor,
            item.pensionEmployeeMinor,
            item.pensionEmployerMinor,
            item.otherEmployeeDeductionsMinor,
            item.totalEmployeeDeductionsMinor,
            item.totalEmployerContributionsMinor,
            item.netPayMinor,
            JSON.stringify(item.allowancesBreakdown),
            JSON.stringify(item.deductionsBreakdown),
            JSON.stringify(item.validationWarnings),
            item.bankCodeSnapshot,
            item.bankNameSnapshot,
            item.accountNameSnapshot,
            item.accountNumberMaskedSnapshot
          ]
        );
      }
      return lineItems;
    });
  }

  async listBatchLineItems(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollLineItemRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payroll_line_items
         WHERE tenant_id = $1 AND school_id = $2 AND payroll_batch_id = $3
         ORDER BY employee_name ASC`,
        [principal.tenantId, schoolId, batchId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        payrollBatchId: String(r.payroll_batch_id),
        employeeProfileId: String(r.employee_profile_id),
        hrEmployeeId: String(r.hr_employee_id),
        csuid: r.csuid ? String(r.csuid) : null,
        staffNumber: String(r.staff_number),
        employeeName: String(r.employee_name),
        staffCategory: String(r.staff_category) as PayrollLineItemRecord['staffCategory'],
        employmentStatusSnapshot: String(
          r.employment_status_snapshot
        ) as PayrollLineItemRecord['employmentStatusSnapshot'],
        basicSalaryMinor: Number(r.basic_salary_minor),
        allowancesTotalMinor: Number(r.allowances_total_minor),
        additionalEarningsMinor: Number(r.additional_earnings_minor),
        grossPayMinor: Number(r.gross_pay_minor),
        payeTaxMinor: Number(r.paye_tax_minor),
        pensionEmployeeMinor: Number(r.pension_employee_minor),
        pensionEmployerMinor: Number(r.pension_employer_minor),
        otherEmployeeDeductionsMinor: Number(r.other_employee_deductions_minor),
        totalEmployeeDeductionsMinor: Number(r.total_employee_deductions_minor),
        totalEmployerContributionsMinor: Number(r.total_employer_contributions_minor),
        netPayMinor: Number(r.net_pay_minor),
        allowancesBreakdown: Array.isArray(r.allowances_breakdown_json)
          ? (r.allowances_breakdown_json as PayrollLineItemRecord['allowancesBreakdown'])
          : [],
        deductionsBreakdown: Array.isArray(r.deductions_breakdown_json)
          ? (r.deductions_breakdown_json as PayrollLineItemRecord['deductionsBreakdown'])
          : [],
        validationWarnings: Array.isArray(r.validation_warnings_json)
          ? (r.validation_warnings_json as PayrollLineItemRecord['validationWarnings'])
          : [],
        bankCodeSnapshot: r.bank_code_snapshot ? String(r.bank_code_snapshot) : null,
        bankNameSnapshot: r.bank_name_snapshot ? String(r.bank_name_snapshot) : null,
        accountNameSnapshot: r.account_name_snapshot ? String(r.account_name_snapshot) : null,
        accountNumberMaskedSnapshot: r.account_number_masked_snapshot
          ? String(r.account_number_masked_snapshot)
          : null
      }));
    });
  }

  async appendApproval(
    principal: VerifiedTenantPrincipal,
    approval: PayrollApprovalRecord
  ): Promise<PayrollApprovalRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.payroll_approvals (
          id, tenant_id, school_id, payroll_batch_id, action, actor_user_id,
          actor_role, governance_mode, same_actor_finalized, reason, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          approval.id,
          principal.tenantId,
          approval.schoolId,
          approval.payrollBatchId,
          approval.action,
          approval.actorUserId,
          approval.actorRole,
          approval.governanceMode,
          approval.sameActorFinalized,
          approval.reason,
          approval.createdAt
        ]
      );
      return approval;
    });
  }

  async listBatchApprovals(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollApprovalRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payroll_approvals
         WHERE tenant_id = $1 AND school_id = $2 AND payroll_batch_id = $3
         ORDER BY created_at ASC`,
        [principal.tenantId, schoolId, batchId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        payrollBatchId: String(r.payroll_batch_id),
        action: String(r.action) as PayrollApprovalRecord['action'],
        actorUserId: String(r.actor_user_id),
        actorRole: String(r.actor_role),
        governanceMode: String(r.governance_mode) as PayrollApprovalRecord['governanceMode'],
        sameActorFinalized: Boolean(r.same_actor_finalized),
        reason: r.reason ? String(r.reason) : null,
        createdAt: new Date(String(r.created_at)).toISOString()
      }));
    });
  }

  private mapInstructionRow(r: Record<string, unknown>): PayrollPaymentInstructionRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      payrollBatchId: String(r.payroll_batch_id),
      payrollLineItemId: String(r.payroll_line_item_id),
      employeeProfileId: String(r.employee_profile_id),
      idempotencyKey: String(r.idempotency_key),
      pspProvider: String(r.psp_provider) as PayrollPaymentInstructionRecord['pspProvider'],
      disbursementMode: String(
        r.disbursement_mode
      ) as PayrollPaymentInstructionRecord['disbursementMode'],
      amountMinor: Number(r.amount_minor),
      currencyCode: String(r.currency_code),
      status: String(r.status) as PayrollPaymentInstructionRecord['status'],
      providerReference: r.provider_reference ? String(r.provider_reference) : null,
      providerTransferCode: r.provider_transfer_code ? String(r.provider_transfer_code) : null,
      providerStatusRaw: r.provider_status_raw ? String(r.provider_status_raw) : null,
      providerVerified: Boolean(r.provider_verified),
      verificationCheckedAt: r.verification_checked_at
        ? new Date(String(r.verification_checked_at)).toISOString()
        : null,
      attemptCount: Number(r.attempt_count),
      parentInstructionId: r.parent_instruction_id ? String(r.parent_instruction_id) : null,
      authorizedBy: r.authorized_by ? String(r.authorized_by) : null,
      initiatedBy: r.initiated_by ? String(r.initiated_by) : null,
      initiatedAt: r.initiated_at ? new Date(String(r.initiated_at)).toISOString() : null,
      settledAt: r.settled_at ? new Date(String(r.settled_at)).toISOString() : null,
      failureCode: r.failure_code ? String(r.failure_code) : null,
      failureReason: r.failure_reason ? String(r.failure_reason) : null,
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async createPaymentInstruction(
    principal: VerifiedTenantPrincipal,
    instruction: PayrollPaymentInstructionRecord
  ): Promise<PayrollPaymentInstructionRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.payment_instructions (
          id, tenant_id, school_id, payroll_batch_id, payroll_line_item_id, employee_profile_id,
          idempotency_key, psp_provider, disbursement_mode, amount_minor, currency_code,
          status, provider_reference, provider_transfer_code, provider_status_raw,
          provider_verified, verification_checked_at, attempt_count, parent_instruction_id,
          authorized_by, initiated_by, initiated_at, settled_at, failure_code, failure_reason
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25
        )`,
        [
          instruction.id,
          principal.tenantId,
          instruction.schoolId,
          instruction.payrollBatchId,
          instruction.payrollLineItemId,
          instruction.employeeProfileId,
          instruction.idempotencyKey,
          instruction.pspProvider,
          instruction.disbursementMode,
          instruction.amountMinor,
          instruction.currencyCode,
          instruction.status,
          instruction.providerReference,
          instruction.providerTransferCode,
          instruction.providerStatusRaw,
          instruction.providerVerified,
          instruction.verificationCheckedAt,
          instruction.attemptCount,
          instruction.parentInstructionId,
          instruction.authorizedBy,
          instruction.initiatedBy,
          instruction.initiatedAt,
          instruction.settledAt,
          instruction.failureCode,
          instruction.failureReason
        ]
      );
      return instruction;
    });
  }

  async updatePaymentInstruction(
    principal: VerifiedTenantPrincipal,
    instruction: PayrollPaymentInstructionRecord
  ): Promise<PayrollPaymentInstructionRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `UPDATE school_payroll.payment_instructions SET
          status = $3,
          provider_reference = $4,
          provider_transfer_code = $5,
          provider_status_raw = $6,
          provider_verified = $7,
          verification_checked_at = $8,
          attempt_count = $9,
          initiated_by = $10,
          initiated_at = $11,
          settled_at = $12,
          failure_code = $13,
          failure_reason = $14,
          updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [
          principal.tenantId,
          instruction.id,
          instruction.status,
          instruction.providerReference,
          instruction.providerTransferCode,
          instruction.providerStatusRaw,
          instruction.providerVerified,
          instruction.verificationCheckedAt,
          instruction.attemptCount,
          instruction.initiatedBy,
          instruction.initiatedAt,
          instruction.settledAt,
          instruction.failureCode,
          instruction.failureReason
        ]
      );
      return instruction;
    });
  }

  async getPaymentInstruction(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    instructionId: string
  ): Promise<PayrollPaymentInstructionRecord | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payment_instructions
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 LIMIT 1`,
        [principal.tenantId, schoolId, instructionId]
      );
      return res.rows[0] ? this.mapInstructionRow(res.rows[0]) : null;
    });
  }

  async findPaymentInstructionByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    idempotencyKey: string
  ): Promise<PayrollPaymentInstructionRecord | null> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payment_instructions
         WHERE tenant_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [principal.tenantId, idempotencyKey]
      );
      return res.rows[0] ? this.mapInstructionRow(res.rows[0]) : null;
    });
  }

  async listBatchPaymentInstructions(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPaymentInstructionRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payment_instructions
         WHERE tenant_id = $1 AND school_id = $2 AND payroll_batch_id = $3
         ORDER BY created_at ASC`,
        [principal.tenantId, schoolId, batchId]
      );
      return res.rows.map(r => this.mapInstructionRow(r));
    });
  }

  async appendReconciliation(
    principal: VerifiedTenantPrincipal,
    record: PayrollPaymentReconciliationRecord
  ): Promise<PayrollPaymentReconciliationRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.payment_reconciliations (
          id, tenant_id, school_id, payroll_batch_id, payment_instruction_id,
          psp_provider, expected_amount_minor, verified_provider_amount_minor,
          provider_reference, provider_status, reconciliation_status, notes,
          reconciled_by, reconciled_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          record.id,
          principal.tenantId,
          record.schoolId,
          record.payrollBatchId,
          record.paymentInstructionId,
          record.pspProvider,
          record.expectedAmountMinor,
          record.verifiedProviderAmountMinor,
          record.providerReference,
          record.providerStatus,
          record.reconciliationStatus,
          record.notes,
          record.reconciledBy,
          record.reconciledAt
        ]
      );
      return record;
    });
  }

  async listBatchReconciliations(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPaymentReconciliationRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payment_reconciliations
         WHERE tenant_id = $1 AND school_id = $2 AND payroll_batch_id = $3
         ORDER BY reconciled_at DESC`,
        [principal.tenantId, schoolId, batchId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        payrollBatchId: String(r.payroll_batch_id),
        paymentInstructionId: String(r.payment_instruction_id),
        pspProvider: String(r.psp_provider) as PayrollPaymentReconciliationRecord['pspProvider'],
        expectedAmountMinor: Number(r.expected_amount_minor),
        verifiedProviderAmountMinor:
          r.verified_provider_amount_minor !== null ? Number(r.verified_provider_amount_minor) : null,
        providerReference: r.provider_reference ? String(r.provider_reference) : null,
        providerStatus: String(r.provider_status),
        reconciliationStatus: String(
          r.reconciliation_status
        ) as PayrollPaymentReconciliationRecord['reconciliationStatus'],
        notes: r.notes ? String(r.notes) : null,
        reconciledBy: String(r.reconciled_by),
        reconciledAt: new Date(String(r.reconciled_at)).toISOString()
      }));
    });
  }

  private mapPayslipRow(r: Record<string, unknown>): PayrollPayslipRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      payrollBatchId: String(r.payroll_batch_id),
      payrollLineItemId: String(r.payroll_line_item_id),
      employeeProfileId: String(r.employee_profile_id),
      hrEmployeeId: String(r.hr_employee_id),
      csuid: r.csuid ? String(r.csuid) : null,
      userId: r.user_id ? String(r.user_id) : null,
      periodCode: String(r.period_code),
      payslipNumber: String(r.payslip_number),
      currencyCode: String(r.currency_code),
      basicSalaryMinor: Number(r.basic_salary_minor),
      allowancesTotalMinor: Number(r.allowances_total_minor),
      additionalEarningsMinor: Number(r.additional_earnings_minor),
      grossPayMinor: Number(r.gross_pay_minor),
      totalEmployeeDeductionsMinor: Number(r.total_employee_deductions_minor),
      totalEmployerContributionsMinor: Number(r.total_employer_contributions_minor),
      netPayMinor: Number(r.net_pay_minor),
      allowancesBreakdown: Array.isArray(r.allowances_breakdown_json)
        ? (r.allowances_breakdown_json as PayrollPayslipRecord['allowancesBreakdown'])
        : [],
      deductionsBreakdown: Array.isArray(r.deductions_breakdown_json)
        ? (r.deductions_breakdown_json as PayrollPayslipRecord['deductionsBreakdown'])
        : [],
      paymentStatus: String(r.payment_status) as PayrollPayslipRecord['paymentStatus'],
      verifiedPaymentReference: r.verified_payment_reference
        ? String(r.verified_payment_reference)
        : null,
      paidAt: r.paid_at ? new Date(String(r.paid_at)).toISOString() : null,
      issuedAt: new Date(String(r.issued_at)).toISOString()
    };
  }

  async upsertPayslip(
    principal: VerifiedTenantPrincipal,
    payslip: PayrollPayslipRecord
  ): Promise<PayrollPayslipRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.payslips (
          id, tenant_id, school_id, payroll_batch_id, payroll_line_item_id,
          employee_profile_id, hr_employee_id, csuid, user_id, period_code, payslip_number,
          currency_code, basic_salary_minor, allowances_total_minor, additional_earnings_minor,
          gross_pay_minor, total_employee_deductions_minor, total_employer_contributions_minor,
          net_pay_minor, allowances_breakdown_json, deductions_breakdown_json,
          payment_status, verified_payment_reference, paid_at, issued_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
          $20::jsonb,$21::jsonb,$22,$23,$24,$25,now()
        )
        ON CONFLICT (tenant_id, payroll_line_item_id) DO UPDATE SET
          payment_status = EXCLUDED.payment_status,
          verified_payment_reference = EXCLUDED.verified_payment_reference,
          paid_at = EXCLUDED.paid_at,
          updated_at = now()`,
        [
          payslip.id,
          principal.tenantId,
          payslip.schoolId,
          payslip.payrollBatchId,
          payslip.payrollLineItemId,
          payslip.employeeProfileId,
          payslip.hrEmployeeId,
          payslip.csuid,
          payslip.userId,
          payslip.periodCode,
          payslip.payslipNumber,
          payslip.currencyCode,
          payslip.basicSalaryMinor,
          payslip.allowancesTotalMinor,
          payslip.additionalEarningsMinor,
          payslip.grossPayMinor,
          payslip.totalEmployeeDeductionsMinor,
          payslip.totalEmployerContributionsMinor,
          payslip.netPayMinor,
          JSON.stringify(payslip.allowancesBreakdown),
          JSON.stringify(payslip.deductionsBreakdown),
          payslip.paymentStatus,
          payslip.verifiedPaymentReference,
          payslip.paidAt,
          payslip.issuedAt
        ]
      );
      return payslip;
    });
  }

  async listEmployeePayslips(
    principal: VerifiedTenantPrincipal,
    filter: {
      readonly schoolId?: string;
      readonly csuid?: string | null;
      readonly userId?: string | null;
      readonly hrEmployeeId?: string | null;
    }
  ): Promise<readonly PayrollPayslipRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payslips
         WHERE tenant_id = $1
           AND ($2::uuid IS NULL OR school_id = $2::uuid)
           AND (
             ($3::text IS NOT NULL AND csuid = $3::text)
             OR ($4::uuid IS NOT NULL AND user_id = $4::uuid)
             OR ($5::uuid IS NOT NULL AND hr_employee_id = $5::uuid)
           )
         ORDER BY period_code DESC, issued_at DESC`,
        [
          principal.tenantId,
          filter.schoolId ?? null,
          filter.csuid ?? null,
          filter.userId ?? null,
          filter.hrEmployeeId ?? null
        ]
      );
      return res.rows.map(r => this.mapPayslipRow(r));
    });
  }

  async listBatchPayslips(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<readonly PayrollPayslipRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.payslips
         WHERE tenant_id = $1 AND school_id = $2 AND payroll_batch_id = $3`,
        [principal.tenantId, schoolId, batchId]
      );
      return res.rows.map(r => this.mapPayslipRow(r));
    });
  }

  async upsertF20AccountingEvent(
    principal: VerifiedTenantPrincipal,
    event: PayrollF20AccountingEventRecord
  ): Promise<PayrollF20AccountingEventRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.f20_accounting_events (
          id, tenant_id, school_id, payroll_batch_id, event_type, idempotency_key,
          amount_minor, currency_code, status, f20_journal_entry_id, retry_count,
          last_error, posted_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
        ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET
          status = EXCLUDED.status,
          f20_journal_entry_id = COALESCE(EXCLUDED.f20_journal_entry_id, school_payroll.f20_accounting_events.f20_journal_entry_id),
          retry_count = EXCLUDED.retry_count,
          last_error = EXCLUDED.last_error,
          posted_at = COALESCE(EXCLUDED.posted_at, school_payroll.f20_accounting_events.posted_at),
          updated_at = now()`,
        [
          event.id,
          principal.tenantId,
          event.schoolId,
          event.payrollBatchId,
          event.eventType,
          event.idempotencyKey,
          event.amountMinor,
          event.currencyCode,
          event.status,
          event.f20JournalEntryId,
          event.retryCount,
          event.lastError,
          event.postedAt
        ]
      );
      return event;
    });
  }

  async listF20AccountingEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId?: string
  ): Promise<readonly PayrollF20AccountingEventRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        batchId
          ? `SELECT * FROM school_payroll.f20_accounting_events
             WHERE tenant_id = $1 AND school_id = $2 AND payroll_batch_id = $3 ORDER BY created_at DESC`
          : `SELECT * FROM school_payroll.f20_accounting_events
             WHERE tenant_id = $1 AND school_id = $2 ORDER BY created_at DESC`,
        batchId ? [principal.tenantId, schoolId, batchId] : [principal.tenantId, schoolId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        payrollBatchId: String(r.payroll_batch_id),
        eventType: String(r.event_type) as PayrollF20AccountingEventRecord['eventType'],
        idempotencyKey: String(r.idempotency_key),
        amountMinor: Number(r.amount_minor),
        currencyCode: String(r.currency_code),
        status: String(r.status) as PayrollF20AccountingEventRecord['status'],
        f20JournalEntryId: r.f20_journal_entry_id ? String(r.f20_journal_entry_id) : null,
        retryCount: Number(r.retry_count),
        lastError: r.last_error ? String(r.last_error) : null,
        postedAt: r.posted_at ? new Date(String(r.posted_at)).toISOString() : null,
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString()
      }));
    });
  }

  async appendAuditEvent(
    principal: VerifiedTenantPrincipal,
    event: PayrollAuditEventRecord
  ): Promise<PayrollAuditEventRecord> {
    return withTenantTransaction(this.pool, principal, async client => {
      await client.query(
        `INSERT INTO school_payroll.audit_events (
          id, tenant_id, school_id, actor_user_id, actor_role, action,
          target_type, target_id, details_json, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
        [
          event.id,
          principal.tenantId,
          event.schoolId,
          event.actorUserId,
          event.actorRole,
          event.action,
          event.targetType,
          event.targetId,
          JSON.stringify(event.details),
          event.createdAt
        ]
      );
      return event;
    });
  }

  async listAuditEvents(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<readonly PayrollAuditEventRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_payroll.audit_events
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY created_at DESC LIMIT $3`,
        [principal.tenantId, schoolId, Math.max(1, Math.min(limit, 500))]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
        actorRole: r.actor_role ? String(r.actor_role) : null,
        action: String(r.action),
        targetType: String(r.target_type),
        targetId: String(r.target_id),
        details: (r.details_json as Record<string, unknown>) ?? {},
        createdAt: new Date(String(r.created_at)).toISOString()
      }));
    });
  }
}

export function newPayrollUuid(): string {
  return crypto.randomUUID();
}
