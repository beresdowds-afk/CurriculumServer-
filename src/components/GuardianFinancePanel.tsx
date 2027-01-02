import React, { useCallback, useEffect, useState } from 'react';
import { unifiedApiClient } from '../services/unifiedApiClient';
import type {
  StudentFinanceInvoiceDto,
  StudentFinancePaymentDto,
  StudentFinanceReceiptDto
} from './StudentFinancePanel';

export interface GuardianRefundStatusDto {
  refundId: string;
  transactionId: string;
  amountMinor: number;
  reason: string;
  status: string;
  providerRefundRef: string | null;
  settledAt: string | null;
}

export interface GuardianWardFinanceDto {
  studentId: string;
  wardName: string | null;
  canViewFinance: boolean;
  totals: {
    totalInvoicedMinor: number;
    totalPaidMinor: number;
    totalOutstandingMinor: number;
    currency: string;
  };
  invoices: StudentFinanceInvoiceDto[];
  receipts: StudentFinanceReceiptDto[];
  payments: StudentFinancePaymentDto[];
  refunds: GuardianRefundStatusDto[];
}

export interface GuardianFinancePanelProps {
  schoolId: string;
  applicationInstanceId?: string;
}

function formatMinor(amountMinor: number, currency: string): string {
  return `${currency} ${(amountMinor / 100).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export const GuardianFinancePanel: React.FC<GuardianFinancePanelProps> = ({
  schoolId,
  applicationInstanceId = ''
}) => {
  const [wards, setWards] = useState<GuardianWardFinanceDto[]>([]);
  const [selectedWardId, setSelectedWardId] = useState('');
  const [loading, setLoading] = useState(false);
  const [busyInvoiceId, setBusyInvoiceId] = useState<string | null>(null);
  const [provider, setProvider] = useState<'paystack' | 'flutterwave' | 'interswitch'>('paystack');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const loadWardsFinance = useCallback(async () => {
    if (!schoolId) return;
    setLoading(true);
    setError('');
    try {
      const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
        success: boolean;
        wards: GuardianWardFinanceDto[];
      }>(`/api/v1/school-finance/guardian/me/wards/finance?schoolId=${encodeURIComponent(schoolId)}`);
      const loaded = response.wards || [];
      setWards(loaded);
      if (!selectedWardId && loaded.length > 0) {
        setSelectedWardId(loaded[0].studentId);
      }
    } catch (err) {
      setWards([]);
      setError(
        err && typeof err === 'object' && 'error' in err && typeof err.error === 'string'
          ? err.error
          : 'Unable to load verified ward finance obligations from School Finance (F11).'
      );
    } finally {
      setLoading(false);
    }
  }, [schoolId, selectedWardId]);

  useEffect(() => {
    void loadWardsFinance();
  }, [loadWardsFinance]);

  const activeWard = wards.find(w => w.studentId === selectedWardId) || wards[0] || null;

  const initiatePayment = async (invoice: StudentFinanceInvoiceDto) => {
    if (!activeWard || !schoolId) return;
    setBusyInvoiceId(invoice.invoiceId);
    setError('');
    setNotice('');
    try {
      const idempotencyKey = `guard-pay-${invoice.invoiceId}-${Date.now()}`;
      const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
        success: boolean;
        payment: { reference?: string; authorizationUrl?: string; status?: string };
      }>(`/api/v1/school-finance/guardian/me/wards/${encodeURIComponent(activeWard.studentId)}/payments/initialize`, {
        method: 'POST',
        body: JSON.stringify({
          applicationInstanceId: applicationInstanceId || schoolId,
          schoolId,
          invoiceId: invoice.invoiceId,
          provider,
          amountMinor: invoice.balanceMinor,
          idempotencyKey
        })
      });
      setNotice(
        `Payment initiated via ${provider} (ref: ${response.payment?.reference || idempotencyKey}). Settlement requires verified webhook confirmation.`
      );
      await loadWardsFinance();
    } catch (err) {
      setError(
        err && typeof err === 'object' && 'error' in err && typeof err.error === 'string'
          ? err.error
          : 'Payment initiation failed. Ensure school SCME payment runtime is provisioned.'
      );
    } finally {
      setBusyInvoiceId(null);
    }
  };

  return (
    <section
      aria-label="Guardian School Finance Portal"
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-sm"
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3">
        <div>
          <h3 className="text-base font-bold text-slate-900">Verified Ward Fees, Payments &amp; Receipts (F11)</h3>
          <p className="text-xs text-slate-500">
            Access is restricted to verified guardian-ward relationships with explicit finance permission. School fees are separate from Curriculum Server platform billing.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Select verified ward"
            value={selectedWardId}
            onChange={e => setSelectedWardId(e.target.value)}
            className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800"
          >
            {wards.length === 0 ? <option value="">No finance-authorized wards</option> : null}
            {wards.map(w => (
              <option key={w.studentId} value={w.studentId}>
                {w.wardName || w.studentId}
              </option>
            ))}
          </select>
          <select
            aria-label="Payment provider"
            value={provider}
            onChange={e => setProvider(e.target.value as 'paystack' | 'flutterwave' | 'interswitch')}
            className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800"
          >
            <option value="paystack">Paystack</option>
            <option value="flutterwave">Flutterwave</option>
            <option value="interswitch">Interswitch</option>
          </select>
          <button
            type="button"
            onClick={() => void loadWardsFinance()}
            disabled={loading || !schoolId}
            className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">
          {notice}
        </p>
      )}

      {activeWard ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
              <p className="text-[11px] font-medium text-slate-500">Ward Total Billed</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-slate-900">
                {formatMinor(activeWard.totals.totalInvoicedMinor, activeWard.totals.currency)}
              </p>
            </div>
            <div className="rounded-xl border border-emerald-100 bg-emerald-50/70 p-3">
              <p className="text-[11px] font-medium text-emerald-700">Total Paid</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-emerald-900">
                {formatMinor(activeWard.totals.totalPaidMinor, activeWard.totals.currency)}
              </p>
            </div>
            <div className="rounded-xl border border-amber-100 bg-amber-50/70 p-3">
              <p className="text-[11px] font-medium text-amber-700">Outstanding Balance</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-amber-900">
                {formatMinor(activeWard.totals.totalOutstandingMinor, activeWard.totals.currency)}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600">Ward Fee Obligations</h4>
            {activeWard.invoices.length === 0 ? (
              <p className="text-xs text-slate-500">No invoices found for this verified ward.</p>
            ) : (
              <div className="space-y-2">
                {activeWard.invoices.map(inv => (
                  <article
                    key={inv.invoiceId}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 p-3 text-xs"
                  >
                    <div>
                      <p className="font-semibold text-slate-900">
                        {inv.invoiceNumber} · {inv.academicSession} ({inv.term})
                      </p>
                      <p className="text-slate-500">Due {inv.dueDate} · Status: {inv.status}</p>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="text-right tabular-nums">
                        <p className="font-bold text-slate-900">Balance: {formatMinor(inv.balanceMinor, inv.currency)}</p>
                        <p className="text-slate-500">
                          Paid {formatMinor(inv.paidAmountMinor, inv.currency)} / {formatMinor(inv.netAmountMinor, inv.currency)}
                        </p>
                      </div>
                      {inv.balanceMinor > 0 && (
                        <button
                          type="button"
                          disabled={busyInvoiceId === inv.invoiceId}
                          onClick={() => void initiatePayment(inv)}
                          className="rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                        >
                          {busyInvoiceId === inv.invoiceId ? 'Starting...' : 'Initiate Payment'}
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600">Receipts</h4>
              {activeWard.receipts.length === 0 ? (
                <p className="text-xs text-slate-500">No receipts yet.</p>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {activeWard.receipts.map(r => (
                    <li key={r.receiptId} className="rounded-lg border border-slate-200 p-2">
                      <div className="font-semibold">{r.receiptNumber}</div>
                      <div className="text-slate-500 tabular-nums">{formatMinor(r.amountMinor, r.currency)}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600">Payment History</h4>
              {activeWard.payments.length === 0 ? (
                <p className="text-xs text-slate-500">No transactions yet.</p>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {activeWard.payments.map(p => (
                    <li key={p.transactionId} className="rounded-lg border border-slate-200 p-2">
                      <div className="font-semibold">{p.reference}</div>
                      <div className="text-slate-500 tabular-nums">
                        {formatMinor(p.amountMinor, p.currency)} · {p.status}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600">Refund Status</h4>
              {activeWard.refunds.length === 0 ? (
                <p className="text-xs text-slate-500">No refunds recorded.</p>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {activeWard.refunds.map(rf => (
                    <li key={rf.refundId} className="rounded-lg border border-slate-200 p-2">
                      <div className="font-semibold">{rf.status}</div>
                      <div className="text-slate-500 tabular-nums">
                        {formatMinor(rf.amountMinor, activeWard.totals.currency)} · {rf.reason}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      ) : (
        <p className="text-xs text-slate-500">
          Only guardians with verified school identity bindings and active <code className="font-mono">can_view_finance</code> authorization can view ward fee records or initiate payments.
        </p>
      )}
    </section>
  );
};
