import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  History,
  Layers,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sliders
} from 'lucide-react';
import {
  REUSABLE_FEATURE_IDS,
  type FeatureLifecycleState,
  type InstanceFeatureRecord,
  type InstanceFeatureTransitionEvent,
  type ReusableFeatureId
} from '../../packages/shared-types/src/reusableFeatures';
import { REUSABLE_FEATURE_CATALOG } from '../data/reusableFeatureCatalog';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';

export interface ReusableFeaturesProvisioningPanelProps {
  mode: 'selection' | 'governance';
  instanceId?: string;
  schoolId?: string;
  selectedFeatures?: Record<ReusableFeatureId, boolean>;
  onToggleFeature?: (featureId: ReusableFeatureId, nextEnabled: boolean) => void;
  title?: string;
  subtitle?: string;
}

const LIFECYCLE_BADGE: Record<FeatureLifecycleState, string> = {
  available: 'bg-slate-800 text-slate-300 border-slate-700',
  installed: 'bg-sky-950/70 text-sky-300 border-sky-700/60',
  configured: 'bg-indigo-950/70 text-indigo-300 border-indigo-700/60',
  entitled: 'bg-indigo-950/80 text-indigo-200 border-indigo-500/50',
  enabled: 'bg-emerald-950/70 text-emerald-300 border-emerald-600/60',
  operational: 'bg-emerald-950 text-emerald-300 border-emerald-500',
  degraded: 'bg-amber-950/70 text-amber-300 border-amber-600/70',
  suspended: 'bg-rose-950/70 text-rose-300 border-rose-700/70',
  disabled: 'bg-slate-900 text-slate-400 border-slate-700'
};

