import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Lock, ShieldAlert } from 'lucide-react';
import type {
  FeatureLifecycleState,
  InstanceFeatureRecord,
  ReusableFeatureId
} from '../../packages/shared-types/src/reusableFeatures';
import { REUSABLE_FEATURE_CATALOG } from '../data/reusableFeatureCatalog';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';

export function useInstanceFeatureRecord(instanceId: string | undefined, featureId: ReusableFeatureId) {
  const [record, setRecord] = useState<InstanceFeatureRecord | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(instanceId));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!instanceId) {
      setLoading(false);
      return;
    }
    let mounted = true;
    setLoading(true);
    setError(null);
    reusableFeaturesClient
      .listInstanceFeatures(instanceId)
      .then(res => {
        if (!mounted) return;
        const found = res.features.find(f => f.featureId === featureId) || null;
        setRecord(found);
      })
      .catch(err => {
        if (!mounted) return;
        setError(err instanceof Error ? err.message : 'Unable to load feature entitlement state.');
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [instanceId, featureId]);

  return { record, loading, error };
}

const STATE_BADGE_STYLES: Record<FeatureLifecycleState, string> = {
  available: 'bg-slate-800 text-slate-300 border-slate-700',
  installed: 'bg-slate-800 text-sky-300 border-sky-700/60',
  configured: 'bg-indigo-950/60 text-indigo-300 border-indigo-700/60',
  entitled: 'bg-indigo-950/70 text-indigo-200 border-indigo-600/60',
  enabled: 'bg-emerald-950/60 text-emerald-300 border-emerald-700/60',
  operational: 'bg-emerald-950/80 text-emerald-300 border-emerald-600',
  degraded: 'bg-amber-950/70 text-amber-300 border-amber-700/70',
  suspended: 'bg-rose-950/70 text-rose-300 border-rose-700/70',
  disabled: 'bg-slate-900 text-slate-400 border-slate-700'
};

export interface ReusableFeatureGateBannerProps {
  featureId: ReusableFeatureId;
  record: InstanceFeatureRecord | null;
  loading?: boolean;
  error?: string | null;
}

export const ReusableFeatureGateBanner: React.FC<ReusableFeatureGateBannerProps> = ({
  featureId,
  record,
  loading,
  error
}) => {
  const catalog = REUSABLE_FEATURE_CATALOG[featureId];
  const state = record?.lifecycleState || 'available';
  const isActive = record && record.entitled && (state === 'enabled' || state === 'operational' || state === 'degraded');

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-4 space-y-2 text-xs text-slate-300">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {isActive ? (
            state === 'degraded' ? (
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            )
          ) : (
            <Lock className="w-4 h-4 text-slate-400 shrink-0" />
          )}
          <span className="font-semibold text-white">{catalog.title}</span>
          <span className="font-mono text-[11px] text-slate-400">v{record?.templateVersion || catalog.templateVersion}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold uppercase tracking-wide ${STATE_BADGE_STYLES[state]}`}>
            {loading ? 'checking' : state}
          </span>
          {record?.entitled === false && (
            <span className="px-2 py-0.5 rounded border border-rose-700/70 bg-rose-950/60 text-rose-300 text-[11px] font-semibold">
              Unentitled
            </span>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-amber-800/60 bg-amber-950/40 p-2.5 text-amber-200">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>Lifecycle & entitlement verification requires an authenticated school PostgreSQL session ({error}).</span>
        </div>
      )}

      {!loading && !error && !record && (
        <div role="status" className="rounded-lg border border-slate-700 bg-slate-900/90 p-2.5 text-slate-300">
          This independent module is currently <strong className="text-white">not provisioned for this school instance</strong> (`available`). Provision, configure, and entitle{' '}
          <code className="text-indigo-300">{featureId}</code> in Feature Governance to execute writes.
        </div>
      )}

      {!error && record && !isActive && (
        <div role="status" className="rounded-lg border border-slate-700 bg-slate-900/90 p-2.5 text-slate-300">
          This independent module is currently <strong className="text-white">{state}</strong>
          {!record.entitled ? ' (not entitled for this school instance)' : ''}. Enable and entitle{' '}
          <code className="text-indigo-300">{featureId}</code> in Feature Governance to execute writes.
        </div>
      )}

      {state === 'degraded' && record?.degradedReason && (
        <div className="rounded-lg border border-amber-700/60 bg-amber-950/30 p-2.5 text-amber-200">
          Degraded dependency notice: {record.degradedReason}
        </div>
      )}

      <div className="text-[11px] text-slate-400">
        {catalog.honestLimitations[0]}
      </div>
    </div>
  );
};
