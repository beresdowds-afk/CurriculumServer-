import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Calculator,
  CheckCircle2,
  ClipboardCheck,
  CreditCard,
  FileSpreadsheet,
  Lock,
  Receipt,
  RefreshCw,
  ShieldCheck,
  Users
} from 'lucide-react';
import type {
  EligibleSchoolPspProvider,
  PayrollAuditEventRecord,
  PayrollBatchRecord,
  PayrollEmployeeProfileRecord,
  PayrollF20AccountingEventRecord,
  PayrollGovernanceConfigRecord,
  PayrollGovernanceMode,
  PayrollLineItemRecord,
  PayrollPaymentInstructionRecord,
  PayrollPspProviderCode,
  PayrollReadinessStatus
} from '../../packages/shared-types/src/staffPayroll';
import { payrollClient } from '../services/payrollClient';
import { SchoolBillingPaymentsPanel } from './SchoolBillingPaymentsPanel';

type PayrollSectionTab = 'billing' | 'governance' | 'staff' | 'batches' | 'payments' | 'audit';

export interface PayrollManagementWorkspaceProps {
  readonly schoolId: string;
  readonly applicationInstanceId?: string;
  readonly schoolName?: string;
  readonly currentUserRole: string;
  readonly initialReadiness?: PayrollReadinessStatus | null;
  readonly initialConfig?: PayrollGovernanceConfigRecord | null;
  readonly initialBatches?: readonly PayrollBatchRecord[];
  readonly initialEmployees?: readonly PayrollEmployeeProfileRecord[];
}

