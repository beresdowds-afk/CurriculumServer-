import React, { useCallback, useEffect, useState } from 'react';
import { unifiedApiClient } from '../services/unifiedApiClient';
import {
  ShieldCheck,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Play,
  RotateCw,
  Download,
  Terminal,
  ShieldAlert
} from 'lucide-react';

interface QaSuiteDescriptor {
  suiteId: string;
  name: string;
  description: string;
  readOnly: boolean;
}

interface QaCheckResult {
  id?: string;
  suiteId: string;
  checkCode: string;
  checkName: string;
  featureId?: string | null;
  severity: 'critical' | 'high' | 'medium' | 'low';
  status: 'passed' | 'failed' | 'degraded' | 'externally_blocked';
  isReleaseBlocker: boolean;
  durationMs: number;
  summary: string;
  evidenceJson: Record<string, unknown>;
  executedAt: string;
}

interface QaExecutionRun {
  id: string;
  applicationInstanceId: string;
  triggerMode: 'manual' | 'scheduled' | 'pre_release_gate';
  overallStatus: 'passed' | 'failed' | 'degraded' | 'blocked';
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  degradedChecks: number;
  criticalBlockers: number;
  releaseBlocked: boolean;
  startedAt: string;
  completedAt: string;
  checks?: QaCheckResult[];
}