export const ReusableFeaturesProvisioningPanel: React.FC<ReusableFeaturesProvisioningPanelProps> = ({
  mode,
  instanceId,
  schoolId,
  selectedFeatures,
  onToggleFeature,
  title = 'Independent Reusable School Features (5 Decoupled Modules)',
  subtitle = 'Each module can be installed, configured, entitled, enabled, suspended, or deprovisioned independently with zero cross-feature coupling.'
}) => {
  const [records, setRecords] = useState<InstanceFeatureRecord[]>([]);
  const [events, setEvents] = useState<InstanceFeatureTransitionEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyFeature, setBusyFeature] = useState<string | null>(null);
  const [localSelection, setLocalSelection] = useState<Record<ReusableFeatureId, boolean>>({
    adaptive_remedial_engine: selectedFeatures?.adaptive_remedial_engine ?? false,
    ai_curriculum_advisor: selectedFeatures?.ai_curriculum_advisor ?? false,
    secure_cbt_lockdown: selectedFeatures?.secure_cbt_lockdown ?? false,
    bursary_psp_multi_split: selectedFeatures?.bursary_psp_multi_split ?? false,
    parent_ward_security_hub: selectedFeatures?.parent_ward_security_hub ?? false
  });

  useEffect(() => {
    if (selectedFeatures) {
      setLocalSelection(selectedFeatures);
    }
  }, [selectedFeatures]);

  const effectiveSelection = selectedFeatures || localSelection;

  const refreshGovernance = useCallback(async () => {
    if (mode !== 'governance' || !instanceId) return;
    setLoading(true);
    setError(null);
    try {
      const [featRes, evRes] = await Promise.all([
        reusableFeaturesClient.listInstanceFeatures(instanceId),
        reusableFeaturesClient.listFeatureEvents(instanceId).catch(() => ({ success: true, events: [] }))
      ]);
      setRecords(featRes.features || []);
      setEvents(evRes.events || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch instance feature lifecycle states.');
    } finally {
      setLoading(false);
    }
  }, [mode, instanceId]);

  useEffect(() => {
    void refreshGovernance();
  }, [refreshGovernance]);

  const handleToggleSelection = (featureId: ReusableFeatureId) => {
    const next = !effectiveSelection[featureId];
    setLocalSelection(prev => ({ ...prev, [featureId]: next }));
    if (onToggleFeature) {
      onToggleFeature(featureId, next);
    }
  };

  const handleTransition = async (
    featureId: ReusableFeatureId,
    action:
      | 'install'
      | 'configure'
      | 'entitle'
      | 'enable'
      | 'mark_operational'
      | 'suspend'
      | 'disable'
      | 'upgrade'
      | 'deprovision'
  ) => {
    if (!instanceId) return;
    setBusyFeature(featureId);
    setError(null);
    setNotice(null);
    try {
      const catalog = REUSABLE_FEATURE_CATALOG[featureId];
      const payload: Record<string, unknown> = {
        schoolId: schoolId || null,
        reason: `Governance transition (${action}) from admin console`
      };
      if (action === 'configure' || action === 'install') {
        payload.settings = catalog.defaultSettings;
      }
      if (action === 'entitle') {
        payload.entitled = true;
      }
      if (action === 'upgrade') {
        payload.templateVersion = catalog.templateVersion;
      }
      await reusableFeaturesClient.transitionFeature(instanceId, featureId, action, payload);
      setNotice(`${catalog.title}: action "${action}" committed cleanly.`);
      await refreshGovernance();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to execute "${action}" on ${featureId}.`);
    } finally {
      setBusyFeature(null);
    }
  };

  const handleProvisionSelectedBundle = async () => {
    if (!instanceId) return;
    const chosen = REUSABLE_FEATURE_IDS.filter(fid => Boolean(effectiveSelection[fid]));
    setBusyFeature('bundle');
    setError(null);
    setNotice(null);
    try {
      await reusableFeaturesClient.provisionFeatureBundle(instanceId, {
        schoolId: schoolId || null,
        selectedFeatures: chosen
      });
      setNotice(`Independently provisioned ${chosen.length} selected reusable feature(s).`);
      await refreshGovernance();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to provision selected feature bundle.');
    } finally {
      setBusyFeature(null);
    }
  };

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-950/70 p-4 space-y-4 text-xs text-slate-200">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="text-sm font-bold text-white flex items-center gap-2">
            <Layers className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{title}</span>
          </h4>
          <p className="text-[11px] text-slate-400 mt-1">{subtitle}</p>
        </div>

        {mode === 'governance' && instanceId && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleProvisionSelectedBundle()}
              disabled={busyFeature === 'bundle'}
              className="rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3 py-1.5 font-semibold text-white flex items-center gap-1.5"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Sync Selected Modules</span>
            </button>
            <button
              type="button"
              onClick={() => void refreshGovernance()}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-300 hover:bg-slate-800 flex items-center gap-1"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-amber-700/70 bg-amber-950/40 p-2.5 text-amber-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div role="status" className="rounded-lg border border-emerald-700/70 bg-emerald-950/40 p-2.5 text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {REUSABLE_FEATURE_IDS.map(featureId => {
          const catalog = REUSABLE_FEATURE_CATALOG[featureId];
          const record = records.find(r => r.featureId === featureId);
          const state: FeatureLifecycleState = record?.lifecycleState || 'available';
          const isSelected = Boolean(effectiveSelection[featureId]);

          return (
            <div
              key={featureId}
              className={`rounded-xl border p-3.5 space-y-2.5 transition-all ${
                (mode === 'selection' ? isSelected : record?.entitled && ['enabled', 'operational', 'degraded'].includes(state))
                  ? 'border-emerald-600/60 bg-slate-900/90'
                  : 'border-slate-800 bg-slate-900/50'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-bold text-white text-xs">{catalog.title}</span>
                    <span className="font-mono text-[10px] text-slate-400">v{record?.templateVersion || catalog.templateVersion}</span>
                  </div>
                  <div className="font-mono text-[10px] text-indigo-300 mt-0.5">{featureId}</div>
                </div>

                {mode === 'selection' ? (
                  <label className="flex items-center gap-1.5 cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => handleToggleSelection(featureId)}
                      className="rounded border-slate-700 bg-slate-950 text-emerald-600"
                    />
                    <span className={`font-semibold ${isSelected ? 'text-emerald-400' : 'text-slate-400'}`}>
                      {isSelected ? 'Selected' : 'Excluded'}
                    </span>
                  </label>
                ) : (
                  <span className={`px-2 py-0.5 rounded border text-[10px] font-bold uppercase ${LIFECYCLE_BADGE[state]}`}>
                    {state}
                  </span>
                )}
              </div>

              <p className="text-[11px] text-slate-300 leading-relaxed">{catalog.summary}</p>

              <div className="text-[10px] text-slate-400 flex flex-wrap gap-x-3 gap-y-1">
                <span>Migrations: {catalog.requiredMigrations.join(', ')}</span>
                <span>Permissions: {catalog.requiredPermissions.length}</span>
                <span>Independent of other 4 modules</span>
              </div>

              <p className="text-[10px] text-amber-300/90 bg-amber-950/20 border border-amber-800/30 rounded px-2 py-1">
                {catalog.honestLimitations[0]}
              </p>

              {mode === 'governance' && instanceId && (
                <div className="pt-2 border-t border-slate-800 flex flex-wrap gap-1.5">
                  {state === 'available' && (
                    <button
                      type="button"
                      disabled={busyFeature === featureId}
                      onClick={() => void handleTransition(featureId, 'install')}
                      className="rounded bg-sky-700 hover:bg-sky-600 px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                    >
                      Install
                    </button>
                  )}
                  {(state === 'installed' || state === 'disabled') && (
                    <button
                      type="button"
                      disabled={busyFeature === featureId}
                      onClick={() => void handleTransition(featureId, 'configure')}
                      className="rounded bg-indigo-700 hover:bg-indigo-600 px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                    >
                      Configure
                    </button>
                  )}
                  {(state === 'configured' || state === 'installed') && (
                    <button
                      type="button"
                      disabled={busyFeature === featureId}
                      onClick={() => void handleTransition(featureId, 'entitle')}
                      className="rounded bg-indigo-600 hover:bg-indigo-500 px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                    >
                      Entitle
                    </button>
                  )}
                  {(state === 'entitled' || state === 'suspended' || state === 'disabled') && (
                    <button
                      type="button"
                      disabled={busyFeature === featureId}
                      onClick={() => void handleTransition(featureId, 'enable')}
                      className="rounded bg-emerald-600 hover:bg-emerald-500 px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                    >
                      Enable
                    </button>
                  )}
                  {(state === 'enabled' || state === 'degraded') && (
                    <button
                      type="button"
                      disabled={busyFeature === featureId}
                      onClick={() => void handleTransition(featureId, 'mark_operational')}
                      className="rounded bg-emerald-700 hover:bg-emerald-600 px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                    >
                      Verify Operational
                    </button>
                  )}
                  {(state === 'enabled' || state === 'operational' || state === 'degraded') && (
                    <button
                      type="button"
                      disabled={busyFeature === featureId}
                      onClick={() => void handleTransition(featureId, 'suspend')}
                      className="rounded bg-amber-700 hover:bg-amber-600 px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                    >
                      Suspend
                    </button>
                  )}
                  {state !== 'available' && state !== 'disabled' && (
                    <button
                      type="button"
                      disabled={busyFeature === featureId}
                      onClick={() => void handleTransition(featureId, 'disable')}
                      className="rounded bg-slate-700 hover:bg-slate-600 px-2 py-1 text-[10px] font-semibold text-slate-200 disabled:opacity-50"
                    >
                      Disable
                    </button>
                  )}
                  {state !== 'available' && (
                    <button
                      type="button"
                      disabled={busyFeature === featureId}
                      onClick={() => void handleTransition(featureId, 'deprovision')}
                      className="rounded bg-rose-900/80 hover:bg-rose-800 px-2 py-1 text-[10px] font-semibold text-rose-200 disabled:opacity-50"
                    >
                      Deprovision (Retain Data)
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {mode === 'governance' && events.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
            <History className="w-3.5 h-3.5 text-indigo-400" />
            <span>Immutable Feature Lifecycle Audit Log (Latest {Math.min(events.length, 6)})</span>
          </div>
          <ul className="space-y-1 text-[10px] font-mono text-slate-400">
            {events.slice(0, 6).map(ev => (
              <li key={ev.id} className="flex flex-wrap justify-between gap-2 border-b border-slate-800/60 pb-1">
                <span>
                  {ev.featureId}: {ev.fromState || 'none'} -&gt; <strong className="text-emerald-300">{ev.toState}</strong> ({ev.action})
                </span>
                <span>{ev.createdAt}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};
