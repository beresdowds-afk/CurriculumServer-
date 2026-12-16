import React, { useEffect, useState } from 'react';
import {
  TenantSchoolApp
} from '../types';
import { commercialBillingClient } from '../services/commercialBillingClient';
import {
  X,
  Award,
  ShieldCheck,
  DollarSign,
  Sparkles,
  FileText,
  Percent,
  Coins,
  Building,
  AlertCircle
} from 'lucide-react';

interface LeaseToOwnTrackerModalProps {
  tenant: TenantSchoolApp | null;
  isOpen: boolean;
  onClose: () => void;
  onPayInstallment?: (tenantId: string) => void;
  onEarlyBuyout?: (tenantId: string, finalAmount: number) => void;
}

interface ServerLtoContractDto {
  id: string;
  acquisitionType?: string;
  totalBuyoutPriceMinor: number;
  accumulatedEquityMinor: number;
  outstandingBalanceMinor: number;
  monthlyInstallmentMinor: number;
  amortizationPeriodMonths: number;
  installmentsPaidCount: number;
  earlyBuyoutDiscountBps: number;
  commencementDate?: string;
  expectedOwnershipTransferDate?: string;
  escrowSourceCodeReleaseStatus?: string;
  ownershipStatus?: string;
  activationStatus?: string;
  perpetualCertificateId?: string;
}

interface ServerLtoInstallmentDto {
  installmentId: string;
  contractId: string;
  installmentNumber: number;
  dueAt?: string;
  dueDate?: string;
  amountMinor?: number;
  amountDueMinor?: number;
  amountPaidMinor?: number;
  outstandingMinor?: number;
  status: string;
  paidAt?: string;
}

interface ServerLtoOwnershipDto {
  acquisitionId: string;
  certificateId?: string;
  certificateNumber?: string;
  transferredAt?: string;
  verifiedSettlementDate?: string;
  verificationHash?: string;
}

