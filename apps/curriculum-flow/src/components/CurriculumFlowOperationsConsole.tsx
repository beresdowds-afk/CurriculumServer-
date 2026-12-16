import React, { useEffect, useState } from 'react';
import {
  ShieldCheck,
  Server,
  LogOut,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Layers,
  Sliders,
  Activity,
  GitBranch,
  ArrowRight,
  School,
  Home
} from 'lucide-react';
import {
  unifiedApiClient,
  type PlatformAdminAuthSessionResponse,
  type CurriculumFlowAdminOverviewResponse,
  type CurriculumFlowProvisioningStatusResponse
} from '../../../../src/services/unifiedApiClient';

export interface CurriculumFlowOperationsConsoleProps {
  session: PlatformAdminAuthSessionResponse;
  onLogout: () => Promise<void> | void;
  onSwitchToServerPlane: () => Promise<void> | void;
  onOpenSchoolWorkspace: () => void;
  onViewPublicHomepage: () => void;
  isAuthBusy?: boolean;
}

export const CurriculumFlowOperationsConsole: React.FC<CurriculumFlowOperationsConsoleProps> = ({
  session,
  onLogout,
  onSwitchToServerPlane,
  onOpenSchoolWorkspace,
  onViewPublicHomepage,
  isAuthBusy
}) => {
  const [overview, setOverview] = useState<CurriculumFlowAdminOverviewResponse | null>(null);
  const [provisioningStatus, setProvisioningStatus] =
    useState<CurriculumFlowProvisioningStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isHandingOff, setIsHandingOff] = useState(false);

  const admin = session.administrator;
  const flowPermissions = admin?.flowPermissions || admin?.permissions || [];
  const canAccessServer = Boolean(admin?.canAccessCurriculumServer ?? admin?.isSuperAdmin);

  const loadLiveStatus = async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, prov] = await Promise.all([
        unifiedApiClient.getCurriculumFlowAdminOverview(),
        unifiedApiClient.getCurriculumFlowProvisioningStatus().catch(() => null)
      ]);
      setOverview(ov);
      setProvisioningStatus(prov);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(
        errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Unable to load Curriculum Flow operational telemetry from unified-backend.'
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadLiveStatus();
  }, [session.sessionId]);

  const handleServerSwitch = async () => {
    setIsHandingOff(true);
    try {
      await onSwitchToServerPlane();
    } finally {
      setIsHandingOff(false);
    }
  };

  const capabilities = [
    {
      title: 'School Instance Provisioning',
      permission: 'flow.provisioning.manage',
      description: 'Orchestrate isolated school deployments, database provisioning workflows, and domain bindings.',
      icon: Layers
    },
    {
      title: 'Tenant Configuration & Routing',
      permission: 'flow.tenants.configure',
      description: 'Manage tenant runtime configuration, instance metadata, and cross-surface integration settings.',
      icon: Sliders
    },
    {
      title: 'Feature Provisioning & Flags',
      permission: 'flow.features.manage',
      description: 'Evaluate and govern module entitlements across authorized Curriculum Flow school instances.',
      icon: GitBranch
    },
    {
      title: 'Operational Monitoring',
      permission: 'flow.monitoring.read',
      description: 'Inspect readiness, database connectivity, and migration integrity across Curriculum Flow.',
      icon: Activity
    }
  ];

  const hasPermission = (perm: string) =>
    Boolean(
      admin?.isSuperAdmin ||
        flowPermissions.includes(perm) ||
        (admin?.permissions || []).includes('platform.control_plane.all') ||
        (admin?.permissions || []).includes('flow.admin.all')
    );

  return (
    <div className="min-h-screen w-full bg-slate-950 text-slate-100 font-sans antialiased flex flex-col">
      {/* Top Bar */}
      <header className="h-16 border-b border-slate-800 bg-slate-900/90 backdrop-blur px-6 flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-emerald-600/20 border border-emerald-500/40 flex items-center justify-center shrink-0">
            <ShieldCheck className="w-5 h-5 text-emerald-400" />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-mono font-bold text-emerald-400 tracking-wide">
              CURRICULUM FLOW · OPERATIONS PLANE
            </div>
            <div className="text-xs text-slate-400 truncate">
              Centrally Authenticated via Curriculum Server IAM
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onViewPublicHomepage}
            className="hidden lg:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 transition-colors cursor-pointer"
          >
            <Home className="w-3.5 h-3.5 text-slate-400" />
            <span>Public Home</span>
          </button>

          <button
            type="button"
            onClick={onOpenSchoolWorkspace}
            className="hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-emerald-300 transition-colors cursor-pointer"
          >
            <School className="w-3.5 h-3.5 text-emerald-400" />
            <span>School Workspace</span>
          </button>

          {canAccessServer && (
            <button
              type="button"
              disabled={isHandingOff || isAuthBusy}
              onClick={handleServerSwitch}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-purple-950/80 hover:bg-purple-900 border border-purple-700/80 text-xs font-bold text-purple-200 transition-colors cursor-pointer disabled:opacity-60"
            >
              <Server className="w-3.5 h-3.5 text-purple-400" />
              <span>{isHandingOff ? 'Handing off...' : 'Curriculum Server'}</span>
              <ArrowRight className="w-3.5 h-3.5 text-purple-400" />
            </button>
          )}

          {admin && (
            <div className="hidden sm:flex flex-col items-end leading-tight pl-2 border-l border-slate-800 max-w-[200px]">
              <span className="text-xs font-semibold text-white truncate max-w-full" title={admin.email}>
                {admin.email}
              </span>
              <span className="text-[10px] font-mono text-emerald-300">
                {admin.roles[0] || 'flow_operator'} · Google SSO
              </span>
            </div>
          )}

          <button
            type="button"
            disabled={isAuthBusy}
            onClick={onLogout}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-950/70 hover:bg-rose-900 border border-rose-800/70 text-rose-200 text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
            title="Sign out across both Curriculum Flow and Curriculum Server"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Sign Out All</span>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-6 py-8 space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-white tracking-tight">
              Curriculum Flow Provisioning &amp; Operational Governance
            </h1>
            <p className="text-sm text-slate-400 mt-1">
              Active surface session bound to Central IAM. Logout or revocation immediately terminates access across all administrative surfaces.
            </p>
          </div>

          <button
            type="button"
            onClick={loadLiveStatus}
            disabled={loading}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-slate-200 transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-emerald-400 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh Live Status</span>
          </button>
        </div>

        {error && (
          <div className="p-4 rounded-xl bg-rose-950/50 border border-rose-700/60 flex items-start gap-3 text-xs text-rose-200">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {/* Session & Authority Summary */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-2">
            <div className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
              Verified Identity
            </div>
            <div className="text-sm font-bold text-white truncate">{admin?.email}</div>
            <div className="text-xs text-emerald-400 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>Central IAM · Roles: {(admin?.roles || []).join(', ')}</span>
            </div>
          </div>

          <div className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-2">
            <div className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
              Authorized Surfaces
            </div>
            <div className="text-sm font-bold text-white">
              {(session.authorizedSurfaces || ['curriculum_flow'])
                .map(s => (s === 'curriculum_flow' ? 'Curriculum Flow' : 'Curriculum Server'))
                .join(' · ')}
            </div>
            <div className="text-xs text-slate-400">
              Session Group: <span className="font-mono text-slate-300">{session.centralSessionGroupId?.slice(0, 12) || 'active'}</span>
            </div>
          </div>

          <div className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-2">
            <div className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
              Backend &amp; Provisioning Readiness
            </div>
            <div className="text-sm font-bold text-white">
              {loading
                ? 'Checking unified-backend...'
                : overview?.provisioningReady
                  ? 'Provisioning Ready'
                  : 'Database Pending / Restricted'}
            </div>
            <div className="text-xs text-slate-400">
              Migrations:{' '}
              <span className="font-mono text-slate-200">
                {provisioningStatus?.migrationIntegrity?.verified
                  ? 'Verified'
                  : overview?.migrationIntegrity?.verified
                    ? 'Verified'
                    : 'Not connected in local mode'}
              </span>
            </div>
          </div>
        </div>

        {/* Independent Surface Permission Matrix */}
        <div className="space-y-3">
          <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300">
            Curriculum Flow Authorized Operational Capabilities
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {capabilities.map(cap => {
              const Icon = cap.icon;
              const granted = hasPermission(cap.permission);
              return (
                <div
                  key={cap.permission}
                  className={`p-5 rounded-2xl border transition-colors ${
                    granted
                      ? 'bg-slate-900 border-emerald-800/60'
                      : 'bg-slate-900/50 border-slate-800/80 opacity-70'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div
                        className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                          granted ? 'bg-emerald-950 text-emerald-400 border border-emerald-700/60' : 'bg-slate-800 text-slate-500'
                        }`}
                      >
                        <Icon className="w-4 h-4" />
                      </div>
                      <div>
                        <div className="text-sm font-bold text-white">{cap.title}</div>
                        <div className="text-[11px] font-mono text-slate-400">{cap.permission}</div>
                      </div>
                    </div>
                    <span
                      className={`text-[11px] font-bold px-2.5 py-0.5 rounded-md ${
                        granted
                          ? 'bg-emerald-950/90 text-emerald-300 border border-emerald-700/60'
                          : 'bg-slate-800 text-slate-400 border border-slate-700'
                      }`}
                    >
                      {granted ? 'Granted' : 'Not Assigned'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-3 leading-relaxed">{cap.description}</p>
                </div>
              );
            })}
          </div>
        </div>
      </main>
    </div>
  );
};
