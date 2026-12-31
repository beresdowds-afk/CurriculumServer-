import { randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export type NormalBalance = 'debit' | 'credit';
export type JournalSourceType =
  | 'manual'
  | 'tuition_invoice'
  | 'payment_receipt'
  | 'expense'
  | 'payroll'
  | 'disbursement'
  | 'reversal';

export class SchoolFinanceAccountingError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'SchoolFinanceAccountingError';
  }
}

export interface ChartOfAccountRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  accountCode: string;
  accountName: string;
  accountType: AccountType;
  normalBalance: NormalBalance;
  currency: string;
  active: boolean;
  createdAt: string;
}

export interface JournalLineInput {
  accountId: string;
  debitMinor: number;
  creditMinor: number;
  memo?: string;
}

export interface JournalEntryRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  journalNumber: string;
  entryDate: string;
  description: string;
  sourceType: JournalSourceType;
  sourceReferenceId?: string | null;
  reversesJournalId?: string | null;
  totalDebitMinor: number;
  totalCreditMinor: number;
  currency: string;
  postedBy: string;
  postedAt: string;
  lines: Array<{
    id: string;
    accountId: string;
    debitMinor: number;
    creditMinor: number;
    memo?: string | null;
  }>;
}

export interface ExpenseRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  expenseNumber: string;
  category: string;
  vendorName: string;
  description: string;
  amountMinor: number;
  currency: string;
  expenseAccountId: string;
  paymentAccountId: string;
  voucherStorageObjectId?: string | null;
  status: 'pending_approval' | 'approved' | 'rejected' | 'posted';
  requestedBy: string;
  approvedBy?: string | null;
  approvedAt?: string | null;
  journalEntryId?: string | null;
  createdAt: string;
}

export interface PayrollRunRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  payPeriod: string;
  currency: string;
  staffCount: number;
  totalGrossMinor: number;
  totalDeductionsMinor: number;
  totalNetMinor: number;
  lineItems: Array<{ staffId: string; staffName: string; grossMinor: number; deductionsMinor: number; netMinor: number }>;
  status: 'draft' | 'pending_proprietor_approval' | 'approved' | 'posted' | 'rejected';
  preparedBy: string;
  approvedBy?: string | null;
  approvedAt?: string | null;
  journalEntryId?: string | null;
  createdAt: string;
}

export interface DisbursementRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  disbursementType: 'payroll' | 'vendor_expense' | 'refund' | 'petty_cash';
  referenceId: string;
  beneficiaryName: string;
  amountMinor: number;
  currency: string;
  status: 'pending_authorization' | 'authorized' | 'executed' | 'rejected';
  requestedBy: string;
  authorizedBy?: string | null;
  authorizedAt?: string | null;
  providerPayoutReference?: string | null;
  createdAt: string;
}

export const DEFAULT_SCHOOL_CHART_OF_ACCOUNTS: ReadonlyArray<{
  accountCode: string;
  accountName: string;
  accountType: AccountType;
  normalBalance: NormalBalance;
}> = [
  { accountCode: '1000', accountName: 'School Operating Bank Account', accountType: 'asset', normalBalance: 'debit' },
  { accountCode: '1010', accountName: 'PSP Payment Clearing Account', accountType: 'asset', normalBalance: 'debit' },
  { accountCode: '1100', accountName: 'Tuition & Fees Receivable', accountType: 'asset', normalBalance: 'debit' },
  { accountCode: '2000', accountName: 'Accounts Payable & Payroll Deductions', accountType: 'liability', normalBalance: 'credit' },
  { accountCode: '2100', accountName: 'Salaries & Wages Payable', accountType: 'liability', normalBalance: 'credit' },
  { accountCode: '2150', accountName: 'Split Beneficiary Payable Clearing', accountType: 'liability', normalBalance: 'credit' },
  { accountCode: '2200', accountName: 'Deferred Tuition Revenue', accountType: 'liability', normalBalance: 'credit' },
  { accountCode: '3000', accountName: 'School Accumulated Surplus / Equity', accountType: 'equity', normalBalance: 'credit' },
  { accountCode: '4000', accountName: 'Tuition & Academic Fees Revenue', accountType: 'revenue', normalBalance: 'credit' },
  { accountCode: '4100', accountName: 'Boarding & Ancillary Fees Revenue', accountType: 'revenue', normalBalance: 'credit' },
  { accountCode: '5000', accountName: 'Staff Salaries & Payroll Expense', accountType: 'expense', normalBalance: 'debit' },
  { accountCode: '5100', accountName: 'Facilities, Utilities & Operations Expense', accountType: 'expense', normalBalance: 'debit' },
  { accountCode: '5200', accountName: 'Learning Materials & Academic Supplies Expense', accountType: 'expense', normalBalance: 'debit' }
];

function expectedNormalBalance(type: AccountType): NormalBalance {
  return type === 'asset' || type === 'expense' ? 'debit' : 'credit';
}

function mapAccount(row: Record<string, unknown>): ChartOfAccountRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    accountCode: String(row.account_code),
    accountName: String(row.account_name),
    accountType: String(row.account_type) as ChartOfAccountRecord['accountType'],
    normalBalance: String(row.normal_balance) as ChartOfAccountRecord['normalBalance'],
    currency: String(row.currency),
    active: Boolean(row.active),
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

function mapExpense(row: Record<string, unknown>): ExpenseRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    expenseNumber: String(row.expense_number),
    category: String(row.category),
    vendorName: String(row.vendor_name),
    description: String(row.description),
    amountMinor: Number(row.amount_minor),
    currency: String(row.currency),
    expenseAccountId: String(row.expense_account_id),
    paymentAccountId: String(row.payment_account_id),
    voucherStorageObjectId: row.voucher_storage_object_id != null ? String(row.voucher_storage_object_id) : null,
    status: String(row.status) as ExpenseRecord['status'],
    requestedBy: String(row.requested_by),
    approvedBy: row.approved_by != null ? String(row.approved_by) : null,
    approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
    journalEntryId: row.journal_entry_id != null ? String(row.journal_entry_id) : null,
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