export const LeaseToOwnTrackerModal: React.FC<LeaseToOwnTrackerModalProps> = ({
  tenant,
  isOpen,
  onClose,
  onEarlyBuyout
}) => {
  const [showCertificatePreview, setShowCertificatePreview] = useState(false);
  const [serverContract, setServerContract] = useState<ServerLtoContractDto | null>(null);
  const [serverInstallments, setServerInstallments] = useState<ServerLtoInstallmentDto[]>([]);
  const [serverOwnership, setServerOwnership] = useState<ServerLtoOwnershipDto | null>(null);
  const [earlySettlementNotice, setEarlySettlementNotice] = useState<string | null>(null);
  const [submittingEarly, setSubmittingEarly] = useState(false);

  useEffect(() => {
    if (!isOpen || !tenant?.id) return;
    setEarlySettlementNotice(null);
    commercialBillingClient
      .getTenantBillingSummary(tenant.id)
      .then((summary) => {
        const typed = summary as {
          acquisitions?: ServerLtoContractDto[];
          leaseInstallments?: ServerLtoInstallmentDto[];
          ownershipRecords?: ServerLtoOwnershipDto[];
        };
        const lto = (typed?.acquisitions || []).find((a) => a.acquisitionType === 'lease_to_own');
        if (lto) {
          setServerContract(lto);
          setServerInstallments(
            (typed?.leaseInstallments || []).filter((i) => i.contractId === lto.id)
          );
          const own = (typed?.ownershipRecords || []).find((o) => o.acquisitionId === lto.id);
          setServerOwnership(own || null);
        } else {
          setServerContract(null);
          setServerInstallments([]);
          setServerOwnership(null);
        }
      })
      .catch(() => {
        setServerContract(null);
        setServerInstallments([]);
        setServerOwnership(null);
      });
  }, [isOpen, tenant?.id]);

  if (!isOpen || !tenant || (!tenant.leaseToOwnContract && !serverContract)) return null;

  const fallback = tenant.leaseToOwnContract;
  const totalBuyoutNgn = serverContract
    ? Math.round(serverContract.totalBuyoutPriceMinor / 100)
    : fallback!.totalBuyoutPrice;
  const accumulatedEquityNgn = serverContract
    ? Math.round(serverContract.accumulatedEquityMinor / 100)
    : fallback!.totalEquityAccumulated;
  const remainingBalanceNgn = serverContract
    ? Math.round(serverContract.outstandingBalanceMinor / 100)
    : fallback!.remainingBuyoutBalance;
  const monthlyInstallmentNgn = serverContract
    ? Math.round(serverContract.monthlyInstallmentMinor / 100)
    : fallback!.monthlyAmortizationInstallment;
  const amortizationMonths = serverContract
    ? serverContract.amortizationPeriodMonths
    : fallback!.amortizationPeriodMonths;
  const monthsPaid = serverContract
    ? serverContract.installmentsPaidCount
    : fallback!.monthsPaid;
  const earlyDiscountPercent = serverContract
    ? serverContract.earlyBuyoutDiscountBps / 100
    : fallback!.earlyBuyoutDiscountPercent;
  const startDate = serverContract ? serverContract.commencementDate : fallback!.startDate;
  const targetHandoverDate = serverContract
    ? serverContract.expectedOwnershipTransferDate
    : fallback!.targetPerpetualHandoverDate;
  const escrowStatus = serverContract
    ? serverContract.escrowSourceCodeReleaseStatus
    : fallback!.escrowSourceCodeReleaseStatus;
  const ownershipStatus = serverContract
    ? serverContract.ownershipStatus
    : fallback!.ownershipStatus || (fallback!.isPerpetualLicenseGranted ? 'ownership_transferred' : 'lease_equity_accruing');
  const activationStatus = serverContract
    ? serverContract.activationStatus
    : fallback!.activationStatus || 'active';

  const equityPercentage = totalBuyoutNgn > 0
    ? Math.min(100, Math.round((accumulatedEquityNgn / totalBuyoutNgn) * 100))
    : 0;

  const discountedEarlyBuyout = Math.round(
    remainingBalanceNgn * (1 - earlyDiscountPercent / 100)
  );

  // Strict invariant: ownership certificate ONLY unlocks after authoritative verified settlement
  const isVerifiedOwnershipTransferred = serverContract
    ? serverContract.ownershipStatus === 'ownership_transferred' && Boolean(serverOwnership || serverContract.perpetualCertificateId)
    : Boolean(fallback?.isPerpetualLicenseGranted && fallback.remainingBuyoutBalance <= 0 && fallback.perpetualCertificateId);

  const handleRequestEarlySettlement = async () => {
    setSubmittingEarly(true);
    setEarlySettlementNotice(null);
    try {
      if (serverContract?.id) {
        const res = (await commercialBillingClient.createEarlySettlementObligation(serverContract.id, tenant.id)) as {
          invoice?: { invoiceNumber?: string };
          earlySettlementAmountMinor?: number;
        };
        setEarlySettlementNotice(
          `Early settlement invoice ${res?.invoice?.invoiceNumber || ''} created for ₦${Math.round((res?.earlySettlementAmountMinor || 0) / 100).toLocaleString()}. Perpetual ownership transfers only after verified payment settlement.`
        );
      } else {
        if (onEarlyBuyout) {
          onEarlyBuyout(tenant.id, discountedEarlyBuyout);
        }
        setEarlySettlementNotice(
          `Early buyout invoice requested for ₦${discountedEarlyBuyout.toLocaleString()}. Ownership remains locked in escrow until payment is verified and reconciled.`
        );
      }
    } catch (err: unknown) {
      setEarlySettlementNotice((err instanceof Error ? err.message : String(err)) || 'Unable to generate early settlement invoice.');
    } finally {
      setSubmittingEarly(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fadeIn">
      <div className="bg-slate-900 border border-slate-700/80 rounded-2xl max-w-3xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between bg-slate-950/80">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-purple-950/70 border border-purple-500/30 text-purple-400">
              <Award className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <span>Lease-to-Own Software Amortization Ledger</span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-purple-950 text-purple-300 border border-purple-700">
                  {equityPercentage}% Verified Equity
                </span>
              </h3>
              <p className="text-xs text-slate-400">
                Capital acquisition contract for <strong className="text-slate-200">{tenant.schoolName}</strong> · Activation: <strong className="text-slate-200">{activationStatus}</strong> · Ownership: <strong className="text-purple-300">{String(ownershipStatus || 'pending').replace(/_/g, ' ')}</strong>
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 overflow-y-auto no-scrollbar space-y-6">
          {/* Equity Progress Hero */}
          <div className="p-5 rounded-2xl bg-gradient-to-br from-slate-950 via-slate-900 to-purple-950/40 border border-purple-800/40 shadow-xl space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <span className="text-[11px] font-bold uppercase tracking-wider text-purple-400">
                  Verified Amortization Equity Progress
                </span>
                <h4 className="text-2xl font-black text-white tracking-tight mt-0.5">
                  ₦{accumulatedEquityNgn.toLocaleString()}{' '}
                  <span className="text-sm font-normal text-slate-400">
                    / ₦{totalBuyoutNgn.toLocaleString()} Total Buyout
                  </span>
                </h4>
              </div>

              <div className="text-right">
                <span className="text-xs text-slate-400 block">Amortization Term</span>
                <span className="text-sm font-bold text-slate-200">
                  {monthsPaid} of {amortizationMonths} Instalments Settled
                </span>
              </div>
            </div>

            <div className="space-y-2">
              <div className="w-full bg-slate-950 rounded-full h-3.5 p-0.5 border border-slate-800 overflow-hidden">
                <div
                  className="bg-gradient-to-r from-purple-600 via-indigo-500 to-emerald-400 h-full rounded-full transition-all duration-500 shadow-lg shadow-purple-500/40"
                  style={{ width: `${equityPercentage}%` }}
                />
              </div>
              <div className="flex justify-between text-[11px] text-slate-400 font-medium">
                <span>Start: {startDate}</span>
                <span className="text-purple-300 font-semibold">{Math.max(0, amortizationMonths - monthsPaid)} Instalments Remaining</span>
                <span>Expected Ownership Transfer: {targetHandoverDate}</span>
              </div>
            </div>
          </div>

          {/* Key Metrics Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="p-4 bg-slate-950/70 border border-slate-800 rounded-xl">
              <div className="flex items-center gap-2 text-slate-400 text-xs mb-1">
                <Coins className="w-4 h-4 text-emerald-400" />
                <span>Monthly Amortization</span>
              </div>
              <p className="text-lg font-bold text-white">
                ₦{monthlyInstallmentNgn.toLocaleString()}
              </p>
              <span className="text-[10px] text-slate-400">Credited strictly upon verified settlement</span>
            </div>

            <div className="p-4 bg-slate-950/70 border border-slate-800 rounded-xl">
              <div className="flex items-center gap-2 text-slate-400 text-xs mb-1">
                <DollarSign className="w-4 h-4 text-amber-400" />
                <span>Remaining Balance</span>
              </div>
              <p className="text-lg font-bold text-amber-300">
                ₦{remainingBalanceNgn.toLocaleString()}
              </p>
              <span className="text-[10px] text-slate-400">Separate from continuous services (SMS/AI/domains)</span>
            </div>

            <div className="p-4 bg-slate-950/70 border border-slate-800 rounded-xl">
              <div className="flex items-center gap-2 text-slate-400 text-xs mb-1">
                <ShieldCheck className="w-4 h-4 text-sky-400" />
                <span>Source Escrow Status</span>
              </div>
              <p className="text-xs font-bold text-sky-300 capitalize">
                {String(escrowStatus).replace(/_/g, ' ')}
              </p>
              <span className="text-[10px] text-slate-400">Released only after full reconciled buyout</span>
            </div>
          </div>

          {/* Server-persisted Instalment Schedule */}
          {serverInstallments.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-800 flex items-center justify-between">
                <span className="text-xs font-bold text-slate-200">Authoritative Instalment Schedule</span>
                <span className="text-[11px] text-slate-400">{serverInstallments.length} scheduled instalments</span>
              </div>
              <div className="max-h-48 overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-900/80 text-slate-400 sticky top-0">
                    <tr>
                      <th className="px-3 py-2">#</th>
                      <th className="px-3 py-2">Due Date</th>
                      <th className="px-3 py-2">Amount Due</th>
                      <th className="px-3 py-2">Verified Paid</th>
                      <th className="px-3 py-2">Outstanding</th>
                      <th className="px-3 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 text-slate-300">
                    {serverInstallments.map((inst) => (
                      <tr key={inst.installmentId}>
                        <td className="px-3 py-2 font-mono">{inst.installmentNumber}</td>
                        <td className="px-3 py-2">{inst.dueDate || inst.dueAt}</td>
                        <td className="px-3 py-2">₦{Math.round((inst.amountDueMinor ?? inst.amountMinor ?? 0) / 100).toLocaleString()}</td>
                        <td className="px-3 py-2 text-emerald-400">₦{Math.round((inst.amountPaidMinor ?? 0) / 100).toLocaleString()}</td>
                        <td className="px-3 py-2 text-amber-300">₦{Math.round((inst.outstandingMinor ?? 0) / 100).toLocaleString()}</td>
                        <td className="px-3 py-2 capitalize">{String(inst.status).replace(/_/g, ' ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Early Buyout Discount Opportunity */}
          {!isVerifiedOwnershipTransferred && (
            <div className="p-4 rounded-xl bg-gradient-to-r from-emerald-950/40 to-slate-950 border border-emerald-500/30 space-y-3">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-xs font-bold text-emerald-400">
                    <Percent className="w-4 h-4" />
                    <span>Early Buyout Incentive ({earlyDiscountPercent}% Discount)</span>
                  </div>
                  <p className="text-xs text-slate-300 leading-relaxed max-w-md">
                    Generate an authoritative early-settlement invoice for <strong className="text-white">₦{discountedEarlyBuyout.toLocaleString()}</strong> (Save ₦{(remainingBalanceNgn - discountedEarlyBuyout).toLocaleString()}). Perpetual ownership transfers strictly once full settlement is verified.
                  </p>
                </div>

                <button
                  onClick={handleRequestEarlySettlement}
                  disabled={submittingEarly}
                  className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold shadow-lg shadow-emerald-950/50 whitespace-nowrap shrink-0 transition-all flex items-center gap-2"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{submittingEarly ? 'Generating Invoice...' : 'Request Early Settlement Invoice'}</span>
                </button>
              </div>
              {earlySettlementNotice && (
                <div className="flex items-start gap-2 text-xs text-amber-200 bg-amber-950/40 border border-amber-500/30 rounded-lg p-3">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                  <span>{earlySettlementNotice}</span>
                </div>
              )}
            </div>
          )}

          {/* Perpetual License Certificate & Handover Banner (Verified Ownership Only) */}
          {isVerifiedOwnershipTransferred && (
            <div className="p-5 rounded-2xl bg-amber-950/30 border border-amber-500/40 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-amber-400 font-bold text-sm">
                  <Award className="w-5 h-5" />
                  <span>Perpetual Software Ownership Verified &amp; Transferred</span>
                </div>
                <button
                  onClick={() => setShowCertificatePreview(prev => !prev)}
                  className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold flex items-center gap-1.5 transition-colors"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>{showCertificatePreview ? 'Hide Certificate' : 'View Official Certificate'}</span>
                </button>
              </div>

              <p className="text-xs text-amber-200/90 leading-relaxed">
                {tenant.schoolName} has completed full verified software amortization buyout. Perpetual licence rights are recorded in the immutable ownership registry. Separate continuous services (SMS, WhatsApp, AI tokens, domains, vehicle tracking, and cloud storage) continue independently.
              </p>

              {showCertificatePreview && (
                <div className="p-6 rounded-xl bg-slate-950 border-2 border-amber-500/60 shadow-2xl text-center space-y-4 animate-fadeIn">
                  <div className="flex justify-center">
                    <div className="w-16 h-16 rounded-full bg-amber-500/20 border border-amber-400 flex items-center justify-center text-amber-400">
                      <Building className="w-8 h-8" />
                    </div>
                  </div>

                  <div>
                    <span className="text-[10px] font-mono tracking-widest uppercase text-amber-400">
                      CURRICULUM SERVER SAAS INFRASTRUCTURE
                    </span>
                    <h2 className="text-xl font-serif font-black text-amber-200 tracking-wide mt-1">
                      CERTIFICATE OF PERPETUAL SOFTWARE LICENSE &amp; ESCROW RELEASE
                    </h2>
                  </div>

                  <p className="text-xs text-slate-300 max-w-lg mx-auto leading-relaxed">
                    This certifies that <strong className="text-white">{tenant.schoolName}</strong> (App ID: <code className="text-amber-400 font-mono">{tenant.appId}</code>) has completed full verified buyout settlement under Contract <code className="text-amber-300">{serverContract?.id || fallback?.contractId || 'CS-LTO'}</code>.
                  </p>

                  <div className="flex flex-wrap items-center justify-center gap-6 pt-3 text-xs text-slate-400 border-t border-slate-800">
                    <div>
                      <span className="block text-[10px] uppercase font-bold text-slate-500">Certificate ID</span>
                      <span className="font-mono text-slate-200">
                        {serverOwnership?.certificateNumber || serverContract?.perpetualCertificateId || fallback?.perpetualCertificateId}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase font-bold text-slate-500">Verified Settlement Date</span>
                      <span className="text-slate-200">
                        {serverOwnership?.verifiedSettlementDate ? new Date(serverOwnership.verifiedSettlementDate).toLocaleDateString() : targetHandoverDate}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase font-bold text-slate-500">Escrow Auth</span>
                      <span className="text-emerald-400 font-mono">RELEASED_AND_SEALED</span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-800 bg-slate-950/90 flex items-center justify-between">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs text-slate-400 hover:text-white transition-colors"
          >
            Close
          </button>

          <button
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold shadow-lg shadow-purple-950/50 transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
