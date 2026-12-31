import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  SchoolFinanceAccountingError,
  SchoolFinanceAccountingService
} from './accountingService';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';

process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_school_finance_32bytes_min!';

function makePrincipal(tenantId: string, userId: string, role = 'bursar') {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_flow',
      schoolName: 'Apex School',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      role,
      userId,
      email: `${role}@apex.edu.ng`,
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sig',
      permissions: [
        'school_finance.accounting.read',
        'school_finance.accounting.post',
        'school_finance.expenses.manage',
        'school_finance.expenses.approve',
        'school_finance.payroll.manage',
        'school_finance.payroll.approve',
        'school_finance.statements.read'
      ]
    }
  });
}

function createMockAccountingPool(): DatabasePool {
  const accounts = new Map<string, Record<string, unknown>>();
  const journals = new Map<string, Record<string, unknown>>();
  const lines: Record<string, unknown>[] = [];
  const expenses = new Map<string, Record<string, unknown>>();
  const payrolls = new Map<string, Record<string, unknown>>();
  const disbursements = new Map<string, Record<string, unknown>>();

  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s.startsWith('SELECT set_config')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.startsWith('INSERT INTO school_finance.chart_of_accounts')) {
        const existing = [...accounts.values()].find(
          a => a.tenant_id === params[0] && a.school_id === params[1] && a.account_code === params[2]
        );
        if (existing) {
          existing.account_name = params[3];
          return { rows: [existing], rowCount: 1 };
        }
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          school_id: params[1],
          account_code: params[2],
          account_name: params[3],
          account_type: params[4],
          normal_balance: params[5],
          currency: params[6],
          active: true,
          created_at: new Date().toISOString()
        };
        accounts.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO school_finance.journal_entries')) {
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          school_id: params[1],
          journal_number: params[2],
          entry_date: params[3],
          description: params[4],
          source_type: params[5],
          source_reference_id: params[6],
          reverses_journal_id: params[7],
          total_debit_minor: params[8],
          total_credit_minor: params[9],
          currency: params[10],
          posted_by: params[11],
          posted_at: new Date().toISOString()
        };
        journals.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO school_finance.journal_lines')) {
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          school_id: params[1],
          journal_entry_id: params[2],
          account_id: params[3],
          debit_minor: params[4],
          credit_minor: params[5],
          memo: params[6]
        };
        lines.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM school_finance.journal_entries WHERE tenant_id = $1 AND id = $2')) {
        const row = journals.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.includes('FROM school_finance.journal_lines') && s.includes('journal_entry_id = $2')) {
        const matching = lines.filter(l => l.tenant_id === params[0] && l.journal_entry_id === params[1]);
        return { rows: matching, rowCount: matching.length };
      }
      if (s.startsWith('INSERT INTO school_finance.expenses')) {
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          school_id: params[1],
          expense_number: params[2],
          category: params[3],
          vendor_name: params[4],
          description: params[5],
          amount_minor: params[6],
          currency: params[7],
          expense_account_id: params[8],
          payment_account_id: params[9],
          voucher_storage_object_id: params[10],
          status: 'pending_approval',
          requested_by: params[11],
          approved_by: null,
          approved_at: null,
          journal_entry_id: null,
          created_at: new Date().toISOString()
        };
        expenses.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM school_finance.expenses') && s.includes('AND id = $2')) {
        const row = expenses.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE school_finance.expenses') && s.includes("status = 'posted'")) {
        const row = expenses.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.status = 'posted';
        row.approved_by = params[2];
        row.approved_at = new Date().toISOString();
        row.journal_entry_id = params[3];
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO school_finance.payroll_runs')) {
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          school_id: params[1],
          pay_period: params[2],
          currency: params[3],
          staff_count: params[4],
          total_gross_minor: params[5],
          total_deductions_minor: params[6],
          total_net_minor: params[7],
          line_items: JSON.parse(String(params[8])),
          status: 'pending_proprietor_approval',
          prepared_by: params[9],
          approved_by: null,
          approved_at: null,
          journal_entry_id: null,
          created_at: new Date().toISOString()
        };
        payrolls.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM school_finance.payroll_runs') && s.includes('AND id = $2')) {
        const row = payrolls.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE school_finance.payroll_runs') && s.includes("status = 'posted'")) {
        const row = payrolls.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.status = 'posted';
        row.approved_by = params[2];
        row.approved_at = new Date().toISOString();
        row.journal_entry_id = params[3];
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO school_finance.disbursements')) {
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          school_id: params[1],
          disbursement_type: params[2],
          reference_id: params[3],
          beneficiary_name: params[4],
          amount_minor: params[5],
          currency: params[6],
          status: 'pending_authorization',
          requested_by: params[7],
          authorized_by: null,
          authorized_at: null,
          provider_payout_reference: null,
          created_at: new Date().toISOString()
        };
        disbursements.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM school_finance.disbursements') && s.includes('AND id = $2')) {
        const row = disbursements.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE school_finance.disbursements')) {
        const row = disbursements.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.status = params[2];
        row.authorized_by = params[3];
        row.authorized_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM school_finance.chart_of_accounts a')) {
        const schoolAccounts = [...accounts.values()].filter(
          a => a.tenant_id === params[0] && a.school_id === params[1]
        );
        const rows = schoolAccounts.map(a => {
          const acctLines = lines.filter(l => l.tenant_id === params[0] && l.account_id === a.id);
          const totalDebit = acctLines.reduce((sum, l) => sum + Number(l.debit_minor), 0);
          const totalCredit = acctLines.reduce((sum, l) => sum + Number(l.credit_minor), 0);
          return {
            account_id: a.id,
            account_code: a.account_code,
            account_name: a.account_name,
            account_type: a.account_type,
            normal_balance: a.normal_balance,
            total_debit_minor: String(totalDebit),
            total_credit_minor: String(totalCredit)
          };
        });
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return {
    connect: async () => client,
    query: client.query,
    end: async () => {}
  } as unknown as DatabasePool;
}

