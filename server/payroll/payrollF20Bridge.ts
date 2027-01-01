/**
 * F21 -> F20 School Finance Accounting Integration Bridge
 *
 * CRITICAL INVARIANTS:
 *   1. Integrates payroll expenditure into the authoritative F20 General Ledger
 *      (`school_finance.journal_entries` / `journal_lines`).
 *   2. NEVER creates a second general ledger and NEVER revives legacy F11.
 *   3. Every posting uses a deterministic idempotency key so retries never create
 *      duplicate journal entries.
 *   4. If F20 is not provisioned or temporarily unavailable, F21 preserves finalized
 *      payroll and records a durable retryable outbox event (`f20_unavailable` or
 *      `failed_retryable`) that can be posted cleanly once F20 becomes available.
 */

import type {
  PayrollBatchRecord,
  PayrollF20AccountingEventRecord,
  PayrollPaymentInstructionRecord
} from '../../packages/shared-types/src/staffPayroll';

export interface F20JournalLineInput {
  readonly accountCode: string;
  readonly debitMinor: number;
  readonly creditMinor: number;
  readonly description: string;
}

export interface F20JournalPostRequest {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly idempotencyKey: string;
  readonly sourceType: 'payroll';
  readonly sourceReferenceId: string;
  readonly entryDate: string;
  readonly description: string;
  readonly currencyCode: string;
  readonly postedBy: string;
  readonly lines: readonly F20JournalLineInput[];
}

export interface F20AccountingPort {
  isAvailableForSchool(tenantId: string, schoolId: string): Promise<boolean>;
  postIdempotentJournalEntry(request: F20JournalPostRequest): Promise<{ readonly journalEntryId: string }>;
}

/**
 * Standard F20 Chart of Accounts codes (defined in server/schoolFinance/accountingService.ts):
 *   - 5000: Staff Salaries & Payroll Expense (Expense)
 *   - 2000: Accounts Payable & Payroll Deductions (Liability — PAYE, Pension, Voluntary Deductions)
 *   - 2100: Salaries & Wages Payable (Liability — Net Salaries Payable to Staff)
 *   - 1000: School Operating Bank Account / 1010: PSP Payment Clearing Account (Asset)
 */
export const F20_PAYROLL_ACCOUNT_CODES = Object.freeze({
  payrollExpense: '5000',
  payrollDeductionsPayable: '2000',
  salariesWagesPayable: '2100',
  pspClearingAccount: '1010',
  operatingBankAccount: '1000'
});

export function buildPayrollAccrualJournalLines(batch: PayrollBatchRecord): readonly F20JournalLineInput[] {
  const totalEmployerCostMinor =
    batch.totalGrossMinor + batch.totalEmployerContributionsMinor;
  const totalPayablesDeductionsMinor =
    batch.totalEmployeeDeductionsMinor + batch.totalEmployerContributionsMinor;
  const netSalariesPayableMinor = batch.totalNetMinor;

  const lines: F20JournalLineInput[] = [];
  if (batch.totalBasicMinor > 0) {
    lines.push({
      accountCode: F20_PAYROLL_ACCOUNT_CODES.payrollExpense,
      debitMinor: batch.totalBasicMinor,
      creditMinor: 0,
      description: `Basic salaries expense (${batch.periodCode} ${batch.batchNumber})`
    });
  }
  if (batch.totalAllowancesMinor > 0) {
    lines.push({
      accountCode: F20_PAYROLL_ACCOUNT_CODES.payrollExpense,
      debitMinor: batch.totalAllowancesMinor,
      creditMinor: 0,
      description: `Staff allowances & additional earnings (${batch.periodCode} ${batch.batchNumber})`
    });
  }
  const grossResidualMinor =
    batch.totalGrossMinor - batch.totalBasicMinor - batch.totalAllowancesMinor;
  if (grossResidualMinor > 0) {
    lines.push({
      accountCode: F20_PAYROLL_ACCOUNT_CODES.payrollExpense,
      debitMinor: grossResidualMinor,
      creditMinor: 0,
      description: `Additional payroll earnings (${batch.periodCode} ${batch.batchNumber})`
    });
  }
  if (batch.totalEmployerContributionsMinor > 0) {
    lines.push({
      accountCode: F20_PAYROLL_ACCOUNT_CODES.payrollExpense,
      debitMinor: batch.totalEmployerContributionsMinor,
      creditMinor: 0,
      description: `Employer statutory pension contributions (${batch.periodCode} ${batch.batchNumber})`
    });
  }
  if (totalPayablesDeductionsMinor > 0) {
    lines.push({
      accountCode: F20_PAYROLL_ACCOUNT_CODES.payrollDeductionsPayable,
      debitMinor: 0,
      creditMinor: totalPayablesDeductionsMinor,
      description: `Employee PAYE, pension, and employer statutory deductions payable (${batch.periodCode})`
    });
  }
  if (netSalariesPayableMinor > 0) {
    lines.push({
      accountCode: F20_PAYROLL_ACCOUNT_CODES.salariesWagesPayable,
      debitMinor: 0,
      creditMinor: netSalariesPayableMinor,
      description: `Net salaries payable to staff (${batch.periodCode} ${batch.batchNumber})`
    });
  }

  // Assert balanced double-entry invariant strictly before leaving F21
  const totalDebits = lines.reduce((sum, l) => sum + l.debitMinor, 0);
  const totalCredits = lines.reduce((sum, l) => sum + l.creditMinor, 0);
  if (totalDebits !== totalCredits || totalDebits !== totalEmployerCostMinor) {
    throw new Error(
      `F21_F20_UNBALANCED_ACCRUAL: Debits (${totalDebits}) must equal Credits (${totalCredits}) and total employer cost (${totalEmployerCostMinor}).`
    );
  }
  return lines;
}