function mapPayroll(row: Record<string, unknown>): PayrollRunRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    payPeriod: String(row.pay_period),
    currency: String(row.currency),
    staffCount: Number(row.staff_count),
    totalGrossMinor: Number(row.total_gross_minor),
    totalDeductionsMinor: Number(row.total_deductions_minor),
    totalNetMinor: Number(row.total_net_minor),
    lineItems: Array.isArray(row.line_items) ? (row.line_items as PayrollRunRecord['lineItems']) : [],
    status: String(row.status) as PayrollRunRecord['status'],
    preparedBy: String(row.prepared_by),
    approvedBy: row.approved_by != null ? String(row.approved_by) : null,
    approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
    journalEntryId: row.journal_entry_id != null ? String(row.journal_entry_id) : null,
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

function mapDisbursement(row: Record<string, unknown>): DisbursementRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    disbursementType: String(row.disbursement_type) as DisbursementRecord['disbursementType'],
    referenceId: String(row.reference_id),
    beneficiaryName: String(row.beneficiary_name),
    amountMinor: Number(row.amount_minor),
    currency: String(row.currency),
    status: String(row.status) as DisbursementRecord['status'],
    requestedBy: String(row.requested_by),
    authorizedBy: row.authorized_by != null ? String(row.authorized_by) : null,
    authorizedAt: row.authorized_at ? new Date(String(row.authorized_at)).toISOString() : null,
    providerPayoutReference: row.provider_payout_reference != null ? String(row.provider_payout_reference) : null,
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

