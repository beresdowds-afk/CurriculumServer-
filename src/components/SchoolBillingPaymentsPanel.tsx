import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  FileText,
  RefreshCw,
  RotateCcw,
  Scale,
  ShieldCheck
} from 'lucide-react';
import type {
  CsibprAuditEvent,
  CsibprAuthorizedProviderRecord,
  CsibprBillingCategory,
  CsibprBillingSummaryReport,
  CsibprF20AccountingOutboxEvent,
  CsibprPaymentTransaction,
  CsibprProviderCode,
  CsibprReconciliationEntry,
  CsibprRuntimeReadinessReport,
  CsibprSchoolInvoice
} from '../../packages/shared-types/src/csibpr';
import { csibprClient } from '../services/csibprClient';

export interface SchoolBillingPaymentsPanelProps {
  readonly schoolId: string;
  readonly schoolName?: string;
  readonly currentUserRole: string;
  readonly initialReadiness?: CsibprRuntimeReadinessReport | null;
  readonly initialProviders?: readonly CsibprAuthorizedProviderRecord[];
  readonly initialInvoices?: readonly CsibprSchoolInvoice[];
  readonly initialTransactions?: readonly CsibprPaymentTransaction[];
  readonly initialSummary?: CsibprBillingSummaryReport | null;
  readonly initialOutbox?: readonly CsibprF20AccountingOutboxEvent[];
  readonly initialReconciliation?: readonly CsibprReconciliationEntry[];
  readonly initialAuditEvents?: readonly CsibprAuditEvent[];
}

function formatMoney(minor: number, currency = 'NGN'): string {
  const major = minor / 100;
  try {
    return new Intl.NumberFormat('en-NG', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2
    }).format(major);
  } catch {
    return `${currency} ${major.toFixed(2)}`;
  }
}

function statusTone(status: string): string {
  switch (status) {
    case 'paid':
    case 'succeeded':
    case 'posted':
    case 'matched':
    case 'active':
    case 'ready':
      return 'border-emerald-300 bg-emerald-50 text-emerald-800';
    case 'issued':
    case 'partially_paid':
    case 'initialized':
    case 'pending_verification':
    case 'pending':
    case 'auto_updated_from_provider':
      return 'border-indigo-300 bg-indigo-50 text-indigo-800';
    case 'failed':
    case 'disputed':
    case 'amount_mismatch':
    case 'missing_at_provider':
    case 'f20_unavailable':
    case 'voided':
    case 'flagged_for_bursar_review':
    case 'degraded':
      return 'border-amber-300 bg-amber-50 text-amber-900';
    default:
      return 'border-slate-300 bg-slate-50 text-slate-700';
  }
}

