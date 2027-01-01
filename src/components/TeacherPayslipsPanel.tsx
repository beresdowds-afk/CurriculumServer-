import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, FileText, RefreshCw, ShieldCheck } from 'lucide-react';
import type {
  PayrollAllowanceRecord,
  PayrollPayslipRecord,
  PayrollSalaryHistoryRecord
} from '../../packages/shared-types/src/staffPayroll';
import { payrollClient } from '../services/payrollClient';

export interface TeacherPayslipsPanelProps {
  readonly sessionToken: string | null;
  readonly initialPayslips?: readonly PayrollPayslipRecord[];
  readonly initialSalaryHistory?: readonly PayrollSalaryHistoryRecord[];
  readonly initialAllowances?: readonly PayrollAllowanceRecord[];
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

export const TeacherPayslipsPanel: React.FC<TeacherPayslipsPanelProps> = ({
  sessionToken,
  initialPayslips,
  initialSalaryHistory,
  initialAllowances
}) => {
  const [payslips, setPayslips] = useState<readonly PayrollPayslipRecord[]>(initialPayslips ?? []);
  const [salaryHistory, setSalaryHistory] = useState<readonly PayrollSalaryHistoryRecord[]>(
    initialSalaryHistory ?? []
  );
  const [allowances, setAllowances] = useState<readonly PayrollAllowanceRecord[]>(
    initialAllowances ?? []
  );
  const [selectedPayslipId, setSelectedPayslipId] = useState<string | null>(
    initialPayslips?.[0]?.id ?? null
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadMyPayslips = useCallback(async () => {
    if (!sessionToken) return;
    setLoading(true);
    setError(null);
    try {
      const res = await payrollClient.listTeacherSuiteMyPayslips(sessionToken);
      setPayslips(res.payslips);
      setSalaryHistory(res.salaryHistory);
      setAllowances(res.allowances);
      setNotice(res.notice ?? null);
      if (res.payslips[0]) {
        setSelectedPayslipId(prev => prev ?? res.payslips[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load your personal payslips.');
    } finally {
      setLoading(false);
    }
  }, [sessionToken]);

  useEffect(() => {
    if (!initialPayslips && sessionToken) {
      void loadMyPayslips();
    }
  }, [initialPayslips, loadMyPayslips, sessionToken]);

  const selectedPayslip = payslips.find(p => p.id === selectedPayslipId) ?? payslips[0] ?? null;

  return (
    <div className="space-y-6 text-slate-900">
      <div className="flex flex-col gap-3 border-b border-slate-200 pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-teal-700">
            <ShieldCheck className="h-3.5 w-3.5" />
            Personal Compensation &amp; Payslips (Self-Only Access)
          </div>
          <h2 className="mt-1 text-lg font-semibold text-slate-900">My Payslips &amp; Salary History</h2>
          <p className="text-xs text-slate-600">
            Read-only payslips issued by your verified affiliated school(s). You can only view your
            own compensation records.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadMyPayslips()}
          disabled={loading || !sessionToken}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Payslips
        </button>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-md border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
          {notice}
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Payslip Period List */}
        <div className="lg:col-span-4 rounded-lg border border-slate-200 bg-white divide-y divide-slate-200">
          <div className="bg-slate-50 px-4 py-2.5 text-xs font-semibold text-slate-700">
            Issued Payslips ({payslips.length})
          </div>
          {payslips.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              No finalized payslips are available yet for your verified school affiliation.
            </div>
          ) : (
            payslips.map(ps => (
              <button
                key={ps.id}
                type="button"
                onClick={() => setSelectedPayslipId(ps.id)}
                className={`w-full text-left px-4 py-3 transition-colors ${
                  selectedPayslip?.id === ps.id ? 'bg-slate-100' : 'hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-900">{ps.periodCode}</span>
                  <span className="rounded border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-700">
                    {ps.paymentStatus}
                  </span>
                </div>
                {ps.schoolName && (
                  <div className="mt-0.5 text-[11px] text-slate-500">{ps.schoolName}</div>
                )}
                <div className="mt-1 text-sm font-semibold tabular-nums text-slate-900">
                  {formatMoney(ps.netPayMinor, ps.currencyCode)}
                </div>
              </button>
            ))
          )}
        </div>

        {/* Selected Payslip Detail */}
        <div className="lg:col-span-8 space-y-5">
          {selectedPayslip ? (
            <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-200 pb-3">
                <div>
                  <div className="flex items-center gap-2">
                    <FileText className="h-4 w-4 text-slate-700" />
                    <h3 className="text-sm font-semibold text-slate-900">
                      Payslip {selectedPayslip.payslipNumber}
                    </h3>
                  </div>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Period {selectedPayslip.periodCode}
                    {selectedPayslip.schoolName ? ` · ${selectedPayslip.schoolName}` : ''}
                  </p>
                </div>
                <div className="text-right text-xs">
                  <div className="font-semibold uppercase text-slate-800">
                    Status: {selectedPayslip.paymentStatus}
                  </div>
                  <div className="font-mono text-[11px] text-slate-500">
                    Ref: {selectedPayslip.verifiedPaymentReference || 'Awaiting verified settlement'}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 text-xs">
                <div className="rounded border border-slate-200 p-3 space-y-2">
                  <div className="font-semibold text-slate-800">Earnings</div>
                  <div className="flex justify-between">
                    <span className="text-slate-600">Basic Salary</span>
                    <span className="font-medium tabular-nums">
                      {formatMoney(selectedPayslip.basicSalaryMinor, selectedPayslip.currencyCode)}
                    </span>
                  </div>
                  {selectedPayslip.allowancesBreakdown.map(item => (
                    <div key={item.code} className="flex justify-between">
                      <span className="text-slate-600">{item.label}</span>
                      <span className="tabular-nums">
                        {formatMoney(item.amountMinor, selectedPayslip.currencyCode)}
                      </span>
                    </div>
                  ))}
                  <div className="flex justify-between border-t border-slate-200 pt-2 font-semibold text-slate-900">
                    <span>Gross Pay</span>
                    <span className="tabular-nums">
                      {formatMoney(selectedPayslip.grossPayMinor, selectedPayslip.currencyCode)}
                    </span>
                  </div>
                </div>

                <div className="rounded border border-slate-200 p-3 space-y-2">
                  <div className="font-semibold text-slate-800">Deductions &amp; Employer Contributions</div>
                  {selectedPayslip.deductionsBreakdown.map(item => (
                    <div key={`${item.code}-${item.borneBy}`} className="flex justify-between">
                      <span className="text-slate-600">
                        {item.label}
                        {item.borneBy === 'employer' ? ' (Employer)' : ''}
                      </span>
                      <span className="tabular-nums">
                        {formatMoney(item.amountMinor, selectedPayslip.currencyCode)}
                      </span>
                    </div>
                  ))}
                  <div className="flex justify-between border-t border-slate-200 pt-2 font-semibold text-rose-800">
                    <span>Total Employee Deductions</span>
                    <span className="tabular-nums">
                      -{formatMoney(
                        selectedPayslip.totalEmployeeDeductionsMinor,
                        selectedPayslip.currencyCode
                      )}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between rounded-md border border-slate-200 bg-slate-50 px-4 py-3">
                <span className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                  Net Pay
                </span>
                <span className="text-lg font-bold tabular-nums text-slate-900">
                  {formatMoney(selectedPayslip.netPayMinor, selectedPayslip.currencyCode)}
                </span>
              </div>
            </section>
          ) : null}

          {/* Active Allowances & Salary History */}
          {(allowances.length > 0 || salaryHistory.length > 0) && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <section className="rounded-lg border border-slate-200 bg-white p-4 space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Active Allowances
                </h3>
                {allowances.length === 0 ? (
                  <p className="text-xs text-slate-500">No active allowances configured.</p>
                ) : (
                  <ul className="divide-y divide-slate-100 text-xs">
                    {allowances.map(a => (
                      <li key={a.id} className="flex justify-between py-1.5">
                        <span className="text-slate-700">{a.label}</span>
                        <span className="font-medium tabular-nums text-slate-900">
                          {a.calculationMode === 'percentage_of_basic'
                            ? `${(a.percentageBps / 100).toFixed(1)}% basic`
                            : formatMoney(a.amountMinor)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="rounded-lg border border-slate-200 bg-white p-4 space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Salary Change History
                </h3>
                {salaryHistory.length === 0 ? (
                  <p className="text-xs text-slate-500">No salary revisions recorded.</p>
                ) : (
                  <ul className="divide-y divide-slate-100 text-xs">
                    {salaryHistory.map(h => (
                      <li key={h.id} className="py-1.5">
                        <div className="flex justify-between">
                          <span className="font-medium text-slate-800">{h.effectiveDate}</span>
                          <span className="tabular-nums font-semibold text-slate-900">
                            {formatMoney(h.newBasicMinor)}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500">{h.reason}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
