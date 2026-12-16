import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, CreditCard, FileText, RefreshCw, Scale, ShieldCheck, Split } from 'lucide-react';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';
import { ReusableFeatureGateBanner, useInstanceFeatureRecord } from './ReusableFeatureGateBanner';

export interface BursaryMultiSplitWorkspaceProps {
  instanceId: string;
  schoolId: string;
}

export const BursaryMultiSplitWorkspace: React.FC<BursaryMultiSplitWorkspaceProps> = ({
  instanceId,
  schoolId
}) => {
  const { record: featureRecord, loading: featureLoading, error: featureError } =
    useInstanceFeatureRecord(instanceId, 'bursary_psp_multi_split');

  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Split Rule Builder
  const [ruleName, setRuleName] = useState('Tuition & PTA Development 85/15 Split');
  const [provider, setProvider] = useState<'paystack' | 'flutterwave' | 'opay'>('paystack');
  const [schoolBps, setSchoolBps] = useState(8500);
  const [ptaBps, setPtaBps] = useState(1500);

  // Invoice Form
  const [studentId, setStudentId] = useState('');
  const [invoiceAmountMinor, setInvoiceAmountMinor] = useState(15000000);

  // Payment Init
  const [selectedInvoiceId, setSelectedInvoiceId] = useState('');
  const [selectedRuleId, setSelectedRuleId] = useState('');
  const [payerEmail, setPayerEmail] = useState('guardian@school.edu.ng');
  const [checkoutInfo, setCheckoutInfo] = useState<Record<string, unknown> | null>(null);

  // Reconciliation
  const [settledMinor, setSettledMinor] = useState(15000000);

  const loadOverview = useCallback(async () => {
    if (!instanceId) return;
    setLoading(true);
    setError(null);
    try {
      const data = await reusableFeaturesClient.bursary.getOverview(instanceId, schoolId);
      setOverview(data);
      const invoicesList = Array.isArray(data.invoices) ? (data.invoices as Array<{ id?: unknown }>) : [];
      const rulesList = Array.isArray(data.allocationRules) ? (data.allocationRules as Array<{ id?: unknown }>) : [];
      if (!selectedInvoiceId && invoicesList.length > 0) setSelectedInvoiceId(String(invoicesList[0].id));
      if (!selectedRuleId && rulesList.length > 0) setSelectedRuleId(String(rulesList[0].id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Bursary PSP Multi-Split ledger.');
    } finally {
      setLoading(false);
    }
  }, [instanceId, schoolId, selectedInvoiceId, selectedRuleId]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const totalBps = Number(schoolBps) + Number(ptaBps);
  const bpsValid = totalBps === 10000;

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bpsValid) {
      setError(`Split shares must sum to exactly 10000 bps (100.00%); current sum is ${totalBps}.`);
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.bursary.createAllocationRule(instanceId, {
        schoolId,
        ruleName,
        provider,
        splitMode: 'percentage_bps',
        beneficiaries: [
          { beneficiaryCode: 'SCH-OPEX', beneficiaryName: 'School Operations Account', shareBps: Number(schoolBps), subaccountCode: 'ACCT_SCH_01' },
          { beneficiaryCode: 'PTA-DEV', beneficiaryName: 'PTA Capital Development', shareBps: Number(ptaBps), subaccountCode: 'ACCT_PTA_02' }
        ]
      });
      const rule = (res.rule ?? {}) as { id?: unknown; externalSplitSupported?: boolean };
      setSelectedRuleId(String(rule.id ?? ''));
      setNotice(
        `Allocation rule created (pending proprietor approval). External split supported by ${provider}: ${rule.externalSplitSupported ? 'Yes' : 'Internal Ledger Allocation'}.`
      );
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create split rule.');
    }
  };

  const handleApproveRule = async (ruleId: string) => {
    setError(null);
    setNotice(null);
    try {
      await reusableFeaturesClient.bursary.approveAllocationRule(instanceId, ruleId, {
        schoolId,
        decision: 'approved',
        notes: 'Approved via Proprietor Maker-Checker Console'
      });
      setNotice('Allocation rule approved by Proprietor.');
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval rejected (maker-checker or permission check).');
    }
  };

  const handleIssueInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.bursary.issueInvoice(instanceId, {
        schoolId,
        studentId,
        academicSession: '2026/2027',
        term: 'First Term',
        currency: 'NGN',
        dueDate: new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
        items: [{ itemCode: 'TUITION-T1', description: 'Term 1 Tuition & Levy', quantity: 1, unitAmountMinor: Number(invoiceAmountMinor) }]
      });
      const invoice = (res.invoice ?? {}) as { invoiceId?: unknown; invoiceNumber?: unknown };
      setSelectedInvoiceId(String(invoice.invoiceId ?? ''));
      setNotice(`Invoice ${String(invoice.invoiceNumber ?? '')} issued & posted to double-entry ledger.`);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to issue student invoice.');
    }
  };

  const handleInitializePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setCheckoutInfo(null);
    try {
      const res = await reusableFeaturesClient.bursary.initializePayment(instanceId, {
        schoolId,
        invoiceId: selectedInvoiceId,
        allocationRuleId: selectedRuleId,
        amountMinor: Number(invoiceAmountMinor),
        customerEmail: payerEmail,
        idempotencyKey: `pay-${selectedInvoiceId}-${Date.now()}`
      });
      const payment = (res.payment ?? null) as (Record<string, unknown> & { reference?: unknown; splitExecutionMode?: unknown }) | null;
      setCheckoutInfo(payment);
      setNotice(`PSP payment initialized (${String(payment?.reference ?? '')}). Execution mode: ${String(payment?.splitExecutionMode ?? '')}.`);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'PSP checkout initialization failed.');
    }
  };

  const handleRunReconciliation = async () => {
    setError(null);
    try {
      const res = await reusableFeaturesClient.bursary.runReconciliation(instanceId, {
        schoolId,
        provider,
        settledMinor: Number(settledMinor)
      });
      const rec = (res.reconciliation ?? {}) as { status?: unknown; discrepancyMinor?: unknown };
      setNotice(`Reconciliation status: ${String(rec.status ?? '')} (discrepancy: ${String(rec.discrepancyMinor ?? 0)} minor units).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reconciliation failed.');
    }
  };

  const handleRetryDeadLetter = async (id: string) => {
    setError(null);
    try {
      await reusableFeaturesClient.bursary.retryDeadLetter(instanceId, id);
      setNotice('Dead-letter webhook event retried and reconciled.');
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Dead-letter retry failed.');
    }
  };

  interface BursaryInvoiceRow {
    id: string;
    invoice_number: string;
    net_amount_minor: number | string;
    currency: string;
    status: string;
    [k: string]: unknown;
  }
  interface BursaryRuleRow {
    id: string;
    rule_name: string;
    provider: string;
    status: string;
    external_split_supported?: boolean;
    [k: string]: unknown;
  }
  interface BursaryJournalRow {
    id: string;
    source_type: string;
    total_debit_minor: number | string;
    total_credit_minor: number | string;
    currency: string;
    [k: string]: unknown;
  }
  interface BursaryReceiptRow {
    id: string;
    receipt_number: string;
    amount_minor: number | string;
    currency: string;
    [k: string]: unknown;
  }
  interface BursaryDeadLetterRow {
    id: string;
    provider: string;
    failure_reason: string;
    resolved?: boolean;
    [k: string]: unknown;
  }

  const invoices = (Array.isArray(overview?.invoices) ? overview.invoices : []) as BursaryInvoiceRow[];
  const rules = (Array.isArray(overview?.allocationRules) ? overview.allocationRules : []) as BursaryRuleRow[];
  const journals = (Array.isArray(overview?.ledgerJournals) ? overview.ledgerJournals : []) as BursaryJournalRow[];
  const receipts = (Array.isArray(overview?.receipts) ? overview.receipts : []) as BursaryReceiptRow[];
  const deadLetters = (Array.isArray(overview?.deadLetters) ? overview.deadLetters : []) as BursaryDeadLetterRow[];

  return (
    <div className="space-y-6">
      <ReusableFeatureGateBanner
        featureId="bursary_psp_multi_split"
        record={featureRecord}
        loading={featureLoading}
        error={featureError}
      />

      {error && (
        <div role="alert" className="rounded-xl border border-rose-800/70 bg-rose-950/50 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-800/70 bg-emerald-950/50 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Multi-Beneficiary Split Rule Builder */}
        <form onSubmit={handleCreateRule} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <Split className="w-4 h-4 text-indigo-400" />
              Multi-Beneficiary Split Rule (100.00% Invariant)
            </h3>
            <button
              type="button"
              onClick={() => void loadOverview()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          <label className="block space-y-1">
            <span className="text-slate-400">Rule Name</span>
            <input value={ruleName} onChange={e => setRuleName(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
          </label>
          <div className="grid grid-cols-3 gap-3">
            <label className="space-y-1">
              <span className="text-slate-400">PSP Provider</span>
              <select value={provider} onChange={e => setProvider(e.target.value as typeof provider)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white">
                <option value="paystack">Paystack (External Split)</option>
                <option value="flutterwave">Flutterwave (External Split)</option>
                <option value="opay">OPay (Internal Split Ledger)</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">School Share (bps)</span>
              <input type="number" value={schoolBps} onChange={e => setSchoolBps(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums" />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">PTA Share (bps)</span>
              <input type="number" value={ptaBps} onChange={e => setPtaBps(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums" />
            </label>
          </div>

          <div className={`rounded-lg border p-2.5 font-mono tabular-nums ${bpsValid ? 'border-emerald-800/60 bg-emerald-950/30 text-emerald-300' : 'border-rose-800/60 bg-rose-950/40 text-rose-300'}`}>
            Sum: {totalBps} / 10000 bps ({(totalBps / 100).toFixed(2)}%)
            {provider === 'opay' && ' · OPay routes to internal ledger split disbursement unless external gateway split is configured.'}
          </div>

          <button type="submit" disabled={!bpsValid} className="rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 px-4 py-2 font-semibold text-white">
            Propose Split Rule (Requires Proprietor Approval)
          </button>

          {rules.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-slate-800">
              {rules.map(r => (
                <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                  <div>
                    <div className="font-semibold text-white">{r.rule_name}</div>
                    <div className="text-[11px] text-slate-400">{r.provider} · {r.status} · External Split: {String(r.external_split_supported)}</div>
                  </div>
                  {r.status === 'pending_proprietor_approval' && (
                    <button type="button" onClick={() => void handleApproveRule(String(r.id))} className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-2.5 py-1 font-semibold text-white">
                      Proprietor Approve
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </form>

        {/* Student Invoice + Real PSP Checkout */}
        <div className="space-y-6">
          <form onSubmit={handleIssueInvoice} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <FileText className="w-4 h-4 text-sky-400" />
              Issue Student Invoice (Double-Entry AR Posting)
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Student UUID</span>
                <input required value={studentId} onChange={e => setStudentId(e.target.value)} placeholder="Student UUID..." className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Amount (kobo / minor units)</span>
                <input type="number" min={100} value={invoiceAmountMinor} onChange={e => setInvoiceAmountMinor(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums" />
              </label>
            </div>
            <button type="submit" className="rounded-xl bg-sky-600 hover:bg-sky-500 px-4 py-2 font-semibold text-white">
              Issue Student Invoice
            </button>
          </form>

          <form onSubmit={handleInitializePayment} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-emerald-400" />
              Initialize PSP Multi-Split Checkout
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Invoice</span>
                <select required value={selectedInvoiceId} onChange={e => setSelectedInvoiceId(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white">
                  <option value="">Select invoice...</option>
                  {invoices.map(inv => (
                    <option key={inv.id} value={inv.id}>
                      {inv.invoice_number} ({inv.net_amount_minor} {inv.currency} · {inv.status})
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Approved Split Rule</span>
                <select required value={selectedRuleId} onChange={e => setSelectedRuleId(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white">
                  <option value="">Select rule...</option>
                  {rules.map(r => (
                    <option key={r.id} value={r.id}>
                      {r.rule_name} ({r.status})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">Payer Email</span>
              <input type="email" required value={payerEmail} onChange={e => setPayerEmail(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            </label>
            <button type="submit" className="rounded-xl bg-emerald-600 hover:bg-emerald-500 px-4 py-2 font-semibold text-white">
              Initialize Live PSP Checkout
            </button>
            {checkoutInfo && (
              <div className="rounded-lg border border-emerald-700/60 bg-emerald-950/30 p-3 font-mono text-[11px] space-y-1">
                <div>Ref: {String(checkoutInfo.reference ?? '')}</div>
                <div>Mode: {String(checkoutInfo.splitExecutionMode ?? '')}</div>
                <div>Checkout URL: {String(checkoutInfo.authorizationUrl ?? '')}</div>
              </div>
            )}
          </form>
        </div>
      </div>

      {/* Double-Entry General Ledger & Reconciliation */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Scale className="w-4 h-4 text-indigo-400" />
            Immutable Double-Entry Ledger Journals (Debit = Credit)
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-slate-300">
              <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Event</th>
                  <th className="py-2 pr-3">Debit</th>
                  <th className="py-2 pr-3">Credit</th>
                  <th className="py-2">Currency</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {journals.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-6 text-center text-slate-400">No ledger journals posted yet.</td>
                  </tr>
                ) : (
                  journals.map(j => (
                    <tr key={j.id}>
                      <td className="py-2 pr-3">{j.source_type}</td>
                      <td className="py-2 pr-3 tabular-nums">{Number(j.total_debit_minor).toLocaleString()}</td>
                      <td className="py-2 pr-3 tabular-nums">{Number(j.total_credit_minor).toLocaleString()}</td>
                      <td className="py-2">{j.currency}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            Settlement Reconciliation, Dead-Letters &amp; Verifiable Receipts
          </h3>
          <div className="flex items-center gap-2">
            <input
              type="number"
              value={settledMinor}
              onChange={e => setSettledMinor(Number(e.target.value))}
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
            />
            <button type="button" onClick={() => void handleRunReconciliation()} className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 font-semibold text-white">
              Reconcile Settlement
            </button>
          </div>

          {deadLetters.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-semibold text-amber-300">Webhook Dead-Letter Queue ({deadLetters.length})</div>
              {deadLetters.map(dl => (
                <div key={dl.id} className="flex items-center justify-between rounded-lg border border-amber-800/50 bg-amber-950/20 p-2">
                  <span>{dl.provider}: {dl.failure_reason}</span>
                  {!dl.resolved && (
                    <button type="button" onClick={() => void handleRetryDeadLetter(dl.id)} className="rounded bg-amber-700 px-2 py-1 text-white">
                      Retry
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {receipts.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-semibold text-emerald-300">Verified Official Receipts ({receipts.length})</div>
              {receipts.map(r => (
                <div key={r.id} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]">
                  <span className="inline-flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /> {r.receipt_number}</span>
                  <span className="tabular-nums">{Number(r.amount_minor).toLocaleString()} {r.currency}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