export const SchoolBillingPaymentsPanel: React.FC<SchoolBillingPaymentsPanelProps> = ({
  schoolId,
  schoolName = 'School Instance',
  currentUserRole,
  initialReadiness = null,
  initialProviders = [],
  initialInvoices = [],
  initialTransactions = [],
  initialSummary = null,
  initialOutbox = [],
  initialReconciliation = [],
  initialAuditEvents = []
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [readiness, setReadiness] = useState<CsibprRuntimeReadinessReport | null>(initialReadiness);
  const [providers, setProviders] = useState<readonly CsibprAuthorizedProviderRecord[]>(initialProviders);
  const [invoices, setInvoices] = useState<readonly CsibprSchoolInvoice[]>(initialInvoices);
  const [transactions, setTransactions] = useState<readonly CsibprPaymentTransaction[]>(initialTransactions);
  const [summary, setSummary] = useState<CsibprBillingSummaryReport | null>(initialSummary);
  const [outboxEvents, setOutboxEvents] = useState<readonly CsibprF20AccountingOutboxEvent[]>(initialOutbox);
  const [reconEntries, setReconEntries] = useState<readonly CsibprReconciliationEntry[]>(initialReconciliation);
  const [auditEvents, setAuditEvents] = useState<readonly CsibprAuditEvent[]>(initialAuditEvents);

  // Create invoice form
  const [invCategory, setInvCategory] = useState<CsibprBillingCategory>('tuition_fee');
  const [invDescription, setInvDescription] = useState('');
  const [invPayerName, setInvPayerName] = useState('');
  const [invPayerEmail, setInvPayerEmail] = useState('');
  const [invAmountMajor, setInvAmountMajor] = useState('');
  const [invDueDate, setInvDueDate] = useState(() =>
    new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10)
  );
  const [selectedProviderCode, setSelectedProviderCode] = useState<string>('');

  const loadData = useCallback(async () => {
    if (!schoolId) return;
    setLoading(true);
    setError(null);
    try {
      const [r, provs, invs, txs, rep, ob, rec, aud] = await Promise.all([
        csibprClient.getReadiness(),
        csibprClient.listProviders(),
        csibprClient.listInvoices(),
        csibprClient.listTransactions(),
        csibprClient.getSummaryReport(),
        csibprClient.listF20Outbox(),
        csibprClient.listReconciliationEntries(),
        csibprClient.listAuditEvents(30)
      ]);
      setReadiness(r);
      setProviders(provs);
      setInvoices(invs);
      setTransactions(txs);
      setSummary(rep);
      setOutboxEvents(ob);
      setReconEntries(rec);
      setAuditEvents(aud);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load school billing runtime data.');
    } finally {
      setLoading(false);
    }
  }, [schoolId]);

  useEffect(() => {
    if (!initialReadiness && initialInvoices.length === 0 && initialProviders.length === 0) {
      void loadData();
    }
  }, [initialReadiness, initialInvoices.length, initialProviders.length, loadData]);

  const handleCreateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    const major = Number.parseFloat(invAmountMajor);
    if (!invDescription.trim() || !invPayerName.trim() || !Number.isFinite(major) || major <= 0) {
      setError('Enter a billing description, payer name, and valid positive amount.');
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const amountMinor = Math.round(major * 100);
      await csibprClient.createInvoice({
        payerType: 'parent_guardian',
        payerReferenceId: `payer-${Date.now()}`,
        payerName: invPayerName.trim(),
        payerEmail: invPayerEmail.trim() || null,
        dueDate: invDueDate,
        status: 'issued',
        lineItems: [
          {
            description: invDescription.trim(),
            category: invCategory,
            quantity: 1,
            unitAmountMinor: amountMinor
          }
        ]
      });
      setInvDescription('');
      setInvPayerName('');
      setInvPayerEmail('');
      setInvAmountMajor('');
      setNotice('School invoice issued and recorded in CSIBPR.');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create invoice.');
    }
  };

  const handleCollectInvoice = async (invoice: CsibprSchoolInvoice) => {
    setError(null);
    setNotice(null);
    try {
      const providerCode = selectedProviderCode
        ? (selectedProviderCode as CsibprProviderCode)
        : undefined;
      const result = await csibprClient.initiatePaymentCollection({
        invoiceId: invoice.id,
        amountMinor: invoice.balanceDueMinor,
        currency: invoice.currency,
        payerEmail: invoice.payerEmail || 'billing@school.local',
        payerName: invoice.payerName,
        narration: `${invoice.invoiceNumber} — ${invoice.lineItems[0]?.description ?? 'School Billing'}`,
        providerCode,
        allowFallback: true,
        idempotencyKey: `collect-${invoice.id}-${invoice.balanceDueMinor}-${Date.now()}`
      });
      setNotice(
        `Collection initialized via ${result.transaction.providerCode} (${result.transaction.transactionReference}). Independent verification is required before settlement.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to initiate payment collection.');
    }
  };

  const handleVerifyTransaction = async (reference: string) => {
    setError(null);
    setNotice(null);
    try {
      const result = await csibprClient.verifyTransaction(reference);
      setNotice(
        `Provider verification completed for ${reference}: status is ${result.transaction.status.toUpperCase()}.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Provider verification failed.');
    }
  };

  const handleRefundTransaction = async (tx: CsibprPaymentTransaction) => {
    setError(null);
    setNotice(null);
    try {
      const remaining = tx.amountMinor - tx.refundedAmountMinor;
      const result = await csibprClient.initiateRefund({
        transactionId: tx.id,
        amountMinor: remaining,
        reason: `Authorized refund by ${currentUserRole}`,
        idempotencyKey: `refund-${tx.id}-${remaining}`
      });
      setNotice(`Refund executed (${result.providerRefundRef}) and queued for F11 ledger reversal.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Refund failed.');
    }
  };

  const handleRunReconciliation = async () => {
    setError(null);
    setNotice(null);
    try {
      const run = await csibprClient.runReconciliation();
      setNotice(
        `Reconciliation complete: ${run.matchedCount} matched, ${run.discrepancyCount} discrepancies flagged, ${run.autoUpdatedCount} statuses refreshed.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reconciliation run failed.');
    }
  };

  const handleRetryOutbox = async () => {
    setError(null);
    setNotice(null);
    try {
      const retried = await csibprClient.retryF20Outbox();
      const postedCount = retried.filter(e => e.status === 'posted').length;
      setNotice(
        `F11 Accounting Outbox retry processed ${retried.length} item(s): ${postedCount} posted.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'F11 outbox retry failed.');
    }
  };

  const currency = summary?.currency ?? 'NGN';
  const totalInvoices = summary
    ? Object.values(summary.invoiceCountByStatus).reduce((sum, n) => sum + n, 0)
    : invoices.length;

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col gap-3 border-b border-slate-200 pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-slate-700" />
            <h2 className="text-base font-semibold text-slate-900">
              School Billing &amp; Payments Runtime (CSIBPR — F21.1 / F21.6 / F21.7)
            </h2>
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Dedicated school-instance billing execution for {schoolName}. Provider credentials stay
            isolated server-side in Secret Manager; all settlements post to F11 School Finance.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleRunReconciliation()}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Scale className="h-3.5 w-3.5" />
            Run Reconciliation
          </button>
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-700" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="flex items-start gap-2 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 text-xs text-emerald-900">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
          <span>{notice}</span>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Total Billed (Active Invoices)</div>
          <div className="mt-1 text-xl font-semibold tabular-nums text-slate-900">
            {formatMoney(summary?.totalInvoicedMinor ?? 0, currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500">{totalInvoices} invoice(s)</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Verified Collections</div>
          <div className="mt-1 text-xl font-semibold tabular-nums text-emerald-800">
            {formatMoney(summary?.totalCollectedMinor ?? 0, currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Refunded: {formatMoney(summary?.totalRefundedMinor ?? 0, currency)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Outstanding Balance</div>
          <div className="mt-1 text-xl font-semibold tabular-nums text-slate-900">
            {formatMoney(summary?.totalOutstandingMinor ?? 0, currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Unresolved discrepancies: {summary?.unresolvedDiscrepancyCount ?? 0}
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Runtime &amp; F11 Sync</div>
          <div className="mt-1 flex items-center gap-2">
            <span
              className={`rounded border px-2 py-0.5 text-xs font-semibold uppercase ${statusTone(
                readiness ? (readiness.ready ? 'ready' : 'degraded') : 'pending'
              )}`}
            >
              {readiness ? (readiness.ready ? 'Ready' : 'Degraded') : 'Checking'}
            </span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Pending F11 postings:{' '}
            {summary?.pendingF20OutboxCount ?? outboxEvents.filter(e => e.status !== 'posted').length}
          </div>
        </div>
      </div>

      {/* Authorized School Payment Providers & Honest Capability Matrix */}
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <CreditCard className="h-4 w-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">
              Authorized School Payment Providers
            </h3>
          </div>
          <span className="text-xs text-slate-500">
            Discovered from Provisioner / SCME ({readiness?.schoolInstance.providerEnvironment ?? 'sandbox'})
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <th className="px-4 py-2 font-semibold">Provider</th>
                <th className="px-4 py-2 font-semibold">Routing</th>
                <th className="px-4 py-2 font-semibold">Credentials</th>
                <th className="px-4 py-2 font-semibold">Checkout</th>
                <th className="px-4 py-2 font-semibold">Verify</th>
                <th className="px-4 py-2 font-semibold">Webhook</th>
                <th className="px-4 py-2 font-semibold">Refund</th>
                <th className="px-4 py-2 font-semibold">Disbursement</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {providers.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-6 text-center text-slate-500">
                    No active payment service providers provisioned for this school instance yet.
                  </td>
                </tr>
              ) : (
                providers.map(p => (
                  <tr key={p.providerCode}>
                    <td className="px-4 py-2 font-semibold text-slate-900">{p.displayName}</td>
                    <td className="px-4 py-2 text-slate-700">
                      {p.isPrimary ? 'Primary' : `Fallback #${p.fallbackPriority}`}
                    </td>
                    <td className="px-4 py-2">
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${statusTone(
                          p.credentialStatus
                        )}`}
                      >
                        {p.credentialStatus}
                      </span>
                    </td>
                    <td className="px-4 py-2">{p.capabilities.supportsCheckoutCollection ? 'Yes' : 'No'}</td>
                    <td className="px-4 py-2">{p.capabilities.supportsTransactionVerification ? 'Yes' : 'No'}</td>
                    <td className="px-4 py-2">{p.capabilities.supportsWebhookVerification ? 'Yes' : 'No'}</td>
                    <td className="px-4 py-2">{p.capabilities.supportsRefunds ? 'Yes' : 'No'}</td>
                    <td className="px-4 py-2">
                      {p.capabilities.supportsSingleDisbursement ? 'Yes' : 'No'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* F21.1 Create & Manage School Invoices */}
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">
              School Invoices &amp; Payment Collection Requests
            </h3>
          </div>
        </div>
        <form
          onSubmit={e => void handleCreateInvoice(e)}
          className="grid grid-cols-1 gap-3 border-b border-slate-200 bg-slate-50/70 p-4 sm:grid-cols-6"
        >
          <select
            value={invCategory}
            onChange={e => setInvCategory(e.target.value as CsibprBillingCategory)}
            aria-label="Invoice category"
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          >
            <option value="tuition_fee">Tuition Fee</option>
            <option value="boarding_fee">Boarding Fee</option>
            <option value="transport_fee">Transport Fee</option>
            <option value="examination_fee">Examination Fee</option>
            <option value="library_fee">Library Fee</option>
            <option value="pta_levy">PTA Levy</option>
            <option value="school_service">School Service</option>
            <option value="other_school_billing">Other School Billing</option>
          </select>
          <input
            type="text"
            placeholder="Billing description"
            value={invDescription}
            onChange={e => setInvDescription(e.target.value)}
            required
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          />
          <input
            type="text"
            placeholder="Payer name"
            value={invPayerName}
            onChange={e => setInvPayerName(e.target.value)}
            required
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          />
          <input
            type="email"
            placeholder="Payer email"
            value={invPayerEmail}
            onChange={e => setInvPayerEmail(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          />
          <input
            type="number"
            min="1"
            step="0.01"
            placeholder={`Amount (${currency})`}
            value={invAmountMajor}
            onChange={e => setInvAmountMajor(e.target.value)}
            required
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 tabular-nums"
          />
          <button
            type="submit"
            className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Issue Invoice
          </button>
          <div className="sm:col-span-6 flex flex-wrap items-center gap-3 text-xs text-slate-600">
            <label className="inline-flex items-center gap-1.5">
              <span>Due Date:</span>
              <input
                type="date"
                value={invDueDate}
                onChange={e => setInvDueDate(e.target.value)}
                className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900"
              />
            </label>
            <label className="inline-flex items-center gap-1.5">
              <span>Collection Provider:</span>
              <select
                value={selectedProviderCode}
                onChange={e => setSelectedProviderCode(e.target.value)}
                className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900"
              >
                <option value="">Auto (Primary + Fallback)</option>
                {providers
                  .filter(p => p.enabled && p.capabilities.supportsCheckoutCollection)
                  .map(p => (
                    <option key={p.providerCode} value={p.providerCode}>
                      {p.displayName}
                    </option>
                  ))}
              </select>
            </label>
          </div>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <th className="px-4 py-2 font-semibold">Invoice #</th>
                <th className="px-4 py-2 font-semibold">Payer &amp; Summary</th>
                <th className="px-4 py-2 font-semibold">Total</th>
                <th className="px-4 py-2 font-semibold">Balance</th>
                <th className="px-4 py-2 font-semibold">Status</th>
                <th className="px-4 py-2 font-semibold text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {invoices.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                    No school billing invoices issued yet.
                  </td>
                </tr>
              ) : (
                invoices.map(inv => (
                  <tr key={inv.id}>
                    <td className="px-4 py-2 font-mono text-[11px] font-medium text-slate-900">
                      {inv.invoiceNumber}
                    </td>
                    <td className="px-4 py-2">
                      <div className="font-medium text-slate-900">{inv.payerName}</div>
                      <div className="text-[11px] text-slate-500">
                        {inv.lineItems[0]?.description ?? `${inv.lineItems.length} line item(s)`}
                      </div>
                    </td>
                    <td className="px-4 py-2 tabular-nums text-slate-900">
                      {formatMoney(inv.totalAmountMinor, inv.currency)}
                    </td>
                    <td className="px-4 py-2 tabular-nums font-medium text-slate-900">
                      {formatMoney(inv.balanceDueMinor, inv.currency)}
                    </td>
                    <td className="px-4 py-2">
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[11px] font-semibold ${statusTone(
                          inv.status
                        )}`}
                      >
                        {inv.status}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-right">
                      {inv.balanceDueMinor > 0 && inv.status !== 'voided' && (
                        <button
                          type="button"
                          onClick={() => void handleCollectInvoice(inv)}
                          className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-50"
                        >
                          Collect Payment
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Transactions Table */}
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-4 py-3">
          <h3 className="text-sm font-semibold text-slate-900">
            Payment Transactions &amp; Independent Provider Verification
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <th className="px-4 py-2 font-semibold">Reference</th>
                <th className="px-4 py-2 font-semibold">Provider</th>
                <th className="px-4 py-2 font-semibold">Amount</th>
                <th className="px-4 py-2 font-semibold">Status</th>
                <th className="px-4 py-2 font-semibold">F11 Journal</th>
                <th className="px-4 py-2 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {transactions.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                    No payment transactions recorded yet.
                  </td>
                </tr>
              ) : (
                transactions.map(tx => (
                  <tr key={tx.id}>
                    <td className="px-4 py-2 font-mono text-[11px] text-slate-900">
                      {tx.transactionReference}
                    </td>
                    <td className="px-4 py-2 uppercase text-slate-700">{tx.providerCode}</td>
                    <td className="px-4 py-2 tabular-nums font-medium text-slate-900">
                      {formatMoney(tx.amountMinor, tx.currency)}
                    </td>
                    <td className="px-4 py-2">
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[11px] font-semibold ${statusTone(
                          tx.status
                        )}`}
                      >
                        {tx.status}
                      </span>
                    </td>
                    <td className="px-4 py-2 font-mono text-[11px] text-slate-600">
                      {tx.f20JournalEntryId || '—'}
                    </td>
                    <td className="px-4 py-2 text-right space-x-2">
                      {['initialized', 'pending_verification'].includes(tx.status) && (
                        <button
                          type="button"
                          onClick={() => void handleVerifyTransaction(tx.transactionReference)}
                          className="rounded border border-indigo-300 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-800 hover:bg-indigo-100"
                        >
                          Verify
                        </button>
                      )}
                      {tx.status === 'succeeded' && tx.refundedAmountMinor < tx.amountMinor && (
                        <button
                          type="button"
                          onClick={() => void handleRefundTransaction(tx)}
                          className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Refund
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Reconciliation & F20 Outbox Grid */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-lg border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <h3 className="text-sm font-semibold text-slate-900">
              Reconciliation Entries ({reconEntries.length})
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="px-3 py-2 font-semibold">Reference</th>
                  <th className="px-3 py-2 font-semibold">Result</th>
                  <th className="px-3 py-2 font-semibold">Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {reconEntries.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-3 py-5 text-center text-slate-500">
                      No reconciliation runs recorded yet.
                    </td>
                  </tr>
                ) : (
                  reconEntries.slice(0, 10).map(entry => (
                    <tr key={entry.id}>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-900">
                        {entry.transactionReference}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusTone(
                            entry.resolutionAction
                          )}`}
                        >
                          {entry.resolutionAction}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-slate-600">{entry.notes || 'Matched'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-lg border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <h3 className="text-sm font-semibold text-slate-900">
              F11 Double-Entry Accounting Outbox ({outboxEvents.length})
            </h3>
            <button
              type="button"
              onClick={() => void handleRetryOutbox()}
              className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
            >
              Retry Pending
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="px-3 py-2 font-semibold">Event</th>
                  <th className="px-3 py-2 font-semibold">Reference</th>
                  <th className="px-3 py-2 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {outboxEvents.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-3 py-5 text-center text-slate-500">
                      No pending F11 accounting events.
                    </td>
                  </tr>
                ) : (
                  outboxEvents.slice(0, 10).map(evt => (
                    <tr key={evt.id}>
                      <td className="px-3 py-2 font-medium text-slate-900">{evt.eventType}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-700">
                        {evt.sourceReferenceId}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusTone(
                            evt.status
                          )}`}
                        >
                          {evt.status}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* Audit Trail Preview */}
      {auditEvents.length > 0 && (
        <section className="rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3">
            <h3 className="text-sm font-semibold text-slate-900">
              Recent CSIBPR Audit Events ({auditEvents.length})
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="px-4 py-2 font-semibold">Time</th>
                  <th className="px-4 py-2 font-semibold">Action</th>
                  <th className="px-4 py-2 font-semibold">Actor</th>
                  <th className="px-4 py-2 font-semibold">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {auditEvents.slice(0, 8).map(ev => (
                  <tr key={ev.id}>
                    <td className="px-4 py-2 font-mono text-[11px] text-slate-600">
                      {ev.recordedAt.slice(0, 19).replace('T', ' ')} UTC
                    </td>
                    <td className="px-4 py-2 font-medium text-slate-900">{ev.action}</td>
                    <td className="px-4 py-2 text-slate-700">{ev.actorRole}</td>
                    <td className="px-4 py-2 uppercase text-[11px] text-slate-600">{ev.outcome}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
};
