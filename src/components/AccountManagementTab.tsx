import React, { useCallback, useEffect, useRef, useState } from 'react';
import { unifiedApiClient } from '../services/unifiedApiClient';
import type {
  EffectiveFeePolicyResolution,
  FeePolicyItem,
  FeePolicyRecord
} from '../../packages/shared-types/src/schoolFinance';
import { SchoolSettlementAccounts } from './SchoolSettlementAccounts';
import { SchoolPaymentProvidersPanel } from './SchoolPaymentProvidersPanel';

const schoolsEndpoint = '/api/v1/school-finance/schools';

type WorkspaceTab = 'policies' | 'ledger' | 'operations' | 'management' | 'payments';

interface ChartAccountDto {
  id: string;
  accountCode: string;
  accountName: string;
  accountType: string;
  currency: string;
}

interface SubledgerReconciliationDto {
  subledgerJournalCount: number;
  consolidatedGlJournalCount: number;
  unpostedSubledgerCount: number;
  varianceMinor: number;
  reconciled: boolean;
}

interface ExpenseDto {
  id: string;
  category: string;
  vendorName: string;
  description: string;
  amountMinor: number;
  currency: string;
  status: string;
  requestedBy: string;
}

interface PayrollRunDto {
  id: string;
  payPeriod: string;
  totalGrossMinor: number;
  totalNetMinor: number;
  currency: string;
  status: string;
}

interface DisbursementDto {
  id: string;
  disbursementType: string;
  beneficiaryName: string;
  amountMinor: number;
  currency: string;
  status: string;
}

interface ManagementDashboardDto {
  feeCollectionPerformance: {
    totalInvoicedMinor: number;
    totalCollectedMinor: number;
    totalOutstandingMinor: number;
    collectionRatePercent: number;
    invoiceCount: number;
    paidInvoiceCount: number;
    overdueInvoiceCount: number;
    currency: string;
  };
  approvalQueues: {
    pendingExpensesCount: number;
    pendingExpensesTotalMinor: number;
    pendingPayrollRunsCount: number;
    pendingDisbursementsCount: number;
  };
  subledgerToGlReconciliation: SubledgerReconciliationDto;
}

interface RuntimeStatusReportDto {
  featureId: 'school_finance';
  onlinePaymentsEnabled: boolean;
  status: string;
  readyForCoreSchoolFinance: boolean;
  readyForOnlineCheckout: boolean;
  blockingReasons: string[];
}

function emptyItem(): FeePolicyItem {
  return { name: '', category: 'tuition', amountMinor: 0, compulsory: true, grade: null, classId: null, residence: 'all' };
}

function message(error: unknown): string {
  if (error && typeof error === 'object' && 'error' in error && typeof error.error === 'string') return error.error;
  return 'The school finance request failed. Please try again.';
}

function policyStatusLabel(policy: FeePolicyRecord): string {
  if (policy.supersession_action === 'retired') return 'Retired';
  if (policy.supersession_action === 'superseded') return 'Superseded';
  if (policy.is_currently_effective) return 'Currently effective';
  if (policy.approved_at) return 'Principal approved';
  return 'Awaiting principal approval';
}