function formatMinorCurrency(minor: number, currency = 'NGN'): string {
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

function governanceModeLabel(mode: PayrollGovernanceMode): string {
  switch (mode) {
    case 'bursar_proprietor':
      return 'Mode A — Bursar Prepares, Proprietor Finalizes & Authorizes';
    case 'bursar_principal':
      return 'Mode B — Bursar Prepares, Principal Finalizes & Authorizes';
    case 'principal_only':
      return 'Mode C — Principal-Only (Small School Single Authority)';
  }
}

function statusBorderTone(status: string): string {
  switch (status) {
    case 'PAID':
    case 'paid':
    case 'posted':
    case 'active':
      return 'border-emerald-300 bg-emerald-50 text-emerald-800';
    case 'FINALIZED':
    case 'PAYMENT_AUTHORIZED':
    case 'APPROVED':
      return 'border-indigo-300 bg-indigo-50 text-indigo-800';
    case 'FAILED':
    case 'failed':
    case 'REJECTED':
    case 'RECONCILIATION_REQUIRED':
    case 'reconciliation_required':
    case 'pending_verification':
      return 'border-amber-300 bg-amber-50 text-amber-900';
    default:
      return 'border-slate-300 bg-slate-50 text-slate-700';
  }
}

export const PayrollManagementWorkspace: React.FC<PayrollManagementWorkspaceProps> = ({
  schoolId,
  applicationInstanceId,
  schoolName = 'School Instance',
  currentUserRole,
  initialReadiness = null,
  initialConfig = null,
  initialBatches = [],
  initialEmployees = []
}) => {
  const [activeTab, setActiveTab] = useState<PayrollSectionTab>('governance');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [readiness, setReadiness] = useState<PayrollReadinessStatus | null>(initialReadiness);
  const [config, setConfig] = useState<PayrollGovernanceConfigRecord | null>(initialConfig);
  const [psps, setPsps] = useState<readonly EligibleSchoolPspProvider[]>(
    initialReadiness?.pspDisbursement.eligibleProviders ?? []
  );
  const [employees, setEmployees] = useState<readonly PayrollEmployeeProfileRecord[]>(initialEmployees);
  const [batches, setBatches] = useState<readonly PayrollBatchRecord[]>(initialBatches);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(initialBatches[0]?.id ?? null);
  const [batchLines, setBatchLines] = useState<readonly PayrollLineItemRecord[]>([]);
  const [paymentInstructions, setPaymentInstructions] = useState<
    readonly PayrollPaymentInstructionRecord[]
  >([]);
  const [f20Events, setF20Events] = useState<readonly PayrollF20AccountingEventRecord[]>([]);
  const [auditEvents, setAuditEvents] = useState<readonly PayrollAuditEventRecord[]>([]);

  // Forms
  const [governanceModeDraft, setGovernanceModeDraft] = useState<PayrollGovernanceMode>(
    initialConfig?.governanceMode ?? 'bursar_proprietor'
  );
  const [defaultPspDraft, setDefaultPspDraft] = useState<string>(
    initialConfig?.defaultPspProvider ?? ''
  );
  const [newPeriodCode, setNewPeriodCode] = useState<string>(
    new Date().toISOString().slice(0, 7)
  );
  const [newBatchTitle, setNewBatchTitle] = useState<string>('');
  const [rejectReason, setRejectReason] = useState<string>('');
  const [selectedAuthPsp, setSelectedAuthPsp] = useState<string>('');

  const normalizedRole = currentUserRole.toLowerCase();
  const isProprietor = normalizedRole.includes('proprietor');
  const isPrincipal = normalizedRole.includes('principal') || normalizedRole.includes('admin');
  const isBursar = normalizedRole.includes('bursar') || normalizedRole.includes('finance');

  const canFinalizeSelectedBatch = useMemo(() => {
    if (!config) return false;
    if (isBursar && !isProprietor && !isPrincipal) return false;
    if (config.governanceMode === 'bursar_proprietor') return isProprietor;
    return isPrincipal;
  }, [config, isBursar, isPrincipal, isProprietor]);

  const eligiblePsps = useMemo(
    () => psps.filter(p => p.eligibleForPayrollDisbursement),
    [psps]
  );

  const selectedBatch = useMemo(
    () => batches.find(b => b.id === selectedBatchId) ?? null,
    [batches, selectedBatchId]
  );

  const loadWorkspace = useCallback(async () => {
    if (!schoolId) return;
    setLoading(true);
    setError(null);
    try {
      const [rd, cfg, eligible, emps, bts] = await Promise.all([
        payrollClient.getReadiness(schoolId),
        payrollClient.getGovernance(schoolId),
        payrollClient.listEligiblePsps(schoolId),
        payrollClient.listEmployees(schoolId),
        payrollClient.listBatches(schoolId)
      ]);
      setReadiness(rd);
      setConfig(cfg);
      setGovernanceModeDraft(cfg.governanceMode);
      setDefaultPspDraft(cfg.defaultPspProvider ?? '');
      setPsps(eligible);
      setEmployees(emps);
      setBatches(bts);
      if (!selectedBatchId && bts[0]) {
        setSelectedBatchId(bts[0].id);
      }
      const firstReady = eligible.find(p => p.eligibleForPayrollDisbursement);
      if (firstReady && !selectedAuthPsp) {
        setSelectedAuthPsp(cfg.defaultPspProvider || firstReady.providerCode);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load F21 Staff Payroll workspace.');
    } finally {
      setLoading(false);
    }
  }, [schoolId, selectedAuthPsp, selectedBatchId]);

  const loadBatchDetail = useCallback(
    async (batchId: string) => {
      try {
        const detail = await payrollClient.getBatchDetail(schoolId, batchId);
        setBatchLines(detail.lineItems);
        setPaymentInstructions(detail.paymentInstructions);
        setF20Events(detail.f20Events);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load payroll batch detail.');
      }
    },
    [schoolId]
  );

  useEffect(() => {
    if (!initialConfig && schoolId) {
      void loadWorkspace();
    }
  }, [initialConfig, loadWorkspace, schoolId]);

  useEffect(() => {
    if (selectedBatchId && !initialConfig) {
      void loadBatchDetail(selectedBatchId);
    }
  }, [initialConfig, loadBatchDetail, selectedBatchId]);

  const handleSaveGovernance = async () => {
    setError(null);
    setNotice(null);
    try {
      const updated = await payrollClient.updateGovernance(schoolId, {
        governanceMode: governanceModeDraft,
        defaultPspProvider: defaultPspDraft ? (defaultPspDraft as PayrollPspProviderCode) : null
      });
      setConfig(updated);
      setNotice(`Governance mode updated to ${governanceModeLabel(updated.governanceMode)}.`);
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update governance configuration.');
    }
  };

  const handleProvisionF21 = async () => {
    setError(null);
    setNotice(null);
    try {
      const provisioned = await payrollClient.provisionFeature({
        schoolId,
        applicationInstanceId: applicationInstanceId || schoolId,
        governanceMode: governanceModeDraft,
        currencyCode: 'NGN'
      });
      setConfig(provisioned);
      setNotice('F21 Staff Payroll Management has been provisioned for this school instance.');
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to provision F21 payroll.');
    }
  };

  const handleSyncHr = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await payrollClient.syncEmployeesFromHr(schoolId);
      setEmployees(res.profiles);
      setNotice(`Synchronized ${res.syncedCount} staff profile(s) from F3 HR employee directory.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'HR synchronization failed.');
    }
  };

  const handleCreateBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const created = await payrollClient.createBatch(schoolId, {
        periodCode: newPeriodCode,
        title: newBatchTitle || undefined
      });
      setNewBatchTitle('');
      setSelectedBatchId(created.id);
      setNotice(`Created draft payroll batch ${created.batchNumber}.`);
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create payroll batch.');
    }
  };

  const handleBatchAction = async (
    action: 'calculate' | 'submit' | 'finalize' | 'reject' | 'authorize' | 'initiate'
  ) => {
    if (!selectedBatch) return;
    setError(null);
    setNotice(null);
    try {
      if (action === 'calculate') {
        const res = await payrollClient.calculateBatch(schoolId, selectedBatch.id);
        setBatchLines(res.lineItems);
        setNotice(`Calculated ${res.lineItems.length} staff line item(s) for ${res.batch.batchNumber}.`);
      } else if (action === 'submit') {
        await payrollClient.submitBatch(schoolId, selectedBatch.id);
        setNotice(`Submitted ${selectedBatch.batchNumber} for finalizing authority review.`);
      } else if (action === 'reject') {
        await payrollClient.rejectBatch(schoolId, selectedBatch.id, rejectReason);
        setRejectReason('');
        setNotice(`Returned ${selectedBatch.batchNumber} to draft for revision.`);
      } else if (action === 'finalize') {
        const res = await payrollClient.finalizeBatch(schoolId, selectedBatch.id);
        setNotice(
          `Finalized ${res.batch.batchNumber}. Issued ${res.payslipsIssued} payslip(s); F11 Finance sync status: ${res.f20Event?.status ?? 'not posted'}.`
        );
      } else if (action === 'authorize') {
        if (!selectedAuthPsp) {
          setError('Select an eligible school PSP before authorizing salary disbursement.');
          return;
        }
        await payrollClient.authorizePayment(
          schoolId,
          selectedBatch.id,
          selectedAuthPsp as PayrollPspProviderCode
        );
        setNotice(`Authorized disbursement via ${selectedAuthPsp.toUpperCase()}.`);
      } else if (action === 'initiate') {
        const res = await payrollClient.initiatePayment(schoolId, selectedBatch.id);
        setPaymentInstructions(res.instructions);
        setNotice(
          res.idempotentReplay
            ? 'Payment instructions were already initiated (idempotent replay prevented duplicate payment).'
            : `Initiated ${res.instructions.length} disbursement instruction(s). Resulting batch status: ${res.batch.status}.`
        );
      }
      await loadWorkspace();
      await loadBatchDetail(selectedBatch.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Payroll workflow action failed.');
    }
  };

  const handleVerifyInstruction = async (instructionId: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await payrollClient.verifyInstruction(schoolId, instructionId);
      setNotice(
        `Verified with ${res.instruction.pspProvider.toUpperCase()}: ${res.reconciliation.reconciliationStatus} (${res.instruction.status}).`
      );
      if (selectedBatch) {
        await loadBatchDetail(selectedBatch.id);
      }
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Transfer verification failed.');
    }
  };

  const handleRetryInstruction = async (instructionId: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await payrollClient.retryInstruction(schoolId, instructionId);
      setNotice(`Controlled retry submitted (attempt #${res.retryInstruction.attemptCount}, status: ${res.retryInstruction.status}).`);
      if (selectedBatch) {
        await loadBatchDetail(selectedBatch.id);
      }
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Controlled retry rejected.');
    }
  };

  const handleLoadAudit = async () => {
    setError(null);
    try {
      const [aud, f20] = await Promise.all([
        payrollClient.listAuditEvents(schoolId),
        payrollClient.listF20Events(schoolId)
      ]);
      setAuditEvents(aud);
      setF20Events(f20);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load audit log.');
    }
  };

  const handleRetryF20 = async () => {
    setError(null);
    setNotice(null);
    try {
      const updated = await payrollClient.retryF20Events(schoolId);
      setF20Events(updated);
      setNotice('Re-evaluated pending F11 School Finance accounting outbox events.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retry F11 Finance events.');
    }
  };

  const currency = config?.currencyCode || 'NGN';
  const latestBatch = batches[0] ?? null;

  return (
    <div className="space-y-6 text-slate-900">
      {/* Header Bar */}
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            F21 — Staff Salaries, Allowances &amp; Payments Management
          </p>
          <h1 className="mt-1 text-xl font-semibold tracking-tight text-slate-900">
            {schoolName} Payroll Operations
          </h1>
          <p className="mt-0.5 text-sm text-slate-600">
            {config
              ? governanceModeLabel(config.governanceMode)
              : 'Configure school payroll governance, staff compensation, approvals, and verified PSP disbursements.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadWorkspace()}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Feedback Banners */}
      {error && (
        <div className="flex items-start gap-2 rounded-md border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="flex items-start gap-2 rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
          <span>{notice}</span>
        </div>
      )}

      {/* Unprovisioned Gate */}
      {!config && (
        <div className="rounded-lg border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">
            Activate F21 Staff Payroll for this School
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            F21 provisions independently without silently enabling F3 HR or F11 Finance. Choose the
            governance model matching your school structure.
          </p>
          <div className="mt-4 max-w-xl space-y-3">
            <label className="block text-xs font-medium text-slate-700">
              Payroll Governance Mode
              <select
                value={governanceModeDraft}
                onChange={e => setGovernanceModeDraft(e.target.value as PayrollGovernanceMode)}
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                <option value="bursar_proprietor">
                  Mode A — School Bursar prepares; Proprietor reviews, finalizes &amp; authorizes payment
                </option>
                <option value="bursar_principal">
                  Mode B — School Bursar prepares; Principal reviews, finalizes &amp; authorizes payment
                </option>
                <option value="principal_only">
                  Mode C — Principal-Only (small school without separate bursar or proprietor)
                </option>
              </select>
            </label>
            <button
              type="button"
              onClick={() => void handleProvisionF21()}
              className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Provision F21 Staff Payroll
            </button>
          </div>
        </div>
      )}

      {/* KPI Strip */}
      {config && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Finalizing Authority</div>
            <div className="mt-1 text-base font-semibold capitalize text-slate-900">
              {config.finalizingAuthorityRole}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {config.bursarRequired ? 'Dual-control (Bursar + Authority)' : 'Single-authority Mode C'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Payroll-Eligible Staff</div>
            <div className="mt-1 text-xl font-semibold tabular-nums text-slate-900">
              {employees.filter(e => e.payrollEligible).length}
              <span className="ml-1.5 text-xs font-normal text-slate-500">
                / {employees.length} profiles
              </span>
            </div>
            <div className="mt-1 text-xs text-slate-500">
              HR: {readiness?.hrIntegration.available ? 'Connected (F3)' : 'Not provisioned'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Latest Batch Net Pay</div>
            <div className="mt-1 text-xl font-semibold tabular-nums text-slate-900">
              {latestBatch ? formatMinorCurrency(latestBatch.totalNetMinor, currency) : '—'}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {latestBatch ? `${latestBatch.periodCode} (${latestBatch.status})` : 'No batches created'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Eligible School PSPs</div>
            <div className="mt-1 text-xl font-semibold tabular-nums text-slate-900">
              {eligiblePsps.length}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {eligiblePsps.length > 0
                ? eligiblePsps.map(p => p.displayName).join(', ')
                : 'No eligible PSP configured'}
            </div>
          </div>
        </div>
      )}

      {/* Segmented Navigation Tabs */}
      {config && (
        <div className="flex flex-wrap gap-1 border-b border-slate-200">
          {(
            [
              { id: 'billing', label: 'Billing & Collections (CSIBPR)', icon: Receipt },
              { id: 'governance', label: 'Governance & Readiness', icon: ShieldCheck },
              { id: 'staff', label: 'Staff & Compensation', icon: Users },
              { id: 'batches', label: 'Payroll Runs & Approvals', icon: Calculator },
              { id: 'payments', label: 'PSP Payments & F11 Sync', icon: CreditCard },
              { id: 'audit', label: 'Reports & Audit Trail', icon: FileSpreadsheet }
            ] as const
          ).map(tab => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setActiveTab(tab.id);
                  if (tab.id === 'audit') void handleLoadAudit();
                }}
                className={`inline-flex items-center gap-2 border-b-2 px-3 py-2.5 text-xs font-semibold transition-colors ${
                  active
                    ? 'border-slate-900 text-slate-900'
                    : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-800'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>
      )}

      {/* TAB 0: F21.1 / F21.6 / F21.7 SCHOOL BILLING & PAYMENTS RUNTIME (CSIBPR) */}
      {config && activeTab === 'billing' && (
        <SchoolBillingPaymentsPanel
          schoolId={schoolId}
          schoolName={schoolName}
          currentUserRole={currentUserRole}
        />
      )}

      {/* TAB 1: GOVERNANCE & READINESS */}
      {config && activeTab === 'governance' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex items-center gap-2">
              <Building2 className="h-4 w-4 text-slate-700" />
              <h2 className="text-sm font-semibold text-slate-900">
                School Payroll Governance &amp; Default PSP
              </h2>
            </div>

            <div className="space-y-3">
              <label className="block text-xs font-medium text-slate-700">
                Authorization Governance Mode
                <select
                  value={governanceModeDraft}
                  onChange={e => setGovernanceModeDraft(e.target.value as PayrollGovernanceMode)}
                  className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                >
                  <option value="bursar_proprietor">
                    Mode A — Bursar Prepares, Proprietor Finalizes &amp; Authorizes
                  </option>
                  <option value="bursar_principal">
                    Mode B — Bursar Prepares, Principal Finalizes &amp; Authorizes
                  </option>
                  <option value="principal_only">
                    Mode C — Principal-Only (Small School Single Authority)
                  </option>
                </select>
              </label>

              <label className="block text-xs font-medium text-slate-700">
                Default Eligible School PSP (Discovered from SCME / School Payment Providers)
                <select
                  value={defaultPspDraft}
                  onChange={e => setDefaultPspDraft(e.target.value)}
                  disabled={eligiblePsps.length === 0}
                  className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:bg-slate-100"
                >
                  <option value="">
                    {eligiblePsps.length === 0
                      ? 'No eligible active school PSP configured'
                      : 'Select default school PSP...'}
                  </option>
                  {eligiblePsps.map(p => (
                    <option key={p.providerCode} value={p.providerCode}>
                      {p.displayName} ({p.environment}) —{' '}
                      {p.supportsBulkTransfer ? 'Bulk & Single Transfer' : 'Single Transfer'}
                    </option>
                  ))}
                </select>
              </label>

              <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
                <p className="font-semibold text-slate-800">Role Separation Safeguard</p>
                <p className="mt-1">
                  School Bursar accounts never automatically acquire finalization or payment
                  authorization rights. In Mode C, Principal self-finalization is explicitly
                  recorded in the immutable audit log.
                </p>
              </div>

              <button
                type="button"
                onClick={() => void handleSaveGovernance()}
                className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Save Governance Settings
              </button>
            </div>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
            <h2 className="text-sm font-semibold text-slate-900">
              Platform Dependency &amp; Integration Readiness
            </h2>
            <div className="divide-y divide-slate-200 text-xs">
              <div className="py-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-800">F3 HR Employee Master</span>
                  <span className="font-medium text-slate-600">
                    {readiness?.hrIntegration.available ? 'Connected' : 'Not Provisioned'}
                  </span>
                </div>
                <p className="mt-1 text-slate-600">{readiness?.hrIntegration.message}</p>
              </div>
              <div className="py-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-800">F11 School Finance General Ledger</span>
                  <span className="font-medium text-slate-600">
                    {readiness?.f20FinanceIntegration.available ? 'Connected' : 'Outbox Preserved'}
                  </span>
                </div>
                <p className="mt-1 text-slate-600">{readiness?.f20FinanceIntegration.message}</p>
              </div>
              <div className="py-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-800">School PSP Disbursement (SCME)</span>
                  <span className="font-medium text-slate-600">
                    {readiness?.pspDisbursement.canExecuteDisbursements ? 'Ready' : 'Action Required'}
                  </span>
                </div>
                <p className="mt-1 text-slate-600">{readiness?.pspDisbursement.message}</p>
              </div>
              <div className="py-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-800">Statutory Tax &amp; Pension Policy</span>
                  <span className="font-medium text-slate-600">{config.taxJurisdiction}</span>
                </div>
                <p className="mt-1 text-slate-600">
                  PAYE: {config.payeEnabled ? 'Enabled' : 'Disabled'} · Pension: Employee{' '}
                  {(config.pensionEmployeeRateBps / 100).toFixed(1)}% / Employer{' '}
                  {(config.pensionEmployerRateBps / 100).toFixed(1)}%
                </p>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* TAB 2: STAFF & COMPENSATION */}
      {config && activeTab === 'staff' && (
        <section className="rounded-lg border border-slate-200 bg-white">
          <div className="flex flex-col gap-3 border-b border-slate-200 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Staff Payroll Registry</h2>
              <p className="text-xs text-slate-500">
                Linked to F3 HR employee identifiers without duplicating HR master records.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleSyncHr()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Sync from F3 HR
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="px-4 py-2.5 font-semibold">Staff</th>
                  <th className="px-4 py-2.5 font-semibold">Category</th>
                  <th className="px-4 py-2.5 font-semibold">HR Status</th>
                  <th className="px-4 py-2.5 font-semibold text-right">Basic Salary</th>
                  <th className="px-4 py-2.5 font-semibold">Payout Account</th>
                  <th className="px-4 py-2.5 font-semibold">Eligible</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {employees.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                      No staff payroll profiles registered yet. Sync from F3 HR or enroll staff profiles.
                    </td>
                  </tr>
                ) : (
                  employees.map(emp => (
                    <tr key={emp.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-slate-900">{emp.displayName}</div>
                        <div className="text-[11px] text-slate-500">{emp.staffNumber}</div>
                      </td>
                      <td className="px-4 py-2.5 capitalize text-slate-700">
                        {emp.staffCategory.replace('_', ' ')}
                      </td>
                      <td className="px-4 py-2.5 capitalize text-slate-700">
                        {emp.employmentStatus.replace('_', ' ')}
                      </td>
                      <td className="px-4 py-2.5 text-right font-medium tabular-nums text-slate-900">
                        {formatMinorCurrency(emp.basicSalaryMinor, currency)}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">
                        {emp.bankName && emp.accountNumberMasked
                          ? `${emp.bankName} · ${emp.accountNumberMasked}`
                          : 'Missing bank details'}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${
                            emp.payrollEligible
                              ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                              : 'border-slate-300 bg-slate-100 text-slate-600'
                          }`}
                        >
                          {emp.payrollEligible ? 'Eligible' : 'Excluded'}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* TAB 3: PAYROLL RUNS & FINALIZING AUTHORIZATION */}
      {config && activeTab === 'batches' && (
        <div className="space-y-6">
          <form
            onSubmit={e => void handleCreateBatch(e)}
            className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-4 sm:flex-row sm:items-end"
          >
            <label className="text-xs font-medium text-slate-700">
              Payroll Period (YYYY-MM)
              <input
                type="text"
                value={newPeriodCode}
                onChange={e => setNewPeriodCode(e.target.value)}
                required
                className="mt-1 block w-40 rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-900"
              />
            </label>
            <label className="flex-1 text-xs font-medium text-slate-700">
              Batch Title (Optional)
              <input
                type="text"
                value={newBatchTitle}
                onChange={e => setNewBatchTitle(e.target.value)}
                placeholder="e.g. September 2026 Monthly Staff Payroll"
                className="mt-1 block w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-900"
              />
            </label>
            <button
              type="submit"
              className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Create Draft Batch
            </button>
          </form>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Batch List */}
            <div className="lg:col-span-4 rounded-lg border border-slate-200 bg-white divide-y divide-slate-200">
              <div className="p-3 text-xs font-semibold text-slate-700 bg-slate-50">
                Payroll Batches ({batches.length})
              </div>
              {batches.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  No payroll batches yet.
                </div>
              ) : (
                batches.map(b => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => setSelectedBatchId(b.id)}
                    className={`w-full text-left p-3 transition-colors ${
                      selectedBatchId === b.id ? 'bg-slate-100' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900">{b.batchNumber}</span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusBorderTone(
                          b.status
                        )}`}
                      >
                        {b.status}
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-slate-600">{b.title}</div>
                    <div className="mt-1 flex justify-between text-[11px] text-slate-500 tabular-nums">
                      <span>{b.employeeCount} staff</span>
                      <span>Net {formatMinorCurrency(b.totalNetMinor, b.currencyCode)}</span>
                    </div>
                  </button>
                ))
              )}
            </div>

            {/* Selected Batch Review & Authorization Detail */}
            <div className="lg:col-span-8 rounded-lg border border-slate-200 bg-white p-5 space-y-4">
              {!selectedBatch ? (
                <p className="text-xs text-slate-500">Select a payroll batch to review totals and actions.</p>
              ) : (
                <>
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">
                          {selectedBatch.title}
                        </h3>
                        <span
                          className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${statusBorderTone(
                            selectedBatch.status
                          )}`}
                        >
                          {selectedBatch.status}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {selectedBatch.batchNumber} · Period {selectedBatch.periodCode} · Finalizing
                        Authority: <span className="capitalize font-medium">{selectedBatch.finalizingAuthorityRoleSnapshot}</span>
                        {selectedBatch.sameActorFinalized && ' · Mode C Same-Actor Finalized'}
                      </p>
                    </div>
                  </div>

                  {/* Financial Totals Summary */}
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
                    <div className="rounded border border-slate-200 p-3">
                      <div className="text-slate-500">Gross Payroll</div>
                      <div className="mt-1 font-semibold tabular-nums text-slate-900">
                        {formatMinorCurrency(selectedBatch.totalGrossMinor, selectedBatch.currencyCode)}
                      </div>
                    </div>
                    <div className="rounded border border-slate-200 p-3">
                      <div className="text-slate-500">Employee Deductions</div>
                      <div className="mt-1 font-semibold tabular-nums text-slate-900">
                        {formatMinorCurrency(
                          selectedBatch.totalEmployeeDeductionsMinor,
                          selectedBatch.currencyCode
                        )}
                      </div>
                    </div>
                    <div className="rounded border border-slate-200 p-3">
                      <div className="text-slate-500">Employer Contributions</div>
                      <div className="mt-1 font-semibold tabular-nums text-slate-900">
                        {formatMinorCurrency(
                          selectedBatch.totalEmployerContributionsMinor,
                          selectedBatch.currencyCode
                        )}
                      </div>
                    </div>
                    <div className="rounded border border-slate-200 bg-slate-50 p-3">
                      <div className="text-slate-600 font-medium">Total Net Payable</div>
                      <div className="mt-1 font-bold tabular-nums text-slate-900">
                        {formatMinorCurrency(selectedBatch.totalNetMinor, selectedBatch.currencyCode)}
                      </div>
                    </div>
                  </div>

                  {/* Workflow Controls */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {['DRAFT', 'CALCULATED', 'REVIEWED', 'REJECTED'].includes(selectedBatch.status) && (
                      <button
                        type="button"
                        onClick={() => void handleBatchAction('calculate')}
                        className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                      >
                        Calculate / Recalculate
                      </button>
                    )}

                    {['CALCULATED', 'REVIEWED'].includes(selectedBatch.status) &&
                      selectedBatch.governanceModeSnapshot !== 'principal_only' && (
                        <button
                          type="button"
                          onClick={() => void handleBatchAction('submit')}
                          className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                        >
                          Submit for {selectedBatch.finalizingAuthorityRoleSnapshot} Authorization
                        </button>
                      )}

                    {canFinalizeSelectedBatch &&
                      (['AWAITING_FINAL_AUTHORIZATION', 'SUBMITTED', 'APPROVED'].includes(
                        selectedBatch.status
                      ) ||
                        (selectedBatch.governanceModeSnapshot === 'principal_only' &&
                          selectedBatch.status === 'CALCULATED')) && (
                        <button
                          type="button"
                          onClick={() => void handleBatchAction('finalize')}
                          className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800"
                        >
                          <Lock className="h-3.5 w-3.5" />
                          Approve &amp; Finalize Payroll
                        </button>
                      )}
                  </div>

                  {canFinalizeSelectedBatch &&
                    ['AWAITING_FINAL_AUTHORIZATION', 'SUBMITTED'].includes(selectedBatch.status) && (
                      <div className="flex flex-col gap-2 rounded-md border border-slate-200 bg-slate-50 p-3 sm:flex-row">
                        <input
                          type="text"
                          value={rejectReason}
                          onChange={e => setRejectReason(e.target.value)}
                          placeholder="Reason for returning batch to draft..."
                          className="flex-1 rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => void handleBatchAction('reject')}
                          disabled={!rejectReason.trim()}
                          className="rounded border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                        >
                          Return to Draft
                        </button>
                      </div>
                    )}

                  {/* Employee Breakdown Table */}
                  <div className="overflow-x-auto border border-slate-200 rounded-md">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                          <th className="px-3 py-2 font-semibold">Employee</th>
                          <th className="px-3 py-2 font-semibold text-right">Basic</th>
                          <th className="px-3 py-2 font-semibold text-right">Allowances</th>
                          <th className="px-3 py-2 font-semibold text-right">Gross</th>
                          <th className="px-3 py-2 font-semibold text-right">Deductions</th>
                          <th className="px-3 py-2 font-semibold text-right">Net Pay</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {batchLines.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                              Run calculation to generate employee payroll line items.
                            </td>
                          </tr>
                        ) : (
                          batchLines.map(line => (
                            <tr key={line.id}>
                              <td className="px-3 py-2">
                                <div className="font-medium text-slate-900">{line.employeeName}</div>
                                <div className="text-[11px] text-slate-500">
                                  {line.staffNumber} · {line.accountNumberMaskedSnapshot || 'No bank acct'}
                                </div>
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                {formatMinorCurrency(line.basicSalaryMinor, selectedBatch.currencyCode)}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                {formatMinorCurrency(
                                  line.allowancesTotalMinor + line.additionalEarningsMinor,
                                  selectedBatch.currencyCode
                                )}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                {formatMinorCurrency(line.grossPayMinor, selectedBatch.currencyCode)}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-rose-700">
                                -{formatMinorCurrency(
                                  line.totalEmployeeDeductionsMinor,
                                  selectedBatch.currencyCode
                                )}
                              </td>
                              <td className="px-3 py-2 text-right font-semibold tabular-nums text-slate-900">
                                {formatMinorCurrency(line.netPayMinor, selectedBatch.currencyCode)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: PSP DISBURSEMENTS & F20 SYNC */}
      {config && activeTab === 'payments' && (
        <div className="space-y-6">
          {/* Eligible School PSP Panel */}
          <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Salary Disbursement Execution (Existing School PSPs Only)
                </h2>
                <p className="text-xs text-slate-500">
                  Uses only active school PSPs configured in Payment Providers (SCME). Credentials
                  are never stored or exposed in Payroll.
                </p>
              </div>
            </div>

            {eligiblePsps.length === 0 ? (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900">
                <p className="font-semibold">Electronic Disbursement Unavailable — No Eligible School PSP</p>
                <p className="mt-1">
                  This school currently has no active, transfer-capable PSP provisioned in SCME.
                  Payroll preparation, calculation, approval, and payslips continue to operate, but
                  electronic salary disbursement is disabled until an eligible PSP is configured.
                </p>
              </div>
            ) : selectedBatch ? (
              <div className="flex flex-wrap items-end gap-3 rounded-md border border-slate-200 bg-slate-50 p-4">
                <label className="text-xs font-medium text-slate-700">
                  Selected PSP for {selectedBatch.batchNumber}
                  <select
                    value={selectedAuthPsp}
                    onChange={e => setSelectedAuthPsp(e.target.value)}
                    disabled={selectedBatch.status !== 'FINALIZED'}
                    className="mt-1 block rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 disabled:bg-slate-100"
                  >
                    {eligiblePsps.map(p => (
                      <option key={p.providerCode} value={p.providerCode}>
                        {p.displayName} ({p.supportsBulkTransfer ? 'Bulk + Single' : 'Single'})
                      </option>
                    ))}
                  </select>
                </label>

                {selectedBatch.status === 'FINALIZED' && canFinalizeSelectedBatch && (
                  <button
                    type="button"
                    onClick={() => void handleBatchAction('authorize')}
                    className="inline-flex items-center gap-1.5 rounded-md bg-indigo-700 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-800"
                  >
                    <ClipboardCheck className="h-3.5 w-3.5" />
                    Authorize Payment
                  </button>
                )}

                {selectedBatch.status === 'PAYMENT_AUTHORIZED' && (
                  <button
                    type="button"
                    onClick={() => void handleBatchAction('initiate')}
                    className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800"
                  >
                    <CreditCard className="h-3.5 w-3.5" />
                    Initiate Disbursement via {selectedBatch.selectedPspProvider?.toUpperCase()}
                  </button>
                )}
              </div>
            ) : null}

            {/* Per-Employee Payment Instructions Table */}
            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-3 py-2 font-semibold">Employee / Key</th>
                    <th className="px-3 py-2 font-semibold">PSP</th>
                    <th className="px-3 py-2 font-semibold text-right">Amount</th>
                    <th className="px-3 py-2 font-semibold">Status</th>
                    <th className="px-3 py-2 font-semibold">Verified Ref</th>
                    <th className="px-3 py-2 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {paymentInstructions.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                        No disbursement instructions initiated for the selected batch.
                      </td>
                    </tr>
                  ) : (
                    paymentInstructions.map(instr => (
                      <tr key={instr.id}>
                        <td className="px-3 py-2">
                          <div className="font-medium text-slate-900">
                            {instr.employeeName || instr.employeeProfileId}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500">
                            {instr.idempotencyKey}
                          </div>
                        </td>
                        <td className="px-3 py-2 uppercase text-slate-700">{instr.pspProvider}</td>
                        <td className="px-3 py-2 text-right font-medium tabular-nums">
                          {formatMinorCurrency(instr.amountMinor, instr.currencyCode)}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${statusBorderTone(
                              instr.status
                            )}`}
                          >
                            {instr.status}
                          </span>
                          {instr.failureReason && (
                            <div className="mt-1 text-[11px] text-rose-700">{instr.failureReason}</div>
                          )}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-600">
                          {instr.providerReference || '—'}
                        </td>
                        <td className="px-3 py-2 text-right space-x-2">
                          {['pending_verification', 'reconciliation_required', 'processing'].includes(
                            instr.status
                          ) && (
                            <button
                              type="button"
                              onClick={() => void handleVerifyInstruction(instr.id)}
                              className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-50"
                            >
                              Verify Status
                            </button>
                          )}
                          {instr.status === 'failed' && (
                            <button
                              type="button"
                              onClick={() => void handleRetryInstruction(instr.id)}
                              className="rounded border border-indigo-300 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-800 hover:bg-indigo-100"
                            >
                              Controlled Retry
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

          {/* F11 School Finance Outbox Panel */}
          <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  F11 School Finance Accounting Integration
                </h2>
                <p className="text-xs text-slate-500">
                  Idempotent double-entry journals posted into canonical F11 General Ledger.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleRetryF20()}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Retry Pending F11 Events
              </button>
            </div>
            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-3 py-2 font-semibold">Event Type</th>
                    <th className="px-3 py-2 font-semibold">Idempotency Key</th>
                    <th className="px-3 py-2 font-semibold text-right">Amount</th>
                    <th className="px-3 py-2 font-semibold">F11 Status</th>
                    <th className="px-3 py-2 font-semibold">Journal ID</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {f20Events.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-5 text-center text-slate-500">
                        No F11 accounting events recorded for this batch yet.
                      </td>
                    </tr>
                  ) : (
                    f20Events.map(evt => (
                      <tr key={evt.id}>
                        <td className="px-3 py-2 font-medium text-slate-900">{evt.eventType}</td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-600">
                          {evt.idempotencyKey}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">
                          {formatMinorCurrency(evt.amountMinor, evt.currencyCode)}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${statusBorderTone(
                              evt.status
                            )}`}
                          >
                            {evt.status}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-600">
                          {evt.f20JournalEntryId || '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 5: AUDIT TRAIL */}
      {config && activeTab === 'audit' && (
        <section className="rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-200 p-4">
            <h2 className="text-sm font-semibold text-slate-900">Immutable Payroll Audit Trail</h2>
            <p className="text-xs text-slate-500">
              Append-only ledger of governance changes, compensation updates, approvals,
              finalizations, and payment actions.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="px-4 py-2 font-semibold">Timestamp</th>
                  <th className="px-4 py-2 font-semibold">Action</th>
                  <th className="px-4 py-2 font-semibold">Actor Role</th>
                  <th className="px-4 py-2 font-semibold">Target</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {auditEvents.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-6 text-center text-slate-500">
                      No payroll audit events recorded yet.
                    </td>
                  </tr>
                ) : (
                  auditEvents.map(ev => (
                    <tr key={ev.id}>
                      <td className="px-4 py-2 font-mono text-[11px] text-slate-600">
                        {ev.createdAt.slice(0, 19).replace('T', ' ')} UTC
                      </td>
                      <td className="px-4 py-2 font-medium text-slate-900">{ev.action}</td>
                      <td className="px-4 py-2 capitalize text-slate-700">{ev.actorRole || 'system'}</td>
                      <td className="px-4 py-2 font-mono text-[11px] text-slate-600">
                        {ev.targetType}:{ev.targetId.slice(0, 8)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
};
