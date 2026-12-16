import React, { useCallback, useEffect, useState } from 'react';
import { Activity, Cpu, RefreshCw, Save, ShieldAlert } from 'lucide-react';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';

interface AiProviderConfigDto {
  provider_key?: string;
  primary_model?: string;
  fallback_model?: string;
  rate_limit_rpm?: number;
  global_daily_token_limit?: number;
  enabled?: boolean;
  [k: string]: unknown;
}

interface AiUsageSummaryDto {
  total_requests?: number;
  total_tokens?: number;
  failed_requests?: number;
  [k: string]: unknown;
}

interface AiRecentRequestDto {
  id: string;
  task_type: string;
  model: string;
  total_tokens?: number;
  status: string;
  [k: string]: unknown;
}

export const PlatformAiAdminTab: React.FC = () => {
  const [providerConfig, setProviderConfig] = useState<AiProviderConfigDto | null>(null);
  const [usageSummary, setUsageSummary] = useState<AiUsageSummaryDto | null>(null);
  const [recentRequests, setRecentRequests] = useState<AiRecentRequestDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [primaryModel, setPrimaryModel] = useState('gemini-2.5-flash');
  const [fallbackModel, setFallbackModel] = useState('gemini-2.5-pro');
  const [rateLimitRpm, setRateLimitRpm] = useState(120);
  const [globalTokenLimit, setGlobalTokenLimit] = useState(50000000);
  const [enabled, setEnabled] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [provRes, usageRes] = await Promise.all([
        reusableFeaturesClient.aiAdvisor.platformGetProviders(),
        reusableFeaturesClient.aiAdvisor.platformGetUsage()
      ]);
      setProviderConfig((provRes.provider ?? null) as AiProviderConfigDto | null);
      setUsageSummary((usageRes.summary ?? null) as AiUsageSummaryDto | null);
      setRecentRequests((usageRes.recentRequests || []) as AiRecentRequestDto[]);
      if (provRes.provider) {
        setPrimaryModel(String(provRes.provider.primary_model || 'gemini-2.5-flash'));
        setFallbackModel(String(provRes.provider.fallback_model || 'gemini-2.5-pro'));
        setRateLimitRpm(Number(provRes.provider.rate_limit_rpm || 120));
        setGlobalTokenLimit(Number(provRes.provider.global_daily_token_limit || 50000000));
        setEnabled(provRes.provider.enabled !== false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Central AI Gateway platform governance.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.aiAdvisor.platformUpdateProviders({
        primaryModel,
        fallbackModel,
        rateLimitRpm,
        globalDailyTokenLimit: globalTokenLimit,
        enabled
      });
      setProviderConfig((res.provider ?? null) as AiProviderConfigDto | null);
      setNotice('Control-plane AI provider policy updated.');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update platform AI provider settings.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900 p-5">
        <div>
          <h2 className="text-lg font-bold text-white flex items-center gap-2">
            <Cpu className="w-5 h-5 text-purple-400" />
            Central AI Gateway Platform Administration
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Control-plane governance for Gemini models, fallback policies, rate limits, and global token/failure telemetry.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Telemetry
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-amber-700/70 bg-amber-950/40 p-3 text-xs text-amber-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-700/70 bg-emerald-950/40 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {/* Metrics */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-[11px] uppercase text-slate-400">Total Gateway Requests</div>
          <div className="mt-1 text-2xl font-bold text-white tabular-nums">
            {Number(usageSummary?.total_requests || 0).toLocaleString()}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-[11px] uppercase text-slate-400">Total Tokens Consumed</div>
          <div className="mt-1 text-2xl font-bold text-purple-300 tabular-nums">
            {Number(usageSummary?.total_tokens || 0).toLocaleString()}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-[11px] uppercase text-slate-400">Failed / Blocked Calls</div>
          <div className="mt-1 text-2xl font-bold text-rose-400 tabular-nums">
            {Number(usageSummary?.failed_requests || 0).toLocaleString()}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <form onSubmit={handleSave} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4 text-xs">
          <h3 className="text-sm font-bold text-white">Model Routing, Fallback &amp; Quota Configuration</h3>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-slate-400">Primary Model</span>
              <input
                value={primaryModel}
                onChange={e => setPrimaryModel(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Fallback Model</span>
              <input
                value={fallbackModel}
                onChange={e => setFallbackModel(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Rate Limit (RPM)</span>
              <input
                type="number"
                min={1}
                value={rateLimitRpm}
                onChange={e => setRateLimitRpm(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Global Daily Token Limit</span>
              <input
                type="number"
                min={1000}
                value={globalTokenLimit}
                onChange={e => setGlobalTokenLimit(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
              />
            </label>
          </div>
          <label className="flex items-center gap-2 text-slate-300">
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
            Central AI Gateway Enabled
          </label>
          <div className="text-[11px] text-slate-400">
            Active Provider: <strong className="text-slate-200">{providerConfig?.provider_key || 'google_gemini'}</strong>
          </div>
          <button
            type="submit"
            className="rounded-xl bg-purple-600 hover:bg-purple-500 px-4 py-2 font-semibold text-white inline-flex items-center gap-1.5"
          >
            <Save className="w-3.5 h-3.5" />
            Save Platform AI Settings
          </button>
        </form>

        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Activity className="w-4 h-4 text-sky-400" />
            Recent AI Gateway Execution Audit
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-300">
              <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Task</th>
                  <th className="py-2 pr-3">Model</th>
                  <th className="py-2 pr-3">Tokens</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {recentRequests.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-6 text-center text-slate-400">
                      No AI gateway invocations logged yet.
                    </td>
                  </tr>
                ) : (
                  recentRequests.map(req => (
                    <tr key={req.id}>
                      <td className="py-2 pr-3">{req.task_type}</td>
                      <td className="py-2 pr-3 font-mono text-[11px]">{req.model}</td>
                      <td className="py-2 pr-3 tabular-nums">{Number(req.total_tokens || 0).toLocaleString()}</td>
                      <td className="py-2">{req.status}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