export function buildSalaryDisbursementJournalLines(
  batch: PayrollBatchRecord,
  instruction: PayrollPaymentInstructionRecord
): readonly F20JournalLineInput[] {
  return [
    {
      accountCode: F20_PAYROLL_ACCOUNT_CODES.salariesWagesPayable,
      debitMinor: instruction.amountMinor,
      creditMinor: 0,
      description: `Clear net salary payable via ${instruction.pspProvider} (${batch.periodCode}, ref ${instruction.providerReference ?? instruction.idempotencyKey})`
    },
    {
      accountCode: F20_PAYROLL_ACCOUNT_CODES.pspClearingAccount,
      debitMinor: 0,
      creditMinor: instruction.amountMinor,
      description: `Verified salary disbursement via ${instruction.pspProvider} (${batch.batchNumber})`
    }
  ];
}

export function buildPayrollReversalJournalLines(
  batch: PayrollBatchRecord,
  reason: string
): readonly F20JournalLineInput[] {
  const original = buildPayrollAccrualJournalLines(batch);
  return original.map(line => ({
    accountCode: line.accountCode,
    debitMinor: line.creditMinor,
    creditMinor: line.debitMinor,
    description: `REVERSAL (${reason}): ${line.description}`
  }));
}

export interface F20DispatchResult {
  readonly status: PayrollF20AccountingEventRecord['status'];
  readonly f20JournalEntryId: string | null;
  readonly lastError: string | null;
  readonly postedAt: string | null;
}

export async function dispatchToF20Accounting(
  port: F20AccountingPort | null,
  request: F20JournalPostRequest
): Promise<F20DispatchResult> {
  if (!port) {
    return {
      status: 'f20_unavailable',
      f20JournalEntryId: null,
      lastError: 'F20 School Finance is not provisioned for this school instance; event preserved for later posting.',
      postedAt: null
    };
  }
  try {
    const available = await port.isAvailableForSchool(request.tenantId, request.schoolId);
    if (!available) {
      return {
        status: 'f20_unavailable',
        f20JournalEntryId: null,
        lastError: 'F20 School Finance is currently unavailable for this school; event preserved for idempotent retry.',
        postedAt: null
      };
    }
    const { journalEntryId } = await port.postIdempotentJournalEntry(request);
    return {
      status: 'posted',
      f20JournalEntryId: journalEntryId,
      lastError: null,
      postedAt: new Date().toISOString()
    };
  } catch (err) {
    return {
      status: 'failed_retryable',
      f20JournalEntryId: null,
      lastError: err instanceof Error ? err.message : 'F20 posting failed; preserved for retry.',
      postedAt: null
    };
  }
}