test('SchoolFinanceAccountingService enforces double-entry balance, reversal-only corrections, segregation of duties, and accurate Trial Balance / Income Statement / Balance Sheet', async () => {
  const pool = createMockAccountingPool();
  const service = new SchoolFinanceAccountingService(pool);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const bursar = makePrincipal(tenantId, randomUUID(), 'bursar');
  const proprietor = makePrincipal(tenantId, randomUUID(), 'proprietor');

  // 1. Seed Chart of Accounts (10 base + 3 F20 consolidation accounts: 1010, 2150, 2200)
  const coa = await service.seedDefaultAccounts(bursar, schoolId, 'NGN');
  assert.equal(coa.length, 13);
  const bank = coa.find(a => a.accountCode === '1000')!;
  const tuitionRevenue = coa.find(a => a.accountCode === '4000')!;
  const salaryExpense = coa.find(a => a.accountCode === '5000')!;
  const opsExpense = coa.find(a => a.accountCode === '5100')!;
  const salariesPayable = coa.find(a => a.accountCode === '2100')!;
  const deductionsPayable = coa.find(a => a.accountCode === '2000')!;

  // 2. Reject unbalanced double-entry journal
  await assert.rejects(
    () => service.postJournalEntry(bursar, {
      schoolId,
      description: 'Unbalanced tuition entry',
      lines: [
        { accountId: bank.id, debitMinor: 500_000, creditMinor: 0 },
        { accountId: tuitionRevenue.id, debitMinor: 0, creditMinor: 400_000 }
      ]
    }),
    (err: unknown) => err instanceof SchoolFinanceAccountingError && err.code === 'UNBALANCED_JOURNAL_ENTRY'
  );

  // 3. Post balanced tuition revenue receipt (500,000 minor = NGN 5,000)
  const revenueJournal = await service.postJournalEntry(bursar, {
    schoolId,
    description: 'Term 1 tuition collection',
    sourceType: 'payment_receipt',
    lines: [
      { accountId: bank.id, debitMinor: 500_000, creditMinor: 0 },
      { accountId: tuitionRevenue.id, debitMinor: 0, creditMinor: 500_000 }
    ]
  });
  assert.equal(revenueJournal.totalDebitMinor, 500_000);

  // 4. Submit & approve expense (100,000 minor) -> auto-posts balanced journal
  const exp = await service.submitExpense(bursar, {
    schoolId,
    category: 'Utilities',
    vendorName: 'EKEDC Power',
    description: 'Monthly electricity bill',
    amountMinor: 100_000,
    expenseAccountId: opsExpense.id,
    paymentAccountId: bank.id
  });
  const approvedExp = await service.approveExpense(proprietor, exp.id, 'approved');
  assert.equal(approvedExp.expense.status, 'posted');
  assert.ok(approvedExp.journalEntry);

  // 5. Payroll run segregation of duties: preparer CANNOT self-approve
  const payroll = await service.createPayrollRun(bursar, {
    schoolId,
    payPeriod: '2026-11',
    lineItems: [
      { staffId: randomUUID(), staffName: 'Mr. Ade', grossMinor: 200_000, deductionsMinor: 20_000 }
    ]
  });
  await assert.rejects(
    () => service.approvePayrollRun(bursar, payroll.id, {
      decision: 'approved',
      salaryExpenseAccountId: salaryExpense.id,
      payrollLiabilityAccountId: salariesPayable.id,
      deductionsLiabilityAccountId: deductionsPayable.id
    }),
    (err: unknown) => err instanceof SchoolFinanceAccountingError && err.code === 'SEGREGATION_OF_DUTIES_VIOLATION'
  );

  const approvedPayroll = await service.approvePayrollRun(proprietor, payroll.id, {
    decision: 'approved',
    salaryExpenseAccountId: salaryExpense.id,
    payrollLiabilityAccountId: salariesPayable.id,
    deductionsLiabilityAccountId: deductionsPayable.id
  });
  assert.equal(approvedPayroll.payrollRun.status, 'posted');

  // 6. Financial Statements strictly balance
  const trialBalance = await service.generateFinancialStatement(proprietor, schoolId, 'trial_balance');
  assert.equal(trialBalance.balanced, true);
  assert.equal(trialBalance.totalDebitMinor, trialBalance.totalCreditMinor);

  const incomeStatement = await service.generateFinancialStatement(proprietor, schoolId, 'income_statement');
  assert.equal(incomeStatement.totalRevenueMinor, 500_000);
  assert.equal(incomeStatement.totalExpenseMinor, 300_000);
  assert.equal(incomeStatement.netSurplusMinor, 200_000);

  const balanceSheet = await service.generateFinancialStatement(proprietor, schoolId, 'balance_sheet');
  assert.equal(balanceSheet.balanced, true);
  assert.equal(balanceSheet.totalAssetsMinor, 400_000); // 500k bank - 100k expense
  assert.equal(balanceSheet.totalLiabilitiesMinor, 200_000); // 180k net salary + 20k deductions
  assert.equal(balanceSheet.totalEquityIncludingCurrentSurplusMinor, 200_000);

  // 7. Reversal-only correction
  const reversal = await service.reverseJournalEntry(bursar, revenueJournal.id, 'Duplicate receipt entry');
  assert.equal(reversal.sourceType, 'reversal');
  assert.equal(reversal.reversesJournalId, revenueJournal.id);
});