function formatMinor(amountMinor: number, currency = 'NGN'): string {
  return `${currency} ${(amountMinor / 100).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export const AccountManagementTab: React.FC = () => {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('policies');
  const [policies, setPolicies] = useState<FeePolicyRecord[]>([]);
  const [schools, setSchools] = useState<Array<{ id: string; name: string }>>([]);
  const [schoolId, setSchoolId] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingSchools, setLoadingSchools] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [academicSession, setAcademicSession] = useState('');
  const [term, setTerm] = useState('');
  const [effectiveDate, setEffectiveDate] = useState('');
  const [currency, setCurrency] = useState('NGN');
  const [items, setItems] = useState<FeePolicyItem[]>([emptyItem()]);

  const [lookupSession, setLookupSession] = useState('');
  const [lookupTerm, setLookupTerm] = useState('');
  const [lookupDate, setLookupDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [effectiveResolution, setEffectiveResolution] = useState<EffectiveFeePolicyResolution | null>(null);

  const [supersedeTargetId, setSupersedeTargetId] = useState<string | null>(null);
  const [supersedeAction, setSupersedeAction] = useState<'retired' | 'superseded'>('retired');
  const [supersedeReason, setSupersedeReason] = useState('');
  const [replacementPolicyId, setReplacementPolicyId] = useState('');

  // F20 Unified Ledger, Statements, Expenses, Payroll, Disbursements, Management & Payment Runtime state
  const [accounts, setAccounts] = useState<ChartAccountDto[]>([]);
  const [reconciliation, setReconciliation] = useState<SubledgerReconciliationDto | null>(null);
  const [statementType, setStatementType] = useState<'trial_balance' | 'income_statement' | 'balance_sheet'>('trial_balance');
  const [statementData, setStatementData] = useState<Record<string, unknown> | null>(null);
  const [expenses, setExpenses] = useState<ExpenseDto[]>([]);
  const [payrollRuns, setPayrollRuns] = useState<PayrollRunDto[]>([]);
  const [disbursements, setDisbursements] = useState<DisbursementDto[]>([]);
  const [managementDashboard, setManagementDashboard] = useState<ManagementDashboardDto | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatusReportDto | null>(null);

  // Expense submission form
  const [expenseCategory, setExpenseCategory] = useState('utilities');
  const [expenseVendor, setExpenseVendor] = useState('');
  const [expenseDesc, setExpenseDesc] = useState('');
  const [expenseAmountMinor, setExpenseAmountMinor] = useState(0);
  const [expenseAccountId, setExpenseAccountId] = useState('');
  const [paymentAccountId, setPaymentAccountId] = useState('');

  const loadVersion = useRef(0);
  const endpoint = `${schoolsEndpoint}/${encodeURIComponent(schoolId)}/fee-policies`;

  const load = useCallback(async (id: string) => {
    const version = ++loadVersion.current;
    setLoading(true);
    setError('');
    try {
      const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{ data: FeePolicyRecord[] }>(
        `${schoolsEndpoint}/${encodeURIComponent(id)}/fee-policies`
      );
      if (version === loadVersion.current) setPolicies(response.data);
    } catch (err) {
      if (version === loadVersion.current) {
        setPolicies([]);
        setError(message(err));
      }
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, []);

  const loadLedgerAndStatements = useCallback(async (id: string, stmtType: 'trial_balance' | 'income_statement' | 'balance_sheet') => {
    if (!id) return;
    setBusy(true);
    setError('');
    try {
      const [acctRes, reconRes, stmtRes] = await Promise.all([
        unifiedApiClient.requestAuthenticatedSchoolFlow<{ accounts: ChartAccountDto[] }>(
          `/api/v1/school-finance-accounting/accounts?schoolId=${encodeURIComponent(id)}`
        ),
        unifiedApiClient.requestAuthenticatedSchoolFlow<{ reconciliation: SubledgerReconciliationDto }>(
          `/api/v1/school-finance-accounting/reconciliation/subledger?schoolId=${encodeURIComponent(id)}`
        ),
        unifiedApiClient.requestAuthenticatedSchoolFlow<{ statement: Record<string, unknown> }>(
          `/api/v1/school-finance-accounting/statements/${stmtType}?schoolId=${encodeURIComponent(id)}`
        )
      ]);
      setAccounts(acctRes.accounts || []);
      setReconciliation(reconRes.reconciliation || null);
      setStatementData(stmtRes.statement || null);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const loadOperations = useCallback(async (id: string) => {
    if (!id) return;
    setBusy(true);
    setError('');
    try {
      const [expRes, payRes, disbRes, acctRes] = await Promise.all([
        unifiedApiClient.requestAuthenticatedSchoolFlow<{ expenses: ExpenseDto[] }>(
          `/api/v1/school-finance-accounting/expenses?schoolId=${encodeURIComponent(id)}`
        ),
        unifiedApiClient.requestAuthenticatedSchoolFlow<{ payrollRuns: PayrollRunDto[] }>(
          `/api/v1/school-finance-accounting/payroll?schoolId=${encodeURIComponent(id)}`
        ),
        unifiedApiClient.requestAuthenticatedSchoolFlow<{ disbursements: DisbursementDto[] }>(
          `/api/v1/school-finance-accounting/disbursements?schoolId=${encodeURIComponent(id)}`
        ),
        unifiedApiClient.requestAuthenticatedSchoolFlow<{ accounts: ChartAccountDto[] }>(
          `/api/v1/school-finance-accounting/accounts?schoolId=${encodeURIComponent(id)}`
        )
      ]);
      setExpenses(expRes.expenses || []);
      setPayrollRuns(payRes.payrollRuns || []);
      setDisbursements(disbRes.disbursements || []);
      setAccounts(acctRes.accounts || []);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const loadManagement = useCallback(async (id: string) => {
    if (!id) return;
    setBusy(true);
    setError('');
    try {
      const res = await unifiedApiClient.requestAuthenticatedSchoolFlow<{ dashboard: ManagementDashboardDto }>(
        `/api/v1/school-finance/management/dashboard?schoolId=${encodeURIComponent(id)}`
      );
      setManagementDashboard(res.dashboard);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const loadRuntimeStatus = useCallback(async (id: string) => {
    if (!id) return;
    try {
      const res = await unifiedApiClient.requestAuthenticatedSchoolFlow<{ report: RuntimeStatusReportDto }>(
        `/api/v1/school-finance/schools/${encodeURIComponent(id)}/f20-runtime-status?schoolInstanceId=${encodeURIComponent(id)}`
      );
      setRuntimeStatus(res.report);
    } catch {
      setRuntimeStatus(null);
    }
  }, []);

  useEffect(() => {
    let active = true;
    unifiedApiClient.requestAuthenticatedSchoolFlow<{ data: Array<{ id: string; name: string }> }>(schoolsEndpoint)
      .then(response => {
        if (!active) return;
        setSchools(response.data);
        if (response.data.length === 1) setSchoolId(response.data[0].id);
      })
      .catch(err => { if (active) setError(message(err)); })
      .finally(() => { if (active) setLoadingSchools(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!schoolId) return;
    if (activeTab === 'policies') void load(schoolId);
    if (activeTab === 'ledger') void loadLedgerAndStatements(schoolId, statementType);
    if (activeTab === 'operations') void loadOperations(schoolId);
    if (activeTab === 'management') void loadManagement(schoolId);
    if (activeTab === 'payments') void loadRuntimeStatus(schoolId);
    return () => { loadVersion.current += 1; };
  }, [schoolId, activeTab, statementType, load, loadLedgerAndStatements, loadOperations, loadManagement, loadRuntimeStatus]);

  const changeItem = (index: number, patch: Partial<FeePolicyItem>) => {
    setItems(current => current.map((item, i) => i === index ? { ...item, ...patch } : item));
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await unifiedApiClient.requestAuthenticatedSchoolFlow(endpoint, {
        method: 'POST',
        body: JSON.stringify({ academicSession, term, effectiveDate, currency, items })
      });
      setNotice('Fee policy version created. Principal approval is required before it can become effective.');
      setItems([emptyItem()]);
      await load(schoolId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const approve = async (id: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await unifiedApiClient.requestAuthenticatedSchoolFlow(`${endpoint}/${encodeURIComponent(id)}/approve`, { method: 'POST' });
      setNotice('Fee policy approved.');
      await load(schoolId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const resolveEffective = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const qs = new URLSearchParams({
        academicSession: lookupSession,
        term: lookupTerm,
        ...(lookupDate ? { asOfDate: lookupDate } : {})
      });
      const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{ data: EffectiveFeePolicyResolution }>(
        `${endpoint}/effective?${qs.toString()}`
      );
      setEffectiveResolution(response.data);
    } catch (err) {
      setEffectiveResolution(null);
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const submitSupersession = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!supersedeTargetId) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await unifiedApiClient.requestAuthenticatedSchoolFlow(
        `${endpoint}/${encodeURIComponent(supersedeTargetId)}/supersede`,
        {
          method: 'POST',
          body: JSON.stringify({
            action: supersedeAction,
            reason: supersedeReason,
            ...(supersedeAction === 'superseded' ? { supersededByPolicyId: replacementPolicyId } : {})
          })
        }
      );
      setNotice(supersedeAction === 'retired' ? 'Fee policy retired without modifying history.' : 'Fee policy superseded by replacement version.');
      setSupersedeTargetId(null);
      setSupersedeReason('');
      setReplacementPolicyId('');
      await load(schoolId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const seedDefaultCoa = async () => {
    if (!schoolId) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await unifiedApiClient.requestAuthenticatedSchoolFlow('/api/v1/school-finance-accounting/accounts/seed-default', {
        method: 'POST',
        body: JSON.stringify({ schoolId, currency })
      });
      setNotice('Default F11 School Chart of Accounts seeded.');
      await loadLedgerAndStatements(schoolId, statementType);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const runSubledgerBackfill = async () => {
    if (!schoolId) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
        postedCount: number;
        alreadyPostedCount: number;
      }>('/api/v1/school-finance-accounting/reconciliation/subledger/backfill', {
        method: 'POST',
        body: JSON.stringify({ schoolId })
      });
      setNotice(
        `Historical subledger-to-GL backfill completed: ${res.postedCount} newly consolidated, ${res.alreadyPostedCount} already consolidated.`
      );
      await loadLedgerAndStatements(schoolId, statementType);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const submitExpense = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!schoolId) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await unifiedApiClient.requestAuthenticatedSchoolFlow('/api/v1/school-finance-accounting/expenses', {
        method: 'POST',
        body: JSON.stringify({
          schoolId,
          category: expenseCategory,
          vendorName: expenseVendor,
          description: expenseDesc,
          amountMinor: expenseAmountMinor,
          currency,
          expenseAccountId,
          paymentAccountId
        })
      });
      setNotice('Expense submitted for independent maker-checker approval.');
      setExpenseVendor('');
      setExpenseDesc('');
      setExpenseAmountMinor(0);
      await loadOperations(schoolId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const decideExpense = async (expenseId: string, decision: 'approved' | 'rejected') => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await unifiedApiClient.requestAuthenticatedSchoolFlow(
        `/api/v1/school-finance-accounting/expenses/${encodeURIComponent(expenseId)}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({ decision })
        }
      );
      setNotice(`Expense ${decision} under Segregation of Duties enforcement.`);
      await loadOperations(schoolId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const authorizeDisbursement = async (disbursementId: string, decision: 'authorized' | 'rejected') => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await unifiedApiClient.requestAuthenticatedSchoolFlow(
        `/api/v1/school-finance-accounting/disbursements/${encodeURIComponent(disbursementId)}/authorize`,
        {
          method: 'POST',
          body: JSON.stringify({ decision })
        }
      );
      setNotice(`Disbursement ${decision}.`);
      await loadOperations(schoolId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const inputStyle = 'w-full rounded-lg border border-slate-600 bg-slate-950 p-2 text-sm text-slate-100';

  return (
    <section className="space-y-6 rounded-3xl border border-slate-800 bg-slate-900 p-6 text-slate-100 sm:p-8">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-2xl font-bold">School Finance (F11)</h1>
          <span className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-mono text-slate-300">
            school_finance · school-finance-v1@2.1.0
          </span>
        </div>
        <p className="text-sm text-slate-300">
          Authoritative F11 School Finance, Bursary and Accounting workspace covering fee policies, unified General Ledger accounting,
          subledger-to-GL reconciliation, expenses, payroll, disbursements, management oversight, and school settlement controls.
          School finances are strictly separate from Curriculum Server subscription billing.
        </p>
        <p className="text-xs text-amber-200">
          Online PSP checkout requires per-school SCME credentials and verified payment runtime provisioning.
          Core fee policies, manual accounting, and financial reporting remain operational without online PSP credentials.
        </p>
      </header>

      {error && <p role="alert" className="rounded-lg bg-red-950 p-3 text-sm text-red-200">{error}</p>}
      {notice && <p role="status" className="rounded-lg bg-emerald-950 p-3 text-sm text-emerald-200">{notice}</p>}

      <div className="flex flex-wrap items-end justify-between gap-4">
        <label className="block w-full max-w-md text-sm">
          School instance
          <select className={inputStyle} value={schoolId} disabled={loadingSchools || busy} onChange={e => {
            loadVersion.current += 1;
            setPolicies([]);
            setEffectiveResolution(null);
            setSupersedeTargetId(null);
            setNotice('');
            setError('');
            setSchoolId(e.target.value);
          }}>
            <option value="">{loadingSchools ? 'Loading schools...' : 'Select a school'}</option>
            {schools.map(school => <option key={school.id} value={school.id}>{school.name}</option>)}
          </select>
        </label>

        <nav aria-label="F11 School Finance modules" className="flex flex-wrap gap-2">
          {([
            ['policies', 'Fee Policies'],
            ['ledger', 'General Ledger & Statements'],
            ['operations', 'Expenses, Payroll & Disbursements'],
            ['management', 'Management Oversight'],
            ['payments', 'Settlement & SCME Providers']
          ] as Array<[WorkspaceTab, string]>).map(([tabKey, label]) => (
            <button
              key={tabKey}
              type="button"
              onClick={() => setActiveTab(tabKey)}
              className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                activeTab === tabKey
                  ? 'bg-sky-700 text-white'
                  : 'border border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
              }`}
            >
              {label}
            </button>
          ))}
        </nav>
      </div>

      {!loadingSchools && schools.length === 0 && !error && <p>No active school instances found.</p>}

      {schoolId && activeTab === 'policies' && (
        <>
          <form onSubmit={resolveEffective} className="space-y-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
            <h2 className="text-base font-semibold">Resolve effective approved fee policy</h2>
            <div className="grid gap-3 sm:grid-cols-4">
              <label className="text-sm">Academic session<input required maxLength={40} placeholder="2026/2027" className={inputStyle} value={lookupSession} onChange={e => setLookupSession(e.target.value)} /></label>
              <label className="text-sm">Term<input required maxLength={40} placeholder="First term" className={inputStyle} value={lookupTerm} onChange={e => setLookupTerm(e.target.value)} /></label>
              <label className="text-sm">Effective as of<input required type="date" className={inputStyle} value={lookupDate} onChange={e => setLookupDate(e.target.value)} /></label>
              <div className="flex items-end">
                <button type="submit" disabled={busy} className="w-full rounded-lg bg-sky-700 px-3 py-2 text-sm disabled:opacity-50">
                  Resolve policy
                </button>
              </div>
            </div>
            {effectiveResolution && (
              <div className="rounded-lg border border-slate-700 p-3 text-sm">
                {effectiveResolution.status === 'EFFECTIVE_POLICY_FOUND' && effectiveResolution.effectivePolicy ? (
                  <p className="text-emerald-200">
                    Active approved schedule: {effectiveResolution.effectivePolicy.academic_session} ·{' '}
                    {effectiveResolution.effectivePolicy.term} · Version {effectiveResolution.effectivePolicy.version} (Effective{' '}
                    {effectiveResolution.effectivePolicy.effective_date}, {effectiveResolution.effectivePolicy.currency})
                  </p>
                ) : (
                  <p className="text-amber-200">
                    No effective approved policy found for {effectiveResolution.academicSession} · {effectiveResolution.term} on{' '}
                    {effectiveResolution.asOfDate}.
                  </p>
                )}
              </div>
            )}
          </form>

          <div>
            <h2 className="mb-3 text-lg font-semibold">Fee policy versions</h2>
            <p className="mb-3 text-sm text-slate-400">Showing up to 200 most recent immutable versions.</p>
            {loading ? <p>Loading fee policies...</p> : policies.length === 0 && !error ? <p>No fee policies found.</p> : null}
            <div className="space-y-3">
              {policies.map(policy => {
                const eligibleReplacements = policies.filter(candidate =>
                  candidate.id !== policy.id &&
                  candidate.academic_session === policy.academic_session &&
                  candidate.term === policy.term &&
                  Boolean(candidate.approved_at) &&
                  !candidate.superseded_at
                );
                return (
                  <article key={policy.id} className="space-y-2 rounded-xl border border-slate-700 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-semibold">{policy.academic_session} · {policy.term} · Version {policy.version}</h3>
                      <span className="rounded border border-slate-600 px-2 py-0.5 text-xs text-slate-200">
                        {policyStatusLabel(policy)}
                      </span>
                    </div>
                    <p className="text-sm text-slate-300">
                      Effective {policy.effective_date} · {policy.currency} · {policy.approved_at ? 'Principal approved' : 'Awaiting principal approval'}
                      {policy.superseded_at ? ` · ${policy.supersession_action === 'retired' ? 'Retired' : 'Superseded'} (${policy.supersession_reason})` : ''}
                    </p>
                    <ul className="space-y-1 text-sm text-slate-300">
                      {policy.items.map((item, index) => (
                        <li key={index}>
                          {item.name}: {item.amountMinor} minor units ({item.category}, {item.compulsory ? 'compulsory' : 'optional'},
                          {' '}{item.residence}{item.grade ? `, grade ${item.grade}` : ''}{item.classId ? `, class ${item.classId}` : ''})
                        </li>
                      ))}
                    </ul>
                    <div className="flex flex-wrap gap-2">
                      {!policy.approved_at && (
                        <button type="button" disabled={busy} onClick={() => void approve(policy.id)}
                          className="rounded-lg bg-sky-700 px-3 py-2 text-sm disabled:opacity-50">
                          Approve as principal
                        </button>
                      )}
                      {policy.approved_at && !policy.superseded_at && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setSupersedeTargetId(policy.id);
                            setSupersedeAction(eligibleReplacements.length > 0 ? 'superseded' : 'retired');
                            setReplacementPolicyId(eligibleReplacements[0]?.id ?? '');
                            setSupersedeReason('');
                          }}
                          className="rounded-lg bg-slate-700 px-3 py-2 text-sm disabled:opacity-50"
                        >
                          Retire or supersede
                        </button>
                      )}
                    </div>
                    {supersedeTargetId === policy.id && (
                      <form onSubmit={submitSupersession} className="mt-3 space-y-2 rounded-lg border border-slate-600 bg-slate-950 p-3 text-sm">
                        <div className="grid gap-2 sm:grid-cols-2">
                          <label>
                            Action
                            <select className={inputStyle} value={supersedeAction} onChange={e => setSupersedeAction(e.target.value as 'retired' | 'superseded')}>
                              <option value="retired">Retire version</option>
                              <option value="superseded" disabled={eligibleReplacements.length === 0}>Supersede with approved version</option>
                            </select>
                          </label>
                          {supersedeAction === 'superseded' && (
                            <label>
                              Replacement version
                              <select required className={inputStyle} value={replacementPolicyId} onChange={e => setReplacementPolicyId(e.target.value)}>
                                {eligibleReplacements.map(rep => (
                                  <option key={rep.id} value={rep.id}>Version {rep.version} (Effective {rep.effective_date})</option>
                                ))}
                              </select>
                            </label>
                          )}
                        </div>
                        <label className="block">
                          Reason
                          <input required minLength={3} maxLength={500} className={inputStyle} value={supersedeReason} onChange={e => setSupersedeReason(e.target.value)} />
                        </label>
                        <div className="flex gap-2">
                          <button type="submit" disabled={busy} className="rounded-lg bg-amber-700 px-3 py-1.5 text-sm disabled:opacity-50">Confirm</button>
                          <button type="button" onClick={() => setSupersedeTargetId(null)} className="rounded-lg bg-slate-700 px-3 py-1.5 text-sm">Cancel</button>
                        </div>
                      </form>
                    )}
                  </article>
                );
              })}
            </div>
          </div>

          <form onSubmit={create} className="space-y-4 border-t border-slate-700 pt-5">
            <h2 className="text-lg font-semibold">Create a fee policy version</h2>
            <p className="text-sm text-slate-400">Versions cannot be edited or deleted. Create a new version for changes.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>Academic session<input required maxLength={40} className={inputStyle} value={academicSession} onChange={e => setAcademicSession(e.target.value)} /></label>
              <label>Term<input required maxLength={40} className={inputStyle} value={term} onChange={e => setTerm(e.target.value)} /></label>
              <label>Effective date<input required type="date" className={inputStyle} value={effectiveDate} onChange={e => setEffectiveDate(e.target.value)} /></label>
              <label>Currency code<input required pattern="[A-Za-z]{3}" maxLength={3} className={inputStyle} value={currency} onChange={e => setCurrency(e.target.value)} /></label>
            </div>
            {items.map((item, index) => (
              <fieldset key={index} className="grid gap-3 rounded-xl border border-slate-700 p-4 sm:grid-cols-2">
                <legend className="px-1">Fee item {index + 1}</legend>
                <label>Name<input required maxLength={120} className={inputStyle} value={item.name} onChange={e => changeItem(index, { name: e.target.value })} /></label>
                <label>Amount in minor units<input required type="number" min="1" step="1" className={inputStyle} value={item.amountMinor || ''} onChange={e => changeItem(index, { amountMinor: Number(e.target.value) })} /></label>
                <label>Category<select className={inputStyle} value={item.category} onChange={e => changeItem(index, { category: e.target.value as FeePolicyItem['category'], compulsory: e.target.value === 'tuition' ? true : item.compulsory })}>
                  <option value="tuition">Tuition</option><option value="levy">Levy</option><option value="sundry">Sundry</option><option value="elective">Elective service</option>
                </select></label>
                <label>Residence<select className={inputStyle} value={item.residence} onChange={e => changeItem(index, { residence: e.target.value as FeePolicyItem['residence'] })}>
                  <option value="all">All students</option><option value="day">Day</option><option value="boarding">Boarding</option>
                </select></label>
                <label>Grade (optional)<input maxLength={80} className={inputStyle} value={item.grade || ''} onChange={e => changeItem(index, { grade: e.target.value || null })} /></label>
                <label>Class ID (optional)<input className={inputStyle} value={item.classId || ''} onChange={e => changeItem(index, { classId: e.target.value || null })} /></label>
                <label className="flex items-center gap-2"><input type="checkbox" checked={item.compulsory} disabled={item.category === 'tuition'} onChange={e => changeItem(index, { compulsory: e.target.checked })} />Compulsory</label>
                {items.length > 1 && <button type="button" onClick={() => setItems(current => current.filter((_, i) => i !== index))} className="text-left text-sm text-red-300">Remove item</button>}
              </fieldset>
            ))}
            <div className="flex flex-wrap gap-3">
              <button type="button" disabled={items.length >= 100} onClick={() => setItems(current => [...current, emptyItem()])} className="rounded-lg bg-slate-700 px-4 py-2 text-sm disabled:opacity-50">Add fee item</button>
              <button type="submit" disabled={busy} className="rounded-lg bg-sky-700 px-4 py-2 text-sm disabled:opacity-50">Create version</button>
            </div>
          </form>
        </>
      )}

      {schoolId && activeTab === 'ledger' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
            <div>
              <h2 className="text-base font-semibold">Unified General Ledger &amp; Subledger Reconciliation</h2>
              <p className="text-xs text-slate-400">
                All student fee invoices, payments, split allocations, refunds, expenses, and payroll post atomically into school_finance.journal_entries.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy} onClick={() => void seedDefaultCoa()} className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-semibold">
                Seed Default Chart of Accounts
              </button>
              <button type="button" disabled={busy} onClick={() => void runSubledgerBackfill()} className="rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-semibold">
                Backfill Unposted Subledger Journals
              </button>
            </div>
          </div>

          {reconciliation && (
            <div className="grid gap-3 sm:grid-cols-4">
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-3">
                <p className="text-xs text-slate-400">Subledger Journals</p>
                <p className="mt-1 text-lg font-bold tabular-nums">{reconciliation.subledgerJournalCount}</p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-3">
                <p className="text-xs text-slate-400">Consolidated GL Journals</p>
                <p className="mt-1 text-lg font-bold tabular-nums">{reconciliation.consolidatedGlJournalCount}</p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-3">
                <p className="text-xs text-slate-400">Unposted Historical Rows</p>
                <p className="mt-1 text-lg font-bold tabular-nums">{reconciliation.unpostedSubledgerCount}</p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-3">
                <p className="text-xs text-slate-400">Reconciliation Status</p>
                <p className={`mt-1 text-sm font-bold ${reconciliation.reconciled ? 'text-emerald-300' : 'text-amber-300'}`}>
                  {reconciliation.reconciled ? 'Balanced & Reconciled' : `Variance: ${reconciliation.varianceMinor} minor`}
                </p>
              </div>
            </div>
          )}

          <div className="space-y-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Authoritative Financial Statements</h3>
              <div className="flex gap-2">
                {(['trial_balance', 'income_statement', 'balance_sheet'] as const).map(st => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setStatementType(st)}
                    className={`rounded-lg px-2.5 py-1 text-xs ${statementType === st ? 'bg-sky-700 text-white' : 'bg-slate-800 text-slate-300'}`}
                  >
                    {st.replace('_', ' ')}
                  </button>
                ))}
              </div>
            </div>
            {statementData ? (
              <pre className="max-h-72 overflow-auto rounded-lg bg-slate-950 p-3 text-xs text-slate-200">
                {JSON.stringify(statementData, null, 2)}
              </pre>
            ) : (
              <p className="text-xs text-slate-400">No financial statement data returned yet.</p>
            )}
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Chart of Accounts ({accounts.length})</h3>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {accounts.map(a => (
                <div key={a.id} className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs">
                  <p className="font-mono font-semibold text-sky-300">{a.accountCode}</p>
                  <p className="font-semibold text-white">{a.accountName}</p>
                  <p className="text-slate-400">{a.accountType} · {a.currency}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {schoolId && activeTab === 'operations' && (
        <div className="space-y-6">
          <form onSubmit={submitExpense} className="space-y-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
            <h2 className="text-base font-semibold">Submit School Expense (Maker-Checker Segregation of Duties)</h2>
            <p className="text-xs text-slate-400">
              Requester cannot approve their own expense; an independent approver is enforced server-side.
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="text-xs">Category<input required className={inputStyle} value={expenseCategory} onChange={e => setExpenseCategory(e.target.value)} /></label>
              <label className="text-xs">Vendor<input required className={inputStyle} value={expenseVendor} onChange={e => setExpenseVendor(e.target.value)} /></label>
              <label className="text-xs">Amount (minor units)<input required type="number" min="1" className={inputStyle} value={expenseAmountMinor || ''} onChange={e => setExpenseAmountMinor(Number(e.target.value))} /></label>
              <label className="text-xs sm:col-span-3">Description<input required className={inputStyle} value={expenseDesc} onChange={e => setExpenseDesc(e.target.value)} /></label>
              <label className="text-xs">Expense GL Account
                <select required className={inputStyle} value={expenseAccountId} onChange={e => setExpenseAccountId(e.target.value)}>
                  <option value="">Select expense account</option>
                  {accounts.filter(a => a.accountType === 'expense').map(a => (
                    <option key={a.id} value={a.id}>{a.accountCode} · {a.accountName}</option>
                  ))}
                </select>
              </label>
              <label className="text-xs">Payment Asset GL Account
                <select required className={inputStyle} value={paymentAccountId} onChange={e => setPaymentAccountId(e.target.value)}>
                  <option value="">Select asset account</option>
                  {accounts.filter(a => a.accountType === 'asset').map(a => (
                    <option key={a.id} value={a.id}>{a.accountCode} · {a.accountName}</option>
                  ))}
                </select>
              </label>
              <div className="flex items-end">
                <button type="submit" disabled={busy} className="w-full rounded-lg bg-sky-700 px-3 py-2 text-xs font-semibold">
                  Submit Expense
                </button>
              </div>
            </div>
          </form>

          <div className="grid gap-4 lg:grid-cols-3">
            <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950 p-4">
              <h3 className="text-sm font-semibold">Expenses ({expenses.length})</h3>
              {expenses.length === 0 ? <p className="text-xs text-slate-400">No expenses recorded.</p> : expenses.map(exp => (
                <article key={exp.id} className="space-y-1.5 rounded-lg border border-slate-800 p-2.5 text-xs">
                  <div className="flex justify-between font-semibold">
                    <span>{exp.vendorName}</span>
                    <span className="tabular-nums">{formatMinor(exp.amountMinor, exp.currency)}</span>
                  </div>
                  <p className="text-slate-400">{exp.category} · {exp.status}</p>
                  {exp.status === 'pending' && (
                    <div className="flex gap-2 pt-1">
                      <button type="button" disabled={busy} onClick={() => void decideExpense(exp.id, 'approved')} className="rounded bg-emerald-700 px-2 py-1 text-[11px]">Approve</button>
                      <button type="button" disabled={busy} onClick={() => void decideExpense(exp.id, 'rejected')} className="rounded bg-rose-800 px-2 py-1 text-[11px]">Reject</button>
                    </div>
                  )}
                </article>
              ))}
            </div>

            <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950 p-4">
              <h3 className="text-sm font-semibold">Payroll Runs ({payrollRuns.length})</h3>
              {payrollRuns.length === 0 ? <p className="text-xs text-slate-400">No payroll runs recorded.</p> : payrollRuns.map(pr => (
                <article key={pr.id} className="rounded-lg border border-slate-800 p-2.5 text-xs">
                  <div className="flex justify-between font-semibold">
                    <span>{pr.payPeriod}</span>
                    <span className="tabular-nums">{formatMinor(pr.totalNetMinor, pr.currency)}</span>
                  </div>
                  <p className="text-slate-400">Gross: {formatMinor(pr.totalGrossMinor, pr.currency)} · {pr.status}</p>
                </article>
              ))}
            </div>

            <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950 p-4">
              <h3 className="text-sm font-semibold">Disbursements ({disbursements.length})</h3>
              {disbursements.length === 0 ? <p className="text-xs text-slate-400">No disbursements recorded.</p> : disbursements.map(d => (
                <article key={d.id} className="space-y-1.5 rounded-lg border border-slate-800 p-2.5 text-xs">
                  <div className="flex justify-between font-semibold">
                    <span>{d.beneficiaryName}</span>
                    <span className="tabular-nums">{formatMinor(d.amountMinor, d.currency)}</span>
                  </div>
                  <p className="text-slate-400">{d.disbursementType} · {d.status}</p>
                  {d.status === 'pending' && (
                    <div className="flex gap-2 pt-1">
                      <button type="button" disabled={busy} onClick={() => void authorizeDisbursement(d.id, 'authorized')} className="rounded bg-emerald-700 px-2 py-1 text-[11px]">Authorize</button>
                      <button type="button" disabled={busy} onClick={() => void authorizeDisbursement(d.id, 'rejected')} className="rounded bg-rose-800 px-2 py-1 text-[11px]">Reject</button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          </div>
        </div>
      )}

      {schoolId && activeTab === 'management' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold">School Management &amp; Operations Financial Oversight</h2>
              <p className="text-xs text-slate-400">
                Aggregated fee collection performance, maker-checker approval queues, and unified ledger status.
              </p>
            </div>
            <button type="button" disabled={busy} onClick={() => void loadManagement(schoolId)} className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold">
              Refresh Oversight
            </button>
          </div>
          {managementDashboard ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-4">
                <p className="text-xs text-slate-400">Total Collected</p>
                <p className="mt-1 text-lg font-bold text-emerald-300 tabular-nums">
                  {formatMinor(managementDashboard.feeCollectionPerformance.totalCollectedMinor, managementDashboard.feeCollectionPerformance.currency)}
                </p>
                <p className="text-xs text-slate-400">
                  Rate: {managementDashboard.feeCollectionPerformance.collectionRatePercent}%
                </p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-4">
                <p className="text-xs text-slate-400">Outstanding Receivables</p>
                <p className="mt-1 text-lg font-bold text-amber-300 tabular-nums">
                  {formatMinor(managementDashboard.feeCollectionPerformance.totalOutstandingMinor, managementDashboard.feeCollectionPerformance.currency)}
                </p>
                <p className="text-xs text-slate-400">
                  Overdue invoices: {managementDashboard.feeCollectionPerformance.overdueInvoiceCount}
                </p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-4">
                <p className="text-xs text-slate-400">Pending Approvals</p>
                <p className="mt-1 text-sm font-semibold text-white">
                  {managementDashboard.approvalQueues.pendingExpensesCount} expenses · {managementDashboard.approvalQueues.pendingPayrollRunsCount} payroll · {managementDashboard.approvalQueues.pendingDisbursementsCount} disbursements
                </p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-4">
                <p className="text-xs text-slate-400">GL Consolidation Integrity</p>
                <p className={`mt-1 text-sm font-bold ${managementDashboard.subledgerToGlReconciliation.reconciled ? 'text-emerald-300' : 'text-amber-300'}`}>
                  {managementDashboard.subledgerToGlReconciliation.reconciled ? 'Reconciled' : 'Backfill Required'}
                </p>
              </div>
            </div>
          ) : (
            <p className="text-xs text-slate-400">Loading management oversight dashboard...</p>
          )}
        </div>
      )}

      {schoolId && activeTab === 'payments' && (
        <div className="space-y-6">
          {runtimeStatus && (
            <div className="rounded-xl border border-slate-700 bg-slate-950 p-4 text-xs space-y-1">
              <p className="font-semibold text-white">
                F11 School Payment Runtime Status: <span className="font-mono text-sky-300">{runtimeStatus.status}</span>
              </p>
              <p className="text-slate-300">
                Core manual operations: {runtimeStatus.readyForCoreSchoolFinance ? 'Available' : 'Unavailable'} · Online checkout: {runtimeStatus.readyForOnlineCheckout ? 'Active' : 'Fail-closed until provisioned'}
              </p>
              {runtimeStatus.blockingReasons.length > 0 && (
                <ul className="list-disc pl-5 text-amber-200">
                  {runtimeStatus.blockingReasons.map((reason, idx) => <li key={idx}>{reason}</li>)}
                </ul>
              )}
            </div>
          )}
          <SchoolSettlementAccounts key={schoolId} schoolId={schoolId} />
          <SchoolPaymentProvidersPanel key={`providers-${schoolId}`} schoolId={schoolId} />
        </div>
      )}
    </section>
  );
};
