import React, { useCallback, useEffect, useState } from 'react';
import { unifiedApiClient } from '../services/unifiedApiClient';

export interface StudentFinanceInvoiceDto {
  invoiceId: string;
  invoiceNumber: string;
  studentId: string;
  academicSession: string;
  term: string;
  currency: string;
  grossAmountMinor: number;
  netAmountMinor: number;
  paidAmountMinor: number;
  balanceMinor: number;
  status: string;
  dueDate: string;
  issuedAt: string;
}

export interface StudentFinanceReceiptDto {
  receiptId: string;
  receiptNumber: string;
  invoiceId: string;
  transactionId: string;
  studentId: string;
  amountMinor: number;
  currency: string;
  verificationHash: string;
  issuedAt: string;
}

export interface StudentFinancePaymentDto {
  transactionId: string;
  invoiceId: string;
  studentId: string;
  provider: string;
  reference: string;
  amountMinor: number;
  currency: string;
  status: string;
  createdAt: string;
}

export interface StudentSelfFinanceSummaryDto {
  suite: 'student_facing';
  canonicalFeatureId: 'school_finance';
  canonicalFeatureCode: 'F11' | 'F20';
  schoolId: string;
  studentId: string;
  totals: {
    totalInvoicedMinor: number;
    totalPaidMinor: number;
    totalOutstandingMinor: number;
    currency: string;
  };
  invoices: StudentFinanceInvoiceDto[];
  receipts: StudentFinanceReceiptDto[];
  payments: StudentFinancePaymentDto[];
}

export interface StudentFinancePanelProps {
  schoolId: string;
}

function formatMinor(amountMinor: number, currency: string): string {
  return `${currency} ${(amountMinor / 100).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export const StudentFinancePanel: React.FC<StudentFinancePanelProps> = ({ schoolId }) => {
  const [summary, setSummary] = useState<StudentSelfFinanceSummaryDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const loadSummary = useCallback(async () => {
    if (!schoolId) return;
    setLoading(true);
    setError('');
    try {
      const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
        success: boolean;
        summary: StudentSelfFinanceSummaryDto;
      }>(`/api/v1/school-finance/student/me/summary?schoolId=${encodeURIComponent(schoolId)}`);
      setSummary(response.summary);
    } catch (err) {
      setSummary(null);
      setError(
        err && typeof err === 'object' && 'error' in err && typeof err.error === 'string'
          ? err.error
          : 'Unable to load your student fee obligations from School Finance (F11).'
      );
    } finally {
      setLoading(false);
    }
  }, [schoolId]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  return (
    <section
      aria-label="Student School Finance Portal"
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-sm"
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3">
        <div>
          <h3 className="text-base font-bold text-slate-900">My School Fees &amp; Receipts (F11)</h3>
          <p className="text-xs text-slate-500">
            Strictly scoped to your authenticated student identity. School fee records are separate from Curriculum Server platform billing.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadSummary()}
          disabled={loading || !schoolId}
          className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          {loading ? 'Refreshing...' : 'Refresh obligations'}
        </button>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
          {error}
        </p>
      )}

      {!schoolId && (
        <p className="text-xs text-slate-500">Select an active school session to load your fee summary.</p>
      )}

      {summary && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
              <p className="text-[11px] font-medium text-slate-500">Total Billed</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-slate-900">
                {formatMinor(summary.totals.totalInvoicedMinor, summary.totals.currency)}
              </p>
            </div>
            <div className="rounded-xl border border-emerald-100 bg-emerald-50/70 p-3">
              <p className="text-[11px] font-medium text-emerald-700">Total Paid</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-emerald-900">
                {formatMinor(summary.totals.totalPaidMinor, summary.totals.currency)}
              </p>
            </div>
            <div className="rounded-xl border border-amber-100 bg-amber-50/70 p-3">
              <p className="text-[11px] font-medium text-amber-700">Outstanding Balance</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-amber-900">
                {formatMinor(summary.totals.totalOutstandingMinor, summary.totals.currency)}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600">My Invoices</h4>
            {summary.invoices.length === 0 ? (
              <p className="text-xs text-slate-500">No invoices issued for your student account yet.</p>
            ) : (
              <div className="space-y-2">
                {summary.invoices.map(inv => (
                  <article
                    key={inv.invoiceId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 p-3 text-xs"
                  >
                    <div>
                      <p className="font-semibold text-slate-900">
                        {inv.invoiceNumber} · {inv.academicSession} ({inv.term})
                      </p>
                      <p className="text-slate-500">Due {inv.dueDate} · Status: {inv.status}</p>
                    </div>
                    <div className="text-right tabular-nums">
                      <p className="font-bold text-slate-900">Balance: {formatMinor(inv.balanceMinor, inv.currency)}</p>
                      <p className="text-slate-500">
                        Paid {formatMinor(inv.paidAmountMinor, inv.currency)} of {formatMinor(inv.netAmountMinor, inv.currency)}
                      </p>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600">Official Receipts</h4>
              {summary.receipts.length === 0 ? (
                <p className="text-xs text-slate-500">No official receipts recorded yet.</p>
              ) : (
                <ul className="space-y-2 text-xs">
                  {summary.receipts.map(rcpt => (
                    <li key={rcpt.receiptId} className="rounded-xl border border-slate-200 p-2.5">
                      <div className="flex items-center justify-between font-semibold text-slate-800">
                        <span>{rcpt.receiptNumber}</span>
                        <span className="tabular-nums">{formatMinor(rcpt.amountMinor, rcpt.currency)}</span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        Issued {rcpt.issuedAt.slice(0, 10)} · Hash {rcpt.verificationHash.slice(0, 12)}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600">Payment History</h4>
              {summary.payments.length === 0 ? (
                <p className="text-xs text-slate-500">No payment transactions recorded yet.</p>
              ) : (
                <ul className="space-y-2 text-xs">
                  {summary.payments.map(txn => (
                    <li key={txn.transactionId} className="rounded-xl border border-slate-200 p-2.5">
                      <div className="flex items-center justify-between font-semibold text-slate-800">
                        <span>{txn.reference} ({txn.provider})</span>
                        <span className="tabular-nums">{formatMinor(txn.amountMinor, txn.currency)}</span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        Status: {txn.status} · {txn.createdAt.slice(0, 10)}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
