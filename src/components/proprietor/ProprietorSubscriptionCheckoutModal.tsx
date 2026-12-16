import React, { useEffect, useState } from 'react';
import { TenantBillingInvoice, TenantSchoolApp } from '../../types';
import { commercialBillingClient } from '../../services/commercialBillingClient';
import {
  X,
  CreditCard,
  ShieldCheck,
  AlertTriangle,
  Lock,
  ArrowRight,
  FileText
} from 'lucide-react';

interface ProprietorSubscriptionCheckoutModalProps {
  invoice?: TenantBillingInvoice;
  tenant: TenantSchoolApp;
  customAmount?: number;
  paymentTitle?: string;
  onClose: () => void;
  onPaymentSuccess: (invoiceId: string, paymentMethod: string, reference: string) => void;
}

export const ProprietorSubscriptionCheckoutModal: React.FC<ProprietorSubscriptionCheckoutModalProps> = ({
  invoice,
  tenant,
  customAmount,
  paymentTitle,
  onClose
}) => {
  const [paymentChannel, setPaymentChannel] = useState<'paystack' | 'flutterwave' | 'opay' | 'interswitch' | 'bank_transfer'>('paystack');
  const [isProcessing, setIsProcessing] = useState(false);
  const [livePaymentsEnabled, setLivePaymentsEnabled] = useState<boolean>(false);
  const [serverNotice, setServerNotice] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [applyWht, setApplyWht] = useState<boolean>(false);
  const [whtRatePercent, setWhtRatePercent] = useState<number>(5);
  const [tellerReference, setTellerReference] = useState('');

  useEffect(() => {
    void commercialBillingClient
      .getActiveCatalog()
      .then(cat => {
        setLivePaymentsEnabled(Boolean(cat.paymentExecutionStatus?.livePaymentsEnabled));
        if (!cat.paymentExecutionStatus?.livePaymentsEnabled) {
          setServerNotice(
            cat.paymentExecutionStatus?.notice ||
              'Live PSP payment execution is disabled by fail-closed policy (BILLING_PAYMENTS_LIVE_ENABLED=false).'
          );
        }
      })
      .catch(() => {
        setLivePaymentsEnabled(false);
        setServerNotice(
          'Live PSP payment execution is disabled by default until formal Finance sign-off and production activation.'
        );
      });
  }, []);

  const taxExclusiveSubtotal = customAmount || invoice?.totalAmount || tenant.subscriptionPricePerMonth || 0;
  const vatAmount = Math.round(taxExclusiveSubtotal * 0.075);
  const grossInvoiceTotal = taxExclusiveSubtotal + vatAmount;
  const whtDeducted = applyWht ? Math.round((taxExclusiveSubtotal * whtRatePercent) / 100) : 0;
  const netCashPayable = Math.max(0, grossInvoiceTotal - whtDeducted);

  const handleInitiateServerCheckout = async () => {
    setIsProcessing(true);
    setServerError(null);
    try {
      if (applyWht && whtDeducted > 0) {
        await commercialBillingClient.recordWhtCredit({
          tenantId: tenant.id,
          invoiceId: invoice?.id || `inv_${Date.now()}`,
          whtRatePercent,
          cashReceivedNgn: netCashPayable,
          remittanceEvidenceRef: tellerReference.trim() || undefined
        });
      }

      const response = await fetch('/api/v1/server/payments/initiate', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: paymentChannel,
          tenantId: tenant.id,
          invoiceId: invoice?.id || `inv_${Date.now()}`,
          invoiceNumber: invoice?.invoiceNumber || `INV-${Date.now()}`,
          amountMinor: netCashPayable * 100,
          currency: 'NGN',
          email: tenant.principalEmail,
          reference: tellerReference.trim() || undefined
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload?.success === false) {
        throw new Error(
          payload?.error ||
            'Live PSP payment execution is disabled by fail-closed policy (BILLING_PAYMENTS_LIVE_ENABLED=false). No live charge was initiated.'
        );
      }

      if (payload?.data?.authorizationUrl) {
        setServerNotice(
          `Authorized checkout session created by server. Complete settlement via provider URL: ${payload.data.authorizationUrl}`
        );
      } else {
        setServerNotice('Server recorded payment initiation request. Awaiting verified provider webhook settlement.');
      }
    } catch (err: unknown) {
      setServerError(
        (err instanceof Error ? err.message : String(err)) ||
          'Live payment execution is disabled. Settlement requires backend PSP activation and verified webhook confirmation.'
      );
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-md overflow-y-auto">
      <div className="relative w-full max-w-xl bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden my-8 text-slate-100 font-sans">
        <div className="bg-slate-950 border-b border-slate-800 px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <span className="p-2 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
              <CreditCard className="w-4 h-4" />
            </span>
            <div>
              <h3 className="text-sm font-bold text-white">
                {paymentTitle || `Institutional Invoice Checkout (${invoice?.invoiceNumber || 'Commercial Invoice'})`}
              </h3>
              <p className="text-[11px] text-slate-400">
                Server-Verified Payment Initiation · Tax-Exclusive Subtotal + Separate VAT &amp; WHT Tracking
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          {/* Honest Fail-Closed Kill-Switch Banner */}
          {!livePaymentsEnabled && (
            <div className="p-3.5 rounded-xl bg-amber-950/50 border border-amber-700/60 text-xs text-amber-200 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <div className="font-bold text-amber-300">Live Payment Execution Disabled (Fail-Closed)</div>
                <p className="mt-0.5 text-amber-200/90">
                  {serverNotice ||
                    'Live PSP checkout is disabled until formal Finance sign-off and BILLING_PAYMENTS_LIVE_ENABLED=true activation. Static/placeholder bank accounts and simulated instant settlements have been removed.'}
                </p>
              </div>
            </div>
          )}

          {serverError && (
            <div className="p-3.5 rounded-xl bg-rose-950/60 border border-rose-700/60 text-xs text-rose-200">
              {serverError}
            </div>
          )}

          {/* Invoice Breakdown (Gross, VAT, WHT Credit Receivable, Net Cash) */}
          <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5 text-xs">
            <div className="flex justify-between">
              <span className="text-slate-400">Institution</span>
              <span className="font-semibold text-white">{tenant.schoolName}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">Tax-Exclusive Subtotal (NGN)</span>
              <span className="font-mono font-semibold text-white tabular-nums">
                ₦{taxExclusiveSubtotal.toLocaleString('en-NG')}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">Nigerian VAT (7.5% — Separate Line)</span>
              <span className="font-mono font-semibold text-slate-200 tabular-nums">
                ₦{vatAmount.toLocaleString('en-NG')}
              </span>
            </div>
            <div className="flex justify-between border-t border-slate-800 pt-2">
              <span className="text-slate-300 font-semibold">Gross Invoice Value</span>
              <span className="font-mono font-bold text-white tabular-nums">
                ₦{grossInvoiceTotal.toLocaleString('en-NG')}
              </span>
            </div>

            {/* Institutional B2B WHT Toggle */}
            <div className="pt-2 border-t border-slate-800 space-y-2">
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-slate-300 flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={applyWht}
                    onChange={e => setApplyWht(e.target.checked)}
                    className="rounded border-slate-700 bg-slate-900"
                  />
                  Institutional Withholding Tax (WHT) Deduction
                </span>
                {applyWht && (
                  <select
                    value={whtRatePercent}
                    onChange={e => setWhtRatePercent(Number(e.target.value))}
                    className="bg-slate-900 border border-slate-700 rounded px-2 py-0.5 text-xs text-white"
                  >
                    <option value={2}>2% WHT</option>
                    <option value={5}>5% WHT</option>
                    <option value={10}>10% WHT</option>
                  </select>
                )}
              </label>
              {applyWht && (
                <div className="space-y-1 text-[11px] bg-slate-900/80 p-2.5 rounded-lg border border-slate-800">
                  <div className="flex justify-between text-amber-300">
                    <span>WHT Credit Receivable (tracked separately, never a discount)</span>
                    <span className="font-mono tabular-nums">₦{whtDeducted.toLocaleString('en-NG')}</span>
                  </div>
                  <div className="flex justify-between text-emerald-300 font-semibold">
                    <span>Net Cash Payable</span>
                    <span className="font-mono tabular-nums">₦{netCashPayable.toLocaleString('en-NG')}</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Supported PSP Channel Selector */}
          <div className="space-y-2">
            <label className="text-[11px] font-bold text-slate-400 uppercase tracking-wider block">
              Payment Rail (Server-Verified Webhook Required)
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
              {[
                { id: 'paystack', label: 'Paystack' },
                { id: 'flutterwave', label: 'Flutterwave' },
                { id: 'opay', label: 'OPay' },
                { id: 'interswitch', label: 'Interswitch' },
                { id: 'bank_transfer', label: 'Bank Transfer (Verified)' }
              ].map(rail => (
                <button
                  key={rail.id}
                  type="button"
                  onClick={() => setPaymentChannel(rail.id as typeof paymentChannel)}
                  className={`px-3 py-2.5 rounded-xl border text-left font-semibold transition-colors ${
                    paymentChannel === rail.id
                      ? 'bg-emerald-950/60 border-emerald-500 text-emerald-200'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
                  }`}
                >
                  {rail.label}
                </button>
              ))}
            </div>
          </div>

          {paymentChannel === 'bank_transfer' && (
            <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-2 text-xs">
              <div className="flex items-center gap-1.5 text-slate-300 font-semibold">
                <FileText className="w-3.5 h-3.5 text-emerald-400" />
                <span>Verified Bank Remittance Reference</span>
              </div>
              <p className="text-[11px] text-slate-400">
                Dedicated dynamic virtual accounts are issued strictly by the live PSP API when activated. Enter your official
                remittance reference for Finance reconciliation.
              </p>
              <input
                type="text"
                value={tellerReference}
                onChange={e => setTellerReference(e.target.value)}
                placeholder="Official bank transfer / WHT receipt reference"
                className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono"
              />
            </div>
          )}

          {/* Continuous Services Notice */}
          <div className="text-[11px] text-slate-400 flex items-start gap-2">
            <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
            <span>
              Continuously billable services (SMS/WhatsApp, custom domain renewals, vehicle tracking, dedicated cloud infrastructure,
              and AI gateway usage) are billed separately from software acquisition or subscription balances.
            </span>
          </div>

          <div className="pt-4 border-t border-slate-800 flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              <span>Webhook-Verified Settlement Only</span>
            </div>
            <button
              type="button"
              disabled={isProcessing}
              onClick={() => void handleInitiateServerCheckout()}
              className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-2 disabled:opacity-50"
            >
              <span>
                {isProcessing
                  ? 'Contacting Server...'
                  : livePaymentsEnabled
                    ? `Initiate ₦${netCashPayable.toLocaleString('en-NG')}`
                    : 'Submit to Server (Fail-Closed Check)'}
              </span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
