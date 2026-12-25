import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  GitCompare,
  Layers,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  XCircle
} from 'lucide-react';
import {
  UNIFIED_LIFECYCLE_STATUS_META,
  UNIFIED_SCHOOL_LIFECYCLE_STATUSES,
  areAllMandatoryActivationGatesPassed,
  type CanonicalInstanceCompositionRecord,
  type UnifiedDryRunEvaluationResult,
  type UnifiedLifecycleEventRecord,
  type UnifiedLifecycleRunRecord,
  type UnifiedSchoolLifecycleStatus
} from '../../packages/shared-types/src/unifiedSchoolLifecycle';
import type {
  CanonicalFeatureSuiteId,
  ProvisioningCompositionModel
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import { unifiedSchoolLifecycleClient } from '../services/unifiedSchoolLifecycleClient';

interface UnifiedSchoolLifecyclePanelProps {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  schoolName: string;
}

const SUITE_OPTIONS: Array<{ id: CanonicalFeatureSuiteId; label: string }> = [
  { id: 'administration', label: 'School Administration Suite' },
  { id: 'teaching', label: 'Teaching & Curriculum Suite' },
  { id: 'assessment', label: 'Assessment & Remediation Suite' },
  { id: 'accounts_billing', label: 'Accounts & Billing Suite' },
  { id: 'logistics_support', label: 'Logistics & Support Suite' }
];

function toneClasses(status: UnifiedSchoolLifecycleStatus, gatesPassed: boolean): string {
  // Never display operational emerald tone unless status is operational AND every mandatory gate passed
  if (status === 'operational' && gatesPassed) {
    return 'text-emerald-400';
  }
  const tone = UNIFIED_LIFECYCLE_STATUS_META[status].tone;
  switch (tone) {
    case 'danger':
      return 'text-rose-400';
    case 'warning':
      return 'text-amber-400';
    case 'info':
      return 'text-sky-400';
    default:
      return 'text-slate-300';
  }
}

export const UnifiedSchoolLifecyclePanel: React.FC<UnifiedSchoolLifecyclePanelProps> = ({
  tenantId,
  schoolId,
  applicationInstanceId,
  schoolName
}) => {
  const [runs, setRuns] = useState<UnifiedLifecycleRunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [selectedEvents, setSelectedEvents] = useState<UnifiedLifecycleEventRecord[]>([]);
  const [activeComposition, setActiveComposition] =
    useState<CanonicalInstanceCompositionRecord | null>(null);
  const [compositionHistory, setCompositionHistory] = useState<
    CanonicalInstanceCompositionRecord[]
  >([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [actionBusy, setActionBusy] = useState<boolean>(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);

  // Composer state for Dry-Run, Mode A, or Mode B
  const [composerMode, setComposerMode] = useState<
    'new_school_instance' | 'existing_instance_upgrade'
  >('existing_instance_upgrade');
  const [provisioningModel, setProvisioningModel] =
    useState<ProvisioningCompositionModel>('application_plus_suites');
  const [selectedSuites, setSelectedSuites] = useState<CanonicalFeatureSuiteId[]>([
    'administration'
  ]);
  const [dryRunResult, setDryRunResult] = useState<UnifiedDryRunEvaluationResult | null>(null);
  const [piamRefInput, setPiamRefInput] = useState<string>('');
  const [adminEmailInput, setAdminEmailInput] = useState<string>('principal@school.edu.ng');

  const refreshData = useCallback(async () => {
    setLoading(true);
    setErrorBanner(null);
    try {
      const [fetchedRuns, compRes] = await Promise.all([
        unifiedSchoolLifecycleClient.listRuns({ tenantId, applicationInstanceId }),
        unifiedSchoolLifecycleClient.getCompositionHistory(applicationInstanceId, tenantId)
      ]);
      setRuns(fetchedRuns);
      setActiveComposition(compRes.activeComposition);
      setCompositionHistory(compRes.history);
      if (fetchedRuns.length > 0) {
        setSelectedRunId(prev => prev || fetchedRuns[0].runId);
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to load unified lifecycle records.'
      );
    } finally {
      setLoading(false);
    }
  }, [tenantId, applicationInstanceId]);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  const selectedRun = runs.find(r => r.runId === selectedRunId) ?? runs[0] ?? null;
  const activeRunId = selectedRun?.runId ?? '';

  useEffect(() => {
    if (!activeRunId) {
      setSelectedEvents([]);
      return;
    }
    unifiedSchoolLifecycleClient
      .getRunDetails(activeRunId)
      .then(res => setSelectedEvents(res.events))
      .catch(() => setSelectedEvents([]));
  }, [activeRunId]);

  const toggleSuite = (suiteId: CanonicalFeatureSuiteId) => {
    setSelectedSuites(prev =>
      prev.includes(suiteId) ? prev.filter(s => s !== suiteId) : [...prev, suiteId]
    );
  };

  const handleDryRun = async () => {
    setActionBusy(true);
    setErrorBanner(null);
    setNoticeBanner(null);
    try {
      const result = await unifiedSchoolLifecycleClient.evaluateDryRun({
        operationMode: composerMode,
        tenantId,
        schoolId,
        applicationInstanceId,
        provisioningModel,
        selectedSuites
      });
      setDryRunResult(result);
      setNoticeBanner(
        `Dry-run completed with zero state mutations. Recommended status: ${UNIFIED_LIFECYCLE_STATUS_META[result.recommendedStatus].label}.`
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Dry-run evaluation failed.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleSubmitRequest = async () => {
    setActionBusy(true);
    setErrorBanner(null);
    setNoticeBanner(null);
    try {
      const idempotencyKey = `ui_${composerMode}_${applicationInstanceId}_${Date.now()}`;
      const run =
        composerMode === 'new_school_instance'
          ? await unifiedSchoolLifecycleClient.submitModeARequest({
              tenantId,
              schoolId,
              applicationInstanceId,
              schoolName,
              idempotencyKey,
              provisioningModel,
              selectedSuites
            })
          : await unifiedSchoolLifecycleClient.requestModeBUpgrade(applicationInstanceId, {
              tenantId,
              schoolId,
              idempotencyKey,
              provisioningModel,
              selectedSuites
            });
      setSelectedRunId(run.runId);
      setNoticeBanner(
        `Created ${run.operationMode === 'new_school_instance' ? 'Mode A provisioning' : 'Mode B upgrade'} run ${run.runId} (${UNIFIED_LIFECYCLE_STATUS_META[run.unifiedStatus].label}).`
      );
      await refreshData();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Lifecycle submission failed.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleRunAction = async (
    action: 'approve' | 'execute' | 'retry' | 'activate' | 'rollback'
  ) => {
    if (!selectedRun) return;
    setActionBusy(true);
    setErrorBanner(null);
    setNoticeBanner(null);
    try {
      let updated: UnifiedLifecycleRunRecord;
      if (action === 'approve') {
        updated = await unifiedSchoolLifecycleClient.approveRun(selectedRun.runId, {
          approved: true,
          reason: 'Approved via Unified Lifecycle Control Panel',
          piamApprovalReference: piamRefInput.trim() || undefined
        });
      } else if (action === 'execute') {
        updated = await unifiedSchoolLifecycleClient.executeRun(selectedRun.runId);
      } else if (action === 'retry') {
        updated = await unifiedSchoolLifecycleClient.retryRun(selectedRun.runId);
      } else if (action === 'activate') {
        updated = await unifiedSchoolLifecycleClient.activateRun(selectedRun.runId, {
          adminOwnerVerified: true,
          adminEmail: adminEmailInput.trim(),
          invitationDelivered: true,
          adminActivated: true
        });
      } else {
        updated = await unifiedSchoolLifecycleClient.rollbackRun(
          selectedRun.runId,
          'Operator requested governed rollback to previous verified composition'
        );
      }
      setNoticeBanner(
        `Run ${updated.runId} transitioned to ${UNIFIED_LIFECYCLE_STATUS_META[updated.unifiedStatus].label}.`
      );
      await refreshData();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : `Lifecycle action '${action}' failed.`);
    } finally {
      setActionBusy(false);
    }
  };

  const selectedGatesPassed = selectedRun
    ? areAllMandatoryActivationGatesPassed(selectedRun.activationGates)
    : false;
  const effectiveOperational =
    Boolean(selectedRun) &&
    selectedRun?.unifiedStatus === 'operational' &&
    selectedGatesPassed;

  return (
    <div className="space-y-6 text-slate-100">
      {/* Summary Header Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold text-white tracking-tight">
            Unified School Provisioning & Composition Lifecycle
          </h2>
          <p className="text-xs text-slate-400">
            Instance <span className="font-mono text-slate-200">{applicationInstanceId}</span> · Tenant{' '}
            <span className="font-mono text-slate-200">{tenantId}</span> · Active Composition{' '}
            <span className="font-mono tabular-nums text-slate-200">
              {activeComposition ? `v${activeComposition.compositionVersion}` : 'None (Unprovisioned)'}
            </span>{' '}
            · Governed States{' '}
            <span className="font-mono tabular-nums text-slate-200">
              {UNIFIED_SCHOOL_LIFECYCLE_STATUSES.length}
            </span>
          </p>
        </div>

        <button
          type="button"
          onClick={() => void refreshData()}
          disabled={loading}
          className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Lifecycle State
        </button>
      </div>

      {errorBanner && (
        <div className="bg-rose-950/60 border border-rose-800 rounded-xl px-4 py-3 text-xs text-rose-200 flex items-center gap-2">
          <XCircle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{errorBanner}</span>
        </div>
      )}

      {noticeBanner && (
        <div className="bg-slate-900 border border-slate-700 rounded-xl px-4 py-3 text-xs text-slate-200 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-sky-400 shrink-0" />
          <span>{noticeBanner}</span>
        </div>
      )}

      {/* Mode A / Mode B Composition Planner & Submission */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-5 bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-white">
              Composition Planner (Dry-Run · Mode A · Mode B)
            </h3>
            <span className="text-[11px] font-mono text-slate-400">F0 SIRAT Always Enforced</span>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setComposerMode('new_school_instance')}
              className={`px-3 py-2 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                composerMode === 'new_school_instance'
                  ? 'bg-slate-800 border-sky-500 text-white'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              Mode A: New Instance
            </button>
            <button
              type="button"
              onClick={() => setComposerMode('existing_instance_upgrade')}
              className={`px-3 py-2 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                composerMode === 'existing_instance_upgrade'
                  ? 'bg-slate-800 border-sky-500 text-white'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              Mode B: Upgrade Existing
            </button>
          </div>

          <div className="space-y-2">
            <label className="block text-[11px] font-medium text-slate-400 uppercase tracking-wider">
              Provisioning Model
            </label>
            <select
              value={provisioningModel}
              onChange={e => setProvisioningModel(e.target.value as ProvisioningCompositionModel)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
            >
              <option value="application_only">Model A · Application + Mandatory F0</option>
              <option value="application_plus_suites">Model B · Application + Standardised Suites</option>
              <option value="application_plus_features">Model C · Application + Individual Features</option>
              <option value="application_plus_suites_and_features">
                Model D · Application + Suites + Features
              </option>
            </select>
          </div>

          {provisioningModel !== 'application_only' && (
            <div className="space-y-2">
              <span className="block text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                Canonical Suites
              </span>
              <div className="space-y-1.5">
                {SUITE_OPTIONS.map(suite => (
                  <label
                    key={suite.id}
                    className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 cursor-pointer hover:border-slate-700"
                  >
                    <span>{suite.label}</span>
                    <input
                      type="checkbox"
                      checked={selectedSuites.includes(suite.id)}
                      onChange={() => toggleSuite(suite.id)}
                      className="accent-sky-500"
                    />
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center gap-2 pt-2">
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => void handleDryRun()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-100 transition-colors cursor-pointer disabled:opacity-50"
            >
              <GitCompare className="w-3.5 h-3.5" />
              Evaluate Dry-Run
            </button>
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => void handleSubmitRequest()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white transition-colors cursor-pointer disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              {composerMode === 'new_school_instance' ? 'Submit Mode A' : 'Request Mode B'}
            </button>
          </div>

          {dryRunResult && (
            <div className="bg-slate-950 border border-slate-800 rounded-lg p-3.5 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium text-slate-300">Dry-Run Evaluation (No Mutation)</span>
                <span className={`font-mono font-medium ${dryRunResult.valid ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {dryRunResult.valid ? 'VALID' : 'BLOCKED'}
                </span>
              </div>
              <p className="text-slate-400">
                Recommended: <span className="text-slate-200">{UNIFIED_LIFECYCLE_STATUS_META[dryRunResult.recommendedStatus].label}</span> ·
                Features: <span className="font-mono tabular-nums text-slate-200">{dryRunResult.proposedComposition.resolvedInstallOrder.length}</span> ·
                PIAM: <span className="text-slate-200">{dryRunResult.requiresPiamApproval ? 'Required' : 'Not Required'}</span>
              </p>
              {dryRunResult.compositionDelta && (
                <p className="text-slate-400 font-mono text-[11px]">
                  Delta +{dryRunResult.compositionDelta.featuresToInstall.length} install ·{' '}
                  {dryRunResult.compositionDelta.featuresToUpgrade.length} upgrade ·{' '}
                  {dryRunResult.compositionDelta.featuresToDisable.length +
                    dryRunResult.compositionDelta.featuresToDeprovision.length}{' '}
                  disable (data preserved)
                </p>
              )}
              {dryRunResult.blockers.length > 0 && (
                <ul className="space-y-1 text-rose-300 text-[11px] pt-1 border-t border-slate-800">
                  {dryRunResult.blockers.map((b, i) => (
                    <li key={`${b.code}_${i}`}>
                      {b.code}: {b.summary}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Active Run Inspector, Gates, Delta & Governance Actions */}
        <div className="lg:col-span-7 bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-semibold text-white">Governed Lifecycle Runs</h3>
              <p className="text-[11px] text-slate-400">
                Operational status is strictly withheld until every mandatory activation gate passes.
              </p>
            </div>
            {runs.length > 0 && (
              <select
                value={selectedRun?.runId ?? ''}
                onChange={e => setSelectedRunId(e.target.value)}
                className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200"
              >
                {runs.map(r => (
                  <option key={r.runId} value={r.runId}>
                    {r.runId} · {r.operationMode === 'new_school_instance' ? 'Mode A' : 'Mode B'} ·{' '}
                    {r.unifiedStatus}
                  </option>
                ))}
              </select>
            )}
          </div>

          {!selectedRun ? (
            <div className="py-10 text-center text-xs text-slate-400 space-y-1">
              <Layers className="w-6 h-6 mx-auto text-slate-600" />
              <p>No unified lifecycle runs recorded yet for this instance.</p>
              <p>Use the planner to run a non-mutating dry-run or submit a governed Mode A / Mode B run.</p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Primary Run Status Header */}
              <div className="bg-slate-950 border border-slate-800 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-xs">
                    {effectiveOperational ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    ) : selectedRun.unifiedStatus.includes('blocked') ||
                      selectedRun.unifiedStatus.includes('failed') ? (
                      <AlertTriangle className="w-4 h-4 text-rose-400" />
                    ) : (
                      <Clock className="w-4 h-4 text-amber-400" />
                    )}
                    <span className={`font-semibold ${toneClasses(selectedRun.unifiedStatus, selectedGatesPassed)}`}>
                      {UNIFIED_LIFECYCLE_STATUS_META[selectedRun.unifiedStatus].label}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 font-mono">
                    {selectedRun.operationMode} · target v{selectedRun.targetCompositionVersion} ·
                    IIAPE {selectedRun.iiapeProfileId ?? 'pending'}@v{selectedRun.iiapeProfileVersion ?? 0}
                    {selectedRun.operationMode === 'existing_instance_upgrade'
                      ? ` · liveUpgradeApplied=${String(selectedRun.iiapeLiveUpgradeApplied)}`
                      : ''}
                  </p>
                </div>

                {/* Contextual Governance Actions */}
                <div className="flex flex-wrap items-center gap-2">
                  {selectedRun.unifiedStatus === 'awaiting_internal_approval' && (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        placeholder="PIAM ref (if required)"
                        value={piamRefInput}
                        onChange={e => setPiamRefInput(e.target.value)}
                        className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-slate-200 w-36"
                      />
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => void handleRunAction('approve')}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
                      >
                        Approve
                      </button>
                    </div>
                  )}

                  {(selectedRun.unifiedStatus === 'provisioning_queued' ||
                    selectedRun.unifiedStatus === 'upgrade_pending') && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void handleRunAction('execute')}
                      className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white cursor-pointer"
                    >
                      Execute Run
                    </button>
                  )}

                  {(selectedRun.unifiedStatus === 'partially_completed' ||
                    selectedRun.unifiedStatus === 'deployment_verification_pending' ||
                    selectedRun.unifiedStatus === 'upgrade_failed_or_recovery_required') && (
                    <>
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => void handleRunAction('retry')}
                        className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-xs font-medium text-white cursor-pointer"
                      >
                        Resume From Checkpoint
                      </button>
                      {selectedRun.operationMode === 'existing_instance_upgrade' && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void handleRunAction('rollback')}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-rose-300 cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Rollback to v{selectedRun.previousComposition?.compositionVersion}
                        </button>
                      )}
                    </>
                  )}

                  {selectedRun.unifiedStatus === 'activation_pending' &&
                    selectedRun.operationMode === 'new_school_instance' && (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="email"
                          value={adminEmailInput}
                          onChange={e => setAdminEmailInput(e.target.value)}
                          className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-slate-200 w-44"
                        />
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void handleRunAction('activate')}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
                        >
                          Verify & Activate
                        </button>
                      </div>
                    )}
                </div>
              </div>

              {/* Explicit Blockers / External Commissioning Notice */}
              {selectedRun.blockers.length > 0 && (
                <div className="bg-amber-950/40 border border-amber-800/70 rounded-lg p-3.5 space-y-1.5">
                  <div className="text-xs font-semibold text-amber-300">
                    Active Blockers & External Commissioning Requirements ({selectedRun.blockers.length})
                  </div>
                  {selectedRun.blockers.map((blocker, idx) => (
                    <div key={`${blocker.code}_${idx}`} className="text-[11px] text-amber-100/90">
                      <span className="font-mono text-amber-300">{blocker.code}</span> · {blocker.summary}{' '}
                      <span className="text-slate-300">Action: {blocker.actionRequired}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Activation Gates Matrix */}
              <div className="space-y-2">
                <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                  Mandatory Activation Gates
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {Object.entries(selectedRun.activationGates).map(([gateKey, gate]) => (
                    <div
                      key={gateKey}
                      className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-2 text-[11px] flex items-center justify-between gap-2"
                    >
                      <span className="text-slate-300 truncate">{gateKey.replace(/([A-Z])/g, ' $1')}</span>
                      <span
                        className={`font-mono shrink-0 ${
                          gate.passed
                            ? 'text-emerald-400'
                            : gate.required
                              ? 'text-amber-400'
                              : 'text-slate-500'
                        }`}
                      >
                        {gate.passed ? 'PASS' : gate.required ? 'PENDING' : 'N/A'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Step Checkpoints & Audit Events */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                    Execution Checkpoints
                  </div>
                  <div className="bg-slate-950 border border-slate-800 rounded-lg divide-y divide-slate-800/80 max-h-56 overflow-y-auto">
                    {selectedRun.steps.map(step => (
                      <div key={step.stepKey} className="px-3 py-2 text-[11px] flex items-center justify-between gap-2">
                        <span className="text-slate-200 truncate">
                          {step.stepOrder}. {step.label}
                        </span>
                        <span
                          className={`font-mono uppercase shrink-0 ${
                            step.status === 'completed'
                              ? 'text-emerald-400'
                              : step.status === 'failed' || step.status === 'blocked'
                                ? 'text-rose-400'
                                : 'text-slate-400'
                          }`}
                        >
                          {step.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                    Composition History & Audit Trail
                  </div>
                  <div className="bg-slate-950 border border-slate-800 rounded-lg divide-y divide-slate-800/80 max-h-56 overflow-y-auto">
                    {compositionHistory.map(comp => (
                      <div key={comp.compositionRecordId} className="px-3 py-2 text-[11px] flex items-center justify-between gap-2">
                        <span className="font-mono text-slate-200">
                          v{comp.compositionVersion} · {comp.resolvedFeatures.length} features
                        </span>
                        <span
                          className={`font-mono uppercase ${
                            comp.status === 'active' ? 'text-emerald-400' : 'text-slate-400'
                          }`}
                        >
                          {comp.status}
                        </span>
                      </div>
                    ))}
                    {selectedEvents.slice(-5).map(ev => (
                      <div key={ev.eventId} className="px-3 py-2 text-[11px] text-slate-400">
                        <span className="font-mono text-slate-200">{ev.eventType}</span> · {ev.toStatus}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