function getAuthHeaders(): HeadersInit {
  const token = unifiedApiClient.getActiveToken() || '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'fetch'
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export const QualityAssuranceTab: React.FC<{ applicationInstanceId?: string }> = ({
  applicationInstanceId = ''
}) => {
  const [instanceIdInput, setInstanceIdInput] = useState(applicationInstanceId);
  const [suites, setSuites] = useState<QaSuiteDescriptor[]>([]);
  const [runs, setRuns] = useState<QaExecutionRun[]>([]);
  const [activeRun, setActiveRun] = useState<QaExecutionRun | null>(null);
  const [activeSuiteFilter, setActiveSuiteFilter] = useState<string>('all');
  const [isLoading, setIsLoading] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadQaState = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const [suitesRes, runsRes] = await Promise.all([
        fetch('/api/v1/qa/suites', { headers: getAuthHeaders(), credentials: 'include' }),
        fetch(
          instanceIdInput.trim()
            ? `/api/v1/qa/runs?applicationInstanceId=${encodeURIComponent(instanceIdInput.trim())}`
            : '/api/v1/qa/runs',
          { headers: getAuthHeaders(), credentials: 'include' }
        )
      ]);

      if (!suitesRes.ok || !runsRes.ok) {
        const failedRes = !suitesRes.ok ? suitesRes : runsRes;
        const body = await failedRes.json().catch(() => ({}));
        setErrorMessage(
          body.error ||
            `QA Engine unavailable (HTTP ${failedRes.status}). Sign in with a verified tenant account possessing qa.runs.read and ensure PostgreSQL is connected.`
        );
        return;
      }

      const suitesPayload = await suitesRes.json();
      const runsPayload = await runsRes.json();
      setSuites(Array.isArray(suitesPayload.suites) ? suitesPayload.suites : []);
      const fetchedRuns: QaExecutionRun[] = Array.isArray(runsPayload.runs) ? runsPayload.runs : [];
      setRuns(fetchedRuns);

      if (fetchedRuns.length > 0) {
        const detailRes = await fetch(`/api/v1/qa/runs/${encodeURIComponent(fetchedRuns[0].id)}`, {
          headers: getAuthHeaders(),
          credentials: 'include'
        });
        if (detailRes.ok) {
          const detailPayload = await detailRes.json();
          setActiveRun(detailPayload.run ?? fetchedRuns[0]);
        } else {
          setActiveRun(fetchedRuns[0]);
        }
      }
    } catch {
      setErrorMessage(
        'Unable to reach the server-side Quality Assurance Execution Engine (/api/v1/qa/*). No fabricated local results are shown.'
      );
    } finally {
      setIsLoading(false);
    }
  }, [instanceIdInput]);

  useEffect(() => {
    void loadQaState();
  }, [loadQaState]);

  const executeQaSuite = async (selectedSuites?: string[]) => {
    if (!instanceIdInput.trim()) {
      setErrorMessage('Provide a valid Application Instance UUID before running server-side QA verification.');
      return;
    }
    setIsExecuting(true);
    setErrorMessage(null);
    try {
      const res = await fetch('/api/v1/qa/runs', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({
          applicationInstanceId: instanceIdInput.trim(),
          triggerMode: 'manual',
          ...(selectedSuites && selectedSuites.length > 0 ? { suites: selectedSuites } : {})
        })
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.run) {
        setErrorMessage(
          body.error ||
            `QA run execution rejected (HTTP ${res.status}). Ensure you have qa.runs.execute permission and live PostgreSQL connectivity.`
        );
        return;
      }
      setActiveRun(body.run);
      setRuns(prev => [body.run, ...prev]);
    } catch {
      setErrorMessage('Failed to execute server-side QA run. Network or database dependency is unavailable.');
    } finally {
      setIsExecuting(false);
    }
  };

  const checks = activeRun?.checks ?? [];
  const filteredChecks =
    activeSuiteFilter === 'all' ? checks : checks.filter(c => c.suiteId === activeSuiteFilter);

  const downloadQaReport = () => {
    if (!activeRun) return;
    const blob = new Blob([JSON.stringify(activeRun, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `qa_execution_run_${activeRun.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6 pb-12">
      <div className="bg-gradient-to-r from-emerald-900 via-teal-900 to-slate-900 rounded-2xl p-6 text-white shadow-xl">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div>
            <div className="flex items-center gap-2 text-emerald-400 text-sm font-semibold uppercase tracking-wider mb-1">
              <ShieldCheck className="w-4 h-4" /> Immutable Read-Only QA Verification Engine
            </div>
            <h1 className="text-2xl font-bold">Quality Assurance Execution Cockpit</h1>
            <p className="text-emerald-100/80 text-sm mt-1 max-w-2xl">
              Executes real read-only PostgreSQL, Forced-RLS, RBAC, storage quota, custom domain DNS/TLS, edge sync, and double-entry accounting checks persisted to immutable audit records.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={instanceIdInput}
              onChange={e => setInstanceIdInput(e.target.value)}
              placeholder="Application Instance UUID"
              className="px-3 py-2 rounded-xl bg-white/10 border border-white/20 text-sm text-white placeholder-emerald-200/60 w-64"
            />
            <button
              onClick={() => void executeQaSuite()}
              disabled={isExecuting}
              className="px-4 py-2.5 bg-emerald-500 hover:bg-emerald-600 text-white font-medium rounded-xl shadow-lg transition flex items-center gap-2 disabled:opacity-50"
            >
              {isExecuting ? <RotateCw className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              {isExecuting ? 'Executing Live Checks...' : 'Run All QA Suites'}
            </button>
            <button
              onClick={downloadQaReport}
              disabled={!activeRun}
              className="px-4 py-2.5 bg-white/10 hover:bg-white/20 text-white font-medium rounded-xl border border-white/20 transition flex items-center gap-2 disabled:opacity-40"
            >
              <Download className="w-4 h-4" /> Export Immutable Run
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mt-6 pt-6 border-t border-white/10">
          <div className="bg-white/5 rounded-xl p-3 border border-white/10">
            <div className="text-xs text-emerald-300 font-medium">Total Checks</div>
            <div className="text-2xl font-bold mt-0.5">{activeRun?.totalChecks ?? 0}</div>
          </div>
          <div className="bg-emerald-500/10 rounded-xl p-3 border border-emerald-500/20">
            <div className="text-xs text-emerald-300 font-medium">Passed</div>
            <div className="text-2xl font-bold text-emerald-400 mt-0.5">{activeRun?.passedChecks ?? 0}</div>
          </div>
          <div className="bg-amber-500/10 rounded-xl p-3 border border-amber-500/20">
            <div className="text-xs text-amber-300 font-medium">Degraded / Blocked</div>
            <div className="text-2xl font-bold text-amber-400 mt-0.5">{activeRun?.degradedChecks ?? 0}</div>
          </div>
          <div className="bg-red-500/10 rounded-xl p-3 border border-red-500/20">
            <div className="text-xs text-red-300 font-medium">Failed</div>
            <div className="text-2xl font-bold text-red-400 mt-0.5">{activeRun?.failedChecks ?? 0}</div>
          </div>
          <div className="bg-white/5 rounded-xl p-3 border border-white/10">
            <div className="text-xs text-slate-300 font-medium">Release Gate</div>
            <div className="text-lg font-bold mt-1">
              {!activeRun
                ? 'Unverified'
                : activeRun.releaseBlocked
                  ? 'BLOCKED'
                  : activeRun.overallStatus.toUpperCase()}
            </div>
          </div>
        </div>
      </div>

      {errorMessage && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 p-4 flex items-start gap-3 text-amber-900 dark:text-amber-200">
          <ShieldAlert className="w-5 h-5 mt-0.5 shrink-0" />
          <div className="text-sm">
            <div className="font-semibold">Live QA Verification Required</div>
            <p className="mt-0.5">{errorMessage}</p>
          </div>
        </div>
      )}

      {suites.length > 0 && (
        <div className="flex flex-wrap gap-2 items-center bg-white dark:bg-slate-900 p-2 rounded-xl shadow-sm border border-slate-200 dark:border-slate-800">
          <button
            onClick={() => setActiveSuiteFilter('all')}
            className={`px-3 py-1.5 rounded-lg text-sm font-medium transition ${
              activeSuiteFilter === 'all'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            All Suites
          </button>
          {suites.map(suite => (
            <button
              key={suite.suiteId}
              onClick={() => setActiveSuiteFilter(suite.suiteId)}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium transition ${
                activeSuiteFilter === suite.suiteId
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {suite.name}
            </button>
          ))}
        </div>
      )}

      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-sm border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center">
          <div className="flex items-center gap-2">
            <Terminal className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
            <h2 className="font-bold text-slate-800 dark:text-slate-100">
              {activeRun ? `Verification Run ${activeRun.id.slice(0, 8)}` : 'Recorded Verification Results'}
            </h2>
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {isLoading ? 'Loading server history...' : `${runs.length} recorded run(s)`}
          </div>
        </div>

        {filteredChecks.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            No server-verified QA check results loaded yet. Enter an Application Instance UUID and click Run All QA Suites with an authenticated tenant session.
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {filteredChecks.map(chk => (
              <div
                key={chk.id || chk.checkCode}
                className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
              >
                <div className="flex items-start gap-3">
                  <div className="mt-1">
                    {chk.status === 'passed' && <CheckCircle2 className="w-5 h-5 text-emerald-500" />}
                    {chk.status === 'failed' && <XCircle className="w-5 h-5 text-red-500" />}
                    {(chk.status === 'degraded' || chk.status === 'externally_blocked') && (
                      <AlertTriangle className="w-5 h-5 text-amber-500" />
                    )}
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-mono font-bold text-slate-400">{chk.checkCode}</span>
                      <span className="px-2 py-0.5 rounded text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                        {chk.suiteId}
                      </span>
                      <span className="px-2 py-0.5 rounded text-xs font-semibold uppercase bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                        {chk.severity}
                      </span>
                      {chk.isReleaseBlocker && (
                        <span className="px-2 py-0.5 rounded text-xs font-bold bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300">
                          RELEASE BLOCKER
                        </span>
                      )}
                    </div>
                    <h3 className="font-semibold text-slate-800 dark:text-slate-100 mt-1">{chk.checkName}</h3>
                    <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">{chk.summary}</p>
                  </div>
                </div>
                <div className="flex items-center gap-3 self-end md:self-center">
                  <span className="text-xs font-mono text-slate-400">{chk.durationMs}ms</span>
                  <button
                    onClick={() => void executeQaSuite([chk.suiteId])}
                    disabled={isExecuting}
                    className="px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-emerald-50 text-slate-700 dark:text-slate-300 rounded-lg border border-slate-200 dark:border-slate-700 transition flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Play className="w-3 h-3" /> Re-run Suite
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