async function postBalancedJournalInClient(
  client: DatabaseClient,
  tenantId: string,
  actorUserId: string,
  input: {
    schoolId: string;
    entryDate?: string;
    description: string;
    sourceType: JournalSourceType;
    sourceReferenceId?: string | null;
    reversesJournalId?: string | null;
    currency?: string;
    lines: JournalLineInput[];
  }
): Promise<JournalEntryRecord> {
  if (!UUID_RE.test(input.schoolId)) {
    throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
  }
  if (!input.description.trim()) {
    throw new SchoolFinanceAccountingError('DESCRIPTION_REQUIRED', 'Journal entry description is required.', 400);
  }
  if (!Array.isArray(input.lines) || input.lines.length < 2) {
    throw new SchoolFinanceAccountingError('INSUFFICIENT_JOURNAL_LINES', 'Double-entry journals require at least two lines.', 400);
  }

  let totalDebit = 0;
  let totalCredit = 0;
  for (const line of input.lines) {
    if (!UUID_RE.test(line.accountId)) {
      throw new SchoolFinanceAccountingError('INVALID_ACCOUNT_ID', 'Every journal line must reference a valid accountId UUID.', 400);
    }
    const debit = Number(line.debitMinor || 0);
    const credit = Number(line.creditMinor || 0);
    if (!Number.isSafeInteger(debit) || !Number.isSafeInteger(credit) || debit < 0 || credit < 0) {
      throw new SchoolFinanceAccountingError('INVALID_AMOUNT', 'Journal amounts must be non-negative integer minor units.', 400);
    }
    if ((debit > 0 && credit > 0) || (debit === 0 && credit === 0)) {
      throw new SchoolFinanceAccountingError('INVALID_JOURNAL_LINE', 'Each journal line must have either a positive debit or a positive credit, never both or neither.', 400);
    }
    totalDebit += debit;
    totalCredit += credit;
  }

  if (totalDebit <= 0 || totalDebit !== totalCredit) {
    throw new SchoolFinanceAccountingError(
      'UNBALANCED_JOURNAL_ENTRY',
      `Double-entry invariant violated: total debits (${totalDebit}) must equal total credits (${totalCredit}).`,
      422,
      { totalDebitMinor: totalDebit, totalCreditMinor: totalCredit }
    );
  }

  const journalNumber = `JRN-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 6).toUpperCase()}`;
  const currency = (input.currency || 'NGN').trim().toUpperCase();
  const entryDate = input.entryDate && /^\d{4}-\d{2}-\d{2}$/.test(input.entryDate)
    ? input.entryDate
    : new Date().toISOString().slice(0, 10);

  const headerRes = await client.query(
    `INSERT INTO school_finance.journal_entries (
       tenant_id, school_id, journal_number, entry_date, description,
       source_type, source_reference_id, reverses_journal_id,
       total_debit_minor, total_credit_minor, currency, posted_by
     ) VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      tenantId,
      input.schoolId,
      journalNumber,
      entryDate,
      input.description.trim(),
      input.sourceType,
      input.sourceReferenceId ?? null,
      input.reversesJournalId ?? null,
      totalDebit,
      totalCredit,
      currency,
      actorUserId
    ]
  );
  const header = headerRes.rows[0];

  const insertedLines: JournalEntryRecord['lines'] = [];
  for (const line of input.lines) {
    const lineRes = await client.query(
      `INSERT INTO school_finance.journal_lines (
         tenant_id, school_id, journal_entry_id, account_id, debit_minor, credit_minor, memo
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, account_id, debit_minor, credit_minor, memo`,
      [
        tenantId,
        input.schoolId,
        header.id,
        line.accountId,
        Number(line.debitMinor || 0),
        Number(line.creditMinor || 0),
        line.memo?.trim() ?? null
      ]
    );
    const row = lineRes.rows[0];
    insertedLines.push({
      id: row.id,
      accountId: row.account_id,
      debitMinor: Number(row.debit_minor),
      creditMinor: Number(row.credit_minor),
      memo: row.memo ?? null
    });
  }

  return {
    id: header.id,
    tenantId: header.tenant_id,
    schoolId: header.school_id,
    journalNumber: header.journal_number,
    entryDate: String(header.entry_date).slice(0, 10),
    description: header.description,
    sourceType: header.source_type,
    sourceReferenceId: header.source_reference_id ?? null,
    reversesJournalId: header.reverses_journal_id ?? null,
    totalDebitMinor: Number(header.total_debit_minor),
    totalCreditMinor: Number(header.total_credit_minor),
    currency: header.currency,
    postedBy: header.posted_by,
    postedAt: new Date(header.posted_at).toISOString(),
    lines: insertedLines
  };
}

export const SYSTEM_FINANCE_CONSOLIDATION_ACTOR_ID = '00000000-0000-4000-8000-000000000001';

export type BursarySubledgerSourceType =
  | 'invoice_issued'
  | 'payment_settled'
  | 'split_allocated'
  | 'refund_issued'
  | 'fee_adjustment'
  | 'reconciliation_adjustment';

export function mapBursarySourceTypeToGlSourceType(sourceType: string): JournalSourceType {
  switch (sourceType) {
    case 'invoice_issued':
    case 'fee_adjustment':
      return 'tuition_invoice';
    case 'payment_settled':
    case 'split_allocated':
      return 'payment_receipt';
    case 'refund_issued':
      return 'reversal';
    default:
      return 'manual';
  }
}

export function mapSubledgerAccountToGlSpec(
  subledgerAccountCode: string,
  subledgerAccountName: string
): {
  accountCode: string;
  accountName: string;
  accountType: AccountType;
  normalBalance: NormalBalance;
} {
  const upper = subledgerAccountCode.trim().toUpperCase();
  if (upper.startsWith('1010')) {
    return { accountCode: '1010', accountName: 'PSP Payment Clearing Account', accountType: 'asset', normalBalance: 'debit' };
  }
  if (upper.startsWith('1100')) {
    return { accountCode: '1100', accountName: 'Tuition & Fees Receivable', accountType: 'asset', normalBalance: 'debit' };
  }
  if (upper.startsWith('2100-SPLIT') || upper.startsWith('2150')) {
    return { accountCode: '2150', accountName: 'Split Beneficiary Payable Clearing', accountType: 'liability', normalBalance: 'credit' };
  }
  if (upper.startsWith('2200')) {
    return { accountCode: '2200', accountName: 'Deferred Tuition Revenue', accountType: 'liability', normalBalance: 'credit' };
  }
  if (upper.startsWith('4000')) {
    return { accountCode: '4000', accountName: 'Tuition & School Fees Revenue', accountType: 'revenue', normalBalance: 'credit' };
  }
  if (upper.startsWith('4100')) {
    return { accountCode: '4100', accountName: 'Boarding, Transport & Ancillary Revenue', accountType: 'revenue', normalBalance: 'credit' };
  }
  const normalizedCode = upper.replace(/[^A-Z0-9-]/g, '').slice(0, 20) || '1000';
  const accountType: AccountType =
    normalizedCode.startsWith('1') ? 'asset' :
    normalizedCode.startsWith('2') ? 'liability' :
    normalizedCode.startsWith('3') ? 'equity' :
    normalizedCode.startsWith('4') ? 'revenue' :
    'expense';
  return {
    accountCode: normalizedCode,
    accountName: subledgerAccountName.trim() || `School Account ${normalizedCode}`,
    accountType,
    normalBalance: expectedNormalBalance(accountType)
  };
}

/**
 * Atomically consolidates a balanced bursary subledger journal (from
 * `school_finance.ledger_journals` / `ledger_entries`, Migration 045) into the
 * authoritative F20 General Ledger (`school_finance.journal_entries` /
 * `journal_lines`, Migration 049) within the same database transaction.
 *
 * Guarantees:
 * - Strict idempotency via (tenant_id, school_id, source_type, source_reference_id)
 *   so replayed/retried settlements NEVER produce duplicate GL entries.
 * - Automatic Chart of Accounts resolution/seeding for mapped accounts.
 * - Double-entry balance invariant enforced by postBalancedJournalInClient.
 */
export async function consolidateBursarySubledgerJournalToGlTx(
  client: DatabaseClient,
  params: {
    tenantId: string;
    schoolId: string;
    subledgerJournalId: string;
    subledgerSourceType: string;
    description: string;
    currency: string;
    postedBy: string | null;
    entries: Array<{
      accountCode: string;
      accountName: string;
      side: 'debit' | 'credit';
      amountMinor: number;
      studentId?: string;
      beneficiaryCode?: string;
    }>;
  }
): Promise<{
  consolidated: boolean;
  duplicatePrevented: boolean;
  glJournalEntryId: string;
}> {
  const glSourceType = mapBursarySourceTypeToGlSourceType(params.subledgerSourceType);
  const actorUserId = params.postedBy && UUID_RE.test(params.postedBy)
    ? params.postedBy
    : SYSTEM_FINANCE_CONSOLIDATION_ACTOR_ID;

  // Idempotency guard: prevent duplicate GL postings for the same subledger journal
  const existingGl = await client.query<{ id: string }>(
    `SELECT id FROM school_finance.journal_entries
     WHERE tenant_id = $1 AND school_id = $2 AND source_type = $3 AND source_reference_id = $4
     LIMIT 1`,
    [params.tenantId, params.schoolId, glSourceType, params.subledgerJournalId]
  );
  if (existingGl.rows.length > 0) {
    return {
      consolidated: false,
      duplicatePrevented: true,
      glJournalEntryId: existingGl.rows[0].id
    };
  }

  const currency = (params.currency || 'NGN').trim().toUpperCase();
  const accountIdCache = new Map<string, string>();
  const glLines: JournalLineInput[] = [];

  for (const entry of params.entries) {
    const spec = mapSubledgerAccountToGlSpec(entry.accountCode, entry.accountName);
    let accountId = accountIdCache.get(spec.accountCode);
    if (!accountId) {
      const acctRes = await client.query<{ id: string }>(
        `INSERT INTO school_finance.chart_of_accounts (
           tenant_id, school_id, account_code, account_name, account_type, normal_balance, currency
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id, school_id, account_code)
         DO UPDATE SET account_name = school_finance.chart_of_accounts.account_name
         RETURNING id`,
        [
          params.tenantId,
          params.schoolId,
          spec.accountCode,
          spec.accountName,
          spec.accountType,
          spec.normalBalance,
          currency
        ]
      );
      accountId = acctRes.rows[0]?.id;
      if (!accountId) {
        throw new SchoolFinanceAccountingError(
          'GL_ACCOUNT_RESOLUTION_FAILED',
          `Unable to resolve general ledger account '${spec.accountCode}' during subledger consolidation.`,
          500
        );
      }
      accountIdCache.set(spec.accountCode, accountId);
    }

    const memoParts = [entry.accountCode];
    if (entry.beneficiaryCode) memoParts.push(`beneficiary:${entry.beneficiaryCode}`);
    if (entry.studentId) memoParts.push(`student:${entry.studentId}`);

    glLines.push({
      accountId,
      debitMinor: entry.side === 'debit' ? entry.amountMinor : 0,
      creditMinor: entry.side === 'credit' ? entry.amountMinor : 0,
      memo: memoParts.join(' | ')
    });
  }

  const glJournal = await postBalancedJournalInClient(client, params.tenantId, actorUserId, {
    schoolId: params.schoolId,
    description: params.description,
    sourceType: glSourceType,
    sourceReferenceId: params.subledgerJournalId,
    currency,
    lines: glLines
  });

  return {
    consolidated: true,
    duplicatePrevented: false,
    glJournalEntryId: glJournal.id
  };
}

export class SchoolFinanceAccountingService {
  constructor(private readonly pool: DatabasePool) {}

  private requireActorId(principal: VerifiedTenantPrincipal): string {
    const actor = principal.userId || '';
    if (!UUID_RE.test(actor)) {
      throw new SchoolFinanceAccountingError('ACTOR_USER_ID_REQUIRED', 'Authenticated user UUID is required for accounting actions.', 401);
    }
    return actor;
  }

  async seedDefaultAccounts(principal: VerifiedTenantPrincipal, schoolId: string, currency = 'NGN'): Promise<ChartOfAccountRecord[]> {
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const results: ChartOfAccountRecord[] = [];
      for (const acct of DEFAULT_SCHOOL_CHART_OF_ACCOUNTS) {
        const res = await client.query(
          `INSERT INTO school_finance.chart_of_accounts (
             tenant_id, school_id, account_code, account_name, account_type, normal_balance, currency
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (tenant_id, school_id, account_code) DO UPDATE SET
             account_name = EXCLUDED.account_name
           RETURNING *`,
          [principal.tenantId, schoolId, acct.accountCode, acct.accountName, acct.accountType, acct.normalBalance, currency.toUpperCase()]
        );
        results.push(mapAccount(res.rows[0]));
      }
      return results;
    });
  }

  async listAccounts(principal: VerifiedTenantPrincipal, schoolId: string): Promise<ChartOfAccountRecord[]> {
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM school_finance.chart_of_accounts
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY account_code ASC`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(mapAccount);
    });
  }

  async createAccount(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      accountCode: string;
      accountName: string;
      accountType: AccountType;
      currency?: string;
    }
  ): Promise<ChartOfAccountRecord> {
    if (!UUID_RE.test(input.schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    if (!/^[A-Z0-9-]{2,20}$/.test(input.accountCode.trim().toUpperCase()) || !input.accountName.trim()) {
      throw new SchoolFinanceAccountingError('INVALID_ACCOUNT', 'Valid accountCode and accountName are required.', 400);
    }
    if (!['asset', 'liability', 'equity', 'revenue', 'expense'].includes(input.accountType)) {
      throw new SchoolFinanceAccountingError('INVALID_ACCOUNT_TYPE', 'Unsupported accountType.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `INSERT INTO school_finance.chart_of_accounts (
           tenant_id, school_id, account_code, account_name, account_type, normal_balance, currency
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          principal.tenantId,
          input.schoolId,
          input.accountCode.trim().toUpperCase(),
          input.accountName.trim(),
          input.accountType,
          expectedNormalBalance(input.accountType),
          (input.currency || 'NGN').trim().toUpperCase()
        ]
      );
      return mapAccount(res.rows[0]);
    });
  }

  async postJournalEntry(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      entryDate?: string;
      description: string;
      sourceType?: JournalSourceType;
      sourceReferenceId?: string;
      currency?: string;
      lines: JournalLineInput[];
    }
  ): Promise<JournalEntryRecord> {
    const actorUserId = this.requireActorId(principal);
    return withTenantTransaction(this.pool, principal, client =>
      postBalancedJournalInClient(client, principal.tenantId, actorUserId, {
        ...input,
        sourceType: input.sourceType ?? 'manual'
      })
    );
  }

  async reverseJournalEntry(
    principal: VerifiedTenantPrincipal,
    journalId: string,
    reason: string
  ): Promise<JournalEntryRecord> {
    const actorUserId = this.requireActorId(principal);
    if (!UUID_RE.test(journalId) || reason.trim().length < 3) {
      throw new SchoolFinanceAccountingError('INVALID_REVERSAL_REQUEST', 'Valid journalId UUID and reversal reason are required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const origRes = await client.query(
        `SELECT * FROM school_finance.journal_entries WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, journalId]
      );
      const orig = origRes.rows[0];
      if (!orig) {
        throw new SchoolFinanceAccountingError('JOURNAL_NOT_FOUND', 'Original journal entry not found.', 404);
      }
      const linesRes = await client.query(
        `SELECT account_id, debit_minor, credit_minor, memo
         FROM school_finance.journal_lines
         WHERE tenant_id = $1 AND journal_entry_id = $2`,
        [principal.tenantId, journalId]
      );
      const reversedLines: JournalLineInput[] = linesRes.rows.map((l: Record<string, unknown>) => ({
        accountId: String(l.account_id),
        debitMinor: Number(l.credit_minor),
        creditMinor: Number(l.debit_minor),
        memo: `Reversal of ${orig.journal_number}: ${l.memo || reason.trim()}`
      }));

      return postBalancedJournalInClient(client, principal.tenantId, actorUserId, {
        schoolId: orig.school_id,
        description: `Reversal of ${orig.journal_number} — ${reason.trim()}`,
        sourceType: 'reversal',
        sourceReferenceId: orig.id,
        reversesJournalId: orig.id,
        currency: orig.currency,
        lines: reversedLines
      });
    });
  }

  async listJournals(principal: VerifiedTenantPrincipal, schoolId: string): Promise<JournalEntryRecord[]> {
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const headers = await client.query(
        `SELECT * FROM school_finance.journal_entries
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY posted_at DESC LIMIT 100`,
        [principal.tenantId, schoolId]
      );
      const result: JournalEntryRecord[] = [];
      for (const h of headers.rows) {
        const lines = await client.query(
          `SELECT id, account_id, debit_minor, credit_minor, memo
           FROM school_finance.journal_lines
           WHERE tenant_id = $1 AND journal_entry_id = $2`,
          [principal.tenantId, h.id]
        );
        result.push({
          id: h.id,
          tenantId: h.tenant_id,
          schoolId: h.school_id,
          journalNumber: h.journal_number,
          entryDate: String(h.entry_date).slice(0, 10),
          description: h.description,
          sourceType: h.source_type,
          sourceReferenceId: h.source_reference_id ?? null,
          reversesJournalId: h.reverses_journal_id ?? null,
          totalDebitMinor: Number(h.total_debit_minor),
          totalCreditMinor: Number(h.total_credit_minor),
          currency: h.currency,
          postedBy: h.posted_by,
          postedAt: new Date(h.posted_at).toISOString(),
          lines: lines.rows.map((l: Record<string, unknown>) => ({
            id: String(l.id),
            accountId: String(l.account_id),
            debitMinor: Number(l.debit_minor),
            creditMinor: Number(l.credit_minor),
            memo: l.memo != null ? String(l.memo) : null
          }))
        });
      }
      return result;
    });
  }

  async submitExpense(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      category: string;
      vendorName: string;
      description: string;
      amountMinor: number;
      currency?: string;
      expenseAccountId: string;
      paymentAccountId: string;
      voucherStorageObjectId?: string | null;
    }
  ): Promise<ExpenseRecord> {
    const actorUserId = this.requireActorId(principal);
    if (!UUID_RE.test(input.schoolId) || !UUID_RE.test(input.expenseAccountId) || !UUID_RE.test(input.paymentAccountId)) {
      throw new SchoolFinanceAccountingError('INVALID_IDENTIFIER', 'Valid schoolId, expenseAccountId, and paymentAccountId UUIDs are required.', 400);
    }
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new SchoolFinanceAccountingError('INVALID_AMOUNT', 'Expense amountMinor must be a positive integer.', 400);
    }
    if (!input.category.trim() || !input.vendorName.trim() || !input.description.trim()) {
      throw new SchoolFinanceAccountingError('VALIDATION_FAILED', 'category, vendorName, and description are required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const expenseNumber = `EXP-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 5).toUpperCase()}`;
      const res = await client.query(
        `INSERT INTO school_finance.expenses (
           tenant_id, school_id, expense_number, category, vendor_name, description,
           amount_minor, currency, expense_account_id, payment_account_id,
           voucher_storage_object_id, status, requested_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending_approval', $12)
         RETURNING *`,
        [
          principal.tenantId,
          input.schoolId,
          expenseNumber,
          input.category.trim(),
          input.vendorName.trim(),
          input.description.trim(),
          input.amountMinor,
          (input.currency || 'NGN').trim().toUpperCase(),
          input.expenseAccountId,
          input.paymentAccountId,
          input.voucherStorageObjectId && UUID_RE.test(input.voucherStorageObjectId) ? input.voucherStorageObjectId : null,
          actorUserId
        ]
      );
      return mapExpense(res.rows[0]);
    });
  }

  async approveExpense(
    principal: VerifiedTenantPrincipal,
    expenseId: string,
    decision: 'approved' | 'rejected'
  ): Promise<{ expense: ExpenseRecord; journalEntry?: JournalEntryRecord }> {
    const actorUserId = this.requireActorId(principal);
    if (!UUID_RE.test(expenseId)) {
      throw new SchoolFinanceAccountingError('INVALID_EXPENSE_ID', 'Valid expenseId UUID is required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const existingRes = await client.query(
        `SELECT * FROM school_finance.expenses
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, expenseId]
      );
      const exp = existingRes.rows[0];
      if (!exp) {
        throw new SchoolFinanceAccountingError('EXPENSE_NOT_FOUND', 'Expense record not found.', 404);
      }
      if (exp.status !== 'pending_approval') {
        throw new SchoolFinanceAccountingError('INVALID_EXPENSE_STATE', `Expense is already ${exp.status}.`, 409);
      }
      if (exp.requested_by === actorUserId) {
        throw new SchoolFinanceAccountingError(
          'SEGREGATION_OF_DUTIES_VIOLATION',
          'Expense requester cannot approve or reject their own expense (maker-checker segregation of duties).',
          403
        );
      }
      if (decision === 'rejected') {
        const rejected = await client.query(
          `UPDATE school_finance.expenses
           SET status = 'rejected', approved_by = $3, approved_at = now()
           WHERE tenant_id = $1 AND id = $2 RETURNING *`,
          [principal.tenantId, expenseId, actorUserId]
        );
        return { expense: mapExpense(rejected.rows[0]) };
      }

      const journal = await postBalancedJournalInClient(client, principal.tenantId, actorUserId, {
        schoolId: exp.school_id,
        description: `Approved school expense ${exp.expense_number} (${exp.vendor_name}): ${exp.description}`,
        sourceType: 'expense',
        sourceReferenceId: exp.id,
        currency: exp.currency,
        lines: [
          { accountId: exp.expense_account_id, debitMinor: Number(exp.amount_minor), creditMinor: 0, memo: exp.category },
          { accountId: exp.payment_account_id, debitMinor: 0, creditMinor: Number(exp.amount_minor), memo: exp.vendor_name }
        ]
      });

      const updated = await client.query(
        `UPDATE school_finance.expenses
         SET status = 'posted', approved_by = $3, approved_at = now(), journal_entry_id = $4
         WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [principal.tenantId, expenseId, actorUserId, journal.id]
      );
      return { expense: mapExpense(updated.rows[0]), journalEntry: journal };
    });
  }

  async createPayrollRun(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      payPeriod: string;
      currency?: string;
      lineItems: Array<{ staffId: string; staffName: string; grossMinor: number; deductionsMinor: number }>;
    }
  ): Promise<PayrollRunRecord> {
    const actorUserId = this.requireActorId(principal);
    if (!UUID_RE.test(input.schoolId) || !/^\d{4}-\d{2}$/.test(input.payPeriod)) {
      throw new SchoolFinanceAccountingError('INVALID_PAYROLL_INPUT', 'Valid schoolId UUID and YYYY-MM payPeriod are required.', 400);
    }
    if (!Array.isArray(input.lineItems) || input.lineItems.length === 0) {
      throw new SchoolFinanceAccountingError('EMPTY_PAYROLL', 'At least one payroll line item is required.', 400);
    }

    let totalGross = 0;
    let totalDeductions = 0;
    const normalizedItems = input.lineItems.map(item => {
      const gross = Number(item.grossMinor);
      const deductions = Number(item.deductionsMinor || 0);
      if (!Number.isSafeInteger(gross) || gross <= 0 || !Number.isSafeInteger(deductions) || deductions < 0 || deductions >= gross) {
        throw new SchoolFinanceAccountingError('INVALID_PAYROLL_LINE', `Invalid payroll figures for staff ${item.staffName}.`, 400);
      }
      totalGross += gross;
      totalDeductions += deductions;
      return {
        staffId: item.staffId,
        staffName: item.staffName.trim(),
        grossMinor: gross,
        deductionsMinor: deductions,
        netMinor: gross - deductions
      };
    });
    const totalNet = totalGross - totalDeductions;

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `INSERT INTO school_finance.payroll_runs (
           tenant_id, school_id, pay_period, currency, staff_count,
           total_gross_minor, total_deductions_minor, total_net_minor,
           line_items, status, prepared_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'pending_proprietor_approval', $10)
         RETURNING *`,
        [
          principal.tenantId,
          input.schoolId,
          input.payPeriod,
          (input.currency || 'NGN').trim().toUpperCase(),
          normalizedItems.length,
          totalGross,
          totalDeductions,
          totalNet,
          JSON.stringify(normalizedItems),
          actorUserId
        ]
      );
      return mapPayroll(res.rows[0]);
    });
  }

  async approvePayrollRun(
    principal: VerifiedTenantPrincipal,
    payrollId: string,
    input: {
      decision: 'approved' | 'rejected';
      salaryExpenseAccountId?: string;
      payrollLiabilityAccountId?: string;
      deductionsLiabilityAccountId?: string;
    }
  ): Promise<{ payrollRun: PayrollRunRecord; journalEntry?: JournalEntryRecord }> {
    const actorUserId = this.requireActorId(principal);
    if (!UUID_RE.test(payrollId)) {
      throw new SchoolFinanceAccountingError('INVALID_PAYROLL_ID', 'Valid payrollId UUID is required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const existingRes = await client.query(
        `SELECT * FROM school_finance.payroll_runs WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, payrollId]
      );
      const run = existingRes.rows[0];
      if (!run) {
        throw new SchoolFinanceAccountingError('PAYROLL_NOT_FOUND', 'Payroll run not found.', 404);
      }
      if (!['draft', 'pending_proprietor_approval'].includes(run.status)) {
        throw new SchoolFinanceAccountingError('INVALID_PAYROLL_STATE', `Payroll run is already ${run.status}.`, 409);
      }
      if (run.prepared_by === actorUserId) {
        throw new SchoolFinanceAccountingError(
          'SEGREGATION_OF_DUTIES_VIOLATION',
          'Payroll preparer cannot self-approve their own payroll run.',
          403
        );
      }
      if (input.decision === 'rejected') {
        const rejected = await client.query(
          `UPDATE school_finance.payroll_runs
           SET status = 'rejected', approved_by = $3, approved_at = now()
           WHERE tenant_id = $1 AND id = $2 RETURNING *`,
          [principal.tenantId, payrollId, actorUserId]
        );
        return { payrollRun: mapPayroll(rejected.rows[0]) };
      }

      if (!input.salaryExpenseAccountId || !input.payrollLiabilityAccountId ||
          !UUID_RE.test(input.salaryExpenseAccountId) || !UUID_RE.test(input.payrollLiabilityAccountId)) {
        throw new SchoolFinanceAccountingError(
          'PAYROLL_ACCOUNTS_REQUIRED',
          'salaryExpenseAccountId and payrollLiabilityAccountId are required to approve and post payroll.',
          400
        );
      }

      const gross = Number(run.total_gross_minor);
      const deductions = Number(run.total_deductions_minor);
      const net = Number(run.total_net_minor);
      const lines: JournalLineInput[] = [
        { accountId: input.salaryExpenseAccountId, debitMinor: gross, creditMinor: 0, memo: `Gross payroll ${run.pay_period}` },
        { accountId: input.payrollLiabilityAccountId, debitMinor: 0, creditMinor: net, memo: `Net salaries payable ${run.pay_period}` }
      ];
      if (deductions > 0) {
        const dedAcct = input.deductionsLiabilityAccountId && UUID_RE.test(input.deductionsLiabilityAccountId)
          ? input.deductionsLiabilityAccountId
          : input.payrollLiabilityAccountId;
        lines.push({ accountId: dedAcct, debitMinor: 0, creditMinor: deductions, memo: `Statutory deductions ${run.pay_period}` });
      }

      const journal = await postBalancedJournalInClient(client, principal.tenantId, actorUserId, {
        schoolId: run.school_id,
        description: `Approved staff payroll run for ${run.pay_period} (${run.staff_count} staff)`,
        sourceType: 'payroll',
        sourceReferenceId: run.id,
        currency: run.currency,
        lines
      });

      const updated = await client.query(
        `UPDATE school_finance.payroll_runs
         SET status = 'posted', approved_by = $3, approved_at = now(), journal_entry_id = $4
         WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [principal.tenantId, payrollId, actorUserId, journal.id]
      );
      return { payrollRun: mapPayroll(updated.rows[0]), journalEntry: journal };
    });
  }

  async requestDisbursement(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      disbursementType: 'payroll' | 'vendor_expense' | 'refund' | 'petty_cash';
      referenceId: string;
      beneficiaryName: string;
      amountMinor: number;
      currency?: string;
    }
  ): Promise<DisbursementRecord> {
    const actorUserId = this.requireActorId(principal);
    if (!UUID_RE.test(input.schoolId) || !UUID_RE.test(input.referenceId)) {
      throw new SchoolFinanceAccountingError('INVALID_IDENTIFIER', 'Valid schoolId and referenceId UUIDs are required.', 400);
    }
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 || !input.beneficiaryName.trim()) {
      throw new SchoolFinanceAccountingError('INVALID_DISBURSEMENT', 'Beneficiary name and positive integer amountMinor are required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `INSERT INTO school_finance.disbursements (
           tenant_id, school_id, disbursement_type, reference_id, beneficiary_name,
           amount_minor, currency, status, requested_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending_authorization', $8)
         RETURNING *`,
        [
          principal.tenantId,
          input.schoolId,
          input.disbursementType,
          input.referenceId,
          input.beneficiaryName.trim(),
          input.amountMinor,
          (input.currency || 'NGN').trim().toUpperCase(),
          actorUserId
        ]
      );
      return mapDisbursement(res.rows[0]);
    });
  }

  async authorizeDisbursement(
    principal: VerifiedTenantPrincipal,
    disbursementId: string,
    decision: 'authorized' | 'rejected'
  ): Promise<DisbursementRecord> {
    const actorUserId = this.requireActorId(principal);
    if (!UUID_RE.test(disbursementId)) {
      throw new SchoolFinanceAccountingError('INVALID_DISBURSEMENT_ID', 'Valid disbursementId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const existing = await client.query(
        `SELECT * FROM school_finance.disbursements WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, disbursementId]
      );
      const row = existing.rows[0];
      if (!row) {
        throw new SchoolFinanceAccountingError('DISBURSEMENT_NOT_FOUND', 'Disbursement not found.', 404);
      }
      if (row.status !== 'pending_authorization') {
        throw new SchoolFinanceAccountingError('INVALID_DISBURSEMENT_STATE', `Disbursement is already ${row.status}.`, 409);
      }
      if (row.requested_by === actorUserId) {
        throw new SchoolFinanceAccountingError(
          'SEGREGATION_OF_DUTIES_VIOLATION',
          'Disbursement requester cannot self-authorize payout.',
          403
        );
      }
      const res = await client.query(
        `UPDATE school_finance.disbursements
         SET status = $3, authorized_by = $4, authorized_at = now()
         WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [principal.tenantId, disbursementId, decision, actorUserId]
      );
      return mapDisbursement(res.rows[0]);
    });
  }

  async generateFinancialStatement(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    statementType: 'trial_balance' | 'income_statement' | 'balance_sheet'
  ): Promise<Record<string, unknown>> {
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    if (!['trial_balance', 'income_statement', 'balance_sheet'].includes(statementType)) {
      throw new SchoolFinanceAccountingError('INVALID_STATEMENT_TYPE', 'Statement type must be trial_balance, income_statement, or balance_sheet.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const rows = await client.query<{
        account_id: string;
        account_code: string;
        account_name: string;
        account_type: AccountType;
        normal_balance: NormalBalance;
        total_debit_minor: string;
        total_credit_minor: string;
      }>(
        `SELECT
           a.id AS account_id,
           a.account_code,
           a.account_name,
           a.account_type,
           a.normal_balance,
           COALESCE(SUM(l.debit_minor), 0)::text AS total_debit_minor,
           COALESCE(SUM(l.credit_minor), 0)::text AS total_credit_minor
         FROM school_finance.chart_of_accounts a
         LEFT JOIN school_finance.journal_lines l
           ON l.tenant_id = a.tenant_id AND l.account_id = a.id
         WHERE a.tenant_id = $1 AND a.school_id = $2
         GROUP BY a.id, a.account_code, a.account_name, a.account_type, a.normal_balance
         ORDER BY a.account_code ASC`,
        [principal.tenantId, schoolId]
      );

      const accounts = rows.rows.map(r => {
        const debit = Number(r.total_debit_minor);
        const credit = Number(r.total_credit_minor);
        const netBalanceMinor = r.normal_balance === 'debit' ? debit - credit : credit - debit;
        return {
          accountId: r.account_id,
          accountCode: r.account_code,
          accountName: r.account_name,
          accountType: r.account_type,
          normalBalance: r.normal_balance,
          totalDebitMinor: debit,
          totalCreditMinor: credit,
          netBalanceMinor
        };
      });

      const grandTotalDebitMinor = accounts.reduce((sum, a) => sum + a.totalDebitMinor, 0);
      const grandTotalCreditMinor = accounts.reduce((sum, a) => sum + a.totalCreditMinor, 0);

      if (statementType === 'trial_balance') {
        return {
          statementType,
          schoolId,
          generatedAt: new Date().toISOString(),
          balanced: grandTotalDebitMinor === grandTotalCreditMinor,
          totalDebitMinor: grandTotalDebitMinor,
          totalCreditMinor: grandTotalCreditMinor,
          accounts
        };
      }

      const revenueAccounts = accounts.filter(a => a.accountType === 'revenue');
      const expenseAccounts = accounts.filter(a => a.accountType === 'expense');
      const totalRevenueMinor = revenueAccounts.reduce((s, a) => s + a.netBalanceMinor, 0);
      const totalExpenseMinor = expenseAccounts.reduce((s, a) => s + a.netBalanceMinor, 0);
      const netSurplusMinor = totalRevenueMinor - totalExpenseMinor;

      if (statementType === 'income_statement') {
        return {
          statementType,
          schoolId,
          generatedAt: new Date().toISOString(),
          totalRevenueMinor,
          totalExpenseMinor,
          netSurplusMinor,
          revenueAccounts,
          expenseAccounts
        };
      }

      const assetAccounts = accounts.filter(a => a.accountType === 'asset');
      const liabilityAccounts = accounts.filter(a => a.accountType === 'liability');
      const equityAccounts = accounts.filter(a => a.accountType === 'equity');
      const totalAssetsMinor = assetAccounts.reduce((s, a) => s + a.netBalanceMinor, 0);
      const totalLiabilitiesMinor = liabilityAccounts.reduce((s, a) => s + a.netBalanceMinor, 0);
      const totalEquityMinor = equityAccounts.reduce((s, a) => s + a.netBalanceMinor, 0) + netSurplusMinor;

      return {
        statementType,
        schoolId,
        generatedAt: new Date().toISOString(),
        balanced: totalAssetsMinor === totalLiabilitiesMinor + totalEquityMinor,
        totalAssetsMinor,
        totalLiabilitiesMinor,
        totalEquityIncludingCurrentSurplusMinor: totalEquityMinor,
        currentPeriodSurplusMinor: netSurplusMinor,
        assetAccounts,
        liabilityAccounts,
        equityAccounts
      };
    });
  }

  async listExpenses(principal: VerifiedTenantPrincipal, schoolId: string): Promise<ExpenseRecord[]> {
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM school_finance.expenses
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY created_at DESC LIMIT 100`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(mapExpense);
    });
  }

  async listPayrollRuns(principal: VerifiedTenantPrincipal, schoolId: string): Promise<PayrollRunRecord[]> {
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM school_finance.payroll_runs
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY created_at DESC LIMIT 50`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(mapPayroll);
    });
  }

  async listDisbursements(principal: VerifiedTenantPrincipal, schoolId: string): Promise<DisbursementRecord[]> {
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT * FROM school_finance.disbursements
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY created_at DESC LIMIT 100`,
        [principal.tenantId, schoolId]
      );
      return res.rows.map(mapDisbursement);
    });
  }

  /**
   * Reconciles the bursary subledger (`school_finance.ledger_journals`) against
   * the authoritative General Ledger (`school_finance.journal_entries`) to detect
   * unposted historical records or total debit/credit drift.
   */
  async reconcileBursarySubledgerToGeneralLedger(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<{
    schoolId: string;
    checkedAt: string;
    subledgerJournalCount: number;
    consolidatedGlJournalCount: number;
    unpostedSubledgerJournalIds: string[];
    subledgerTotalDebitMinor: number;
    consolidatedGlTotalDebitMinor: number;
    varianceMinor: number;
    reconciled: boolean;
  }> {
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const subRes = await client.query<{
        id: string;
        total_debit_minor: string;
        gl_id: string | null;
        gl_debit_minor: string | null;
      }>(
        `SELECT lj.id, lj.total_debit_minor::text, je.id AS gl_id, je.total_debit_minor::text AS gl_debit_minor
         FROM school_finance.ledger_journals lj
         LEFT JOIN school_finance.journal_entries je
           ON je.tenant_id = lj.tenant_id
          AND je.school_id = lj.school_id
          AND je.source_reference_id = lj.id::text
         WHERE lj.tenant_id = $1 AND lj.school_id = $2
         ORDER BY lj.posted_at ASC`,
        [principal.tenantId, schoolId]
      );

      const unpostedSubledgerJournalIds: string[] = [];
      let subledgerTotalDebitMinor = 0;
      let consolidatedGlTotalDebitMinor = 0;
      let consolidatedGlJournalCount = 0;

      for (const row of subRes.rows) {
        subledgerTotalDebitMinor += Number(row.total_debit_minor || 0);
        if (row.gl_id) {
          consolidatedGlJournalCount += 1;
          consolidatedGlTotalDebitMinor += Number(row.gl_debit_minor || 0);
        } else {
          unpostedSubledgerJournalIds.push(row.id);
        }
      }

      const varianceMinor = subledgerTotalDebitMinor - consolidatedGlTotalDebitMinor;
      return {
        schoolId,
        checkedAt: new Date().toISOString(),
        subledgerJournalCount: subRes.rows.length,
        consolidatedGlJournalCount,
        unpostedSubledgerJournalIds,
        subledgerTotalDebitMinor,
        consolidatedGlTotalDebitMinor,
        varianceMinor,
        reconciled: unpostedSubledgerJournalIds.length === 0 && varianceMinor === 0
      };
    });
  }

  /**
   * Idempotently backfills any historical bursary subledger journals that pre-date
   * unified GL consolidation into `school_finance.journal_entries` / `journal_lines`,
   * preserving 100% of historical subledger rows untouched.
   */
  async backfillUnpostedSubledgerJournals(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<{
    schoolId: string;
    scannedCount: number;
    consolidatedCount: number;
    duplicateSkippedCount: number;
    glJournalEntryIds: string[];
  }> {
    const actorUserId = this.requireActorId(principal);
    if (!UUID_RE.test(schoolId)) {
      throw new SchoolFinanceAccountingError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const subJournals = await client.query<{
        id: string;
        source_type: string;
        description: string;
        currency: string;
        posted_by: string | null;
      }>(
        `SELECT lj.id, lj.source_type, lj.description, lj.currency, lj.posted_by
         FROM school_finance.ledger_journals lj
         LEFT JOIN school_finance.journal_entries je
           ON je.tenant_id = lj.tenant_id
          AND je.school_id = lj.school_id
          AND je.source_reference_id = lj.id::text
         WHERE lj.tenant_id = $1 AND lj.school_id = $2 AND je.id IS NULL
         ORDER BY lj.posted_at ASC`,
        [principal.tenantId, schoolId]
      );

      let consolidatedCount = 0;
      let duplicateSkippedCount = 0;
      const glJournalEntryIds: string[] = [];

      for (const lj of subJournals.rows) {
        const linesRes = await client.query<{
          account_code: string;
          account_name: string;
          entry_side: 'debit' | 'credit';
          amount_minor: string;
          student_id: string | null;
          beneficiary_code: string | null;
        }>(
          `SELECT account_code, account_name, entry_side, amount_minor::text, student_id, beneficiary_code
           FROM school_finance.ledger_entries
           WHERE tenant_id = $1 AND journal_id = $2`,
          [principal.tenantId, lj.id]
        );
        if (linesRes.rows.length < 2) continue;

        const outcome = await consolidateBursarySubledgerJournalToGlTx(client, {
          tenantId: principal.tenantId,
          schoolId,
          subledgerJournalId: lj.id,
          subledgerSourceType: lj.source_type,
          description: lj.description,
          currency: lj.currency,
          postedBy: lj.posted_by || actorUserId,
          entries: linesRes.rows.map(r => ({
            accountCode: r.account_code,
            accountName: r.account_name,
            side: r.entry_side,
            amountMinor: Number(r.amount_minor),
            studentId: r.student_id ?? undefined,
            beneficiaryCode: r.beneficiary_code ?? undefined
          }))
        });

        if (outcome.consolidated) {
          consolidatedCount += 1;
          glJournalEntryIds.push(outcome.glJournalEntryId);
        } else if (outcome.duplicatePrevented) {
          duplicateSkippedCount += 1;
        }
      }

      return {
        schoolId,
        scannedCount: subJournals.rows.length,
        consolidatedCount,
        duplicateSkippedCount,
        glJournalEntryIds
      };
    });
  }
}
