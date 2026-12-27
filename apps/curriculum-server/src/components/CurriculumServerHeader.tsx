import React from 'react';
import { 
  ArrowRight, 
  Menu,
  LogOut,
  Link2,
  Unlink,
  ShieldCheck
} from 'lucide-react';
import { ServerNavTab } from './CurriculumServerSidebar';
import { PwaSyncIndicator } from '../../../../src/components/PwaSyncIndicator';
import type { PlatformAdminAuthSessionResponse } from '../../../../src/services/unifiedApiClient';
import { CANONICAL_LANDING_URLS } from '../../../../src/services/domainRouter';

interface CurriculumServerHeaderProps {
  activeTab: ServerNavTab;
  tenantCount: number;
  onOpenProvisionModal: () => void;
  onOpenUniversalWizard?: () => void;
  onSwitchToFlowApp: () => void;
  onViewPublicHomepage?: () => void;
  onToggleSidebar?: () => void;
  isSidebarCollapsed?: boolean;
  adminSession?: PlatformAdminAuthSessionResponse | null;
  onLogout?: () => void;
  onLinkGoogle?: () => void;
  onUnlinkGoogle?: () => void;
  isAuthBusy?: boolean;
}

export const CurriculumServerHeader: React.FC<CurriculumServerHeaderProps> = ({
  activeTab,
  onOpenUniversalWizard,
  onSwitchToFlowApp,
  onViewPublicHomepage,
  onToggleSidebar,
  isSidebarCollapsed,
  adminSession,
  onLogout,
  onLinkGoogle,
  onUnlinkGoogle,
  isAuthBusy
}) => {
  const getBreadcrumb = (tab: ServerNavTab): string => {
    switch (tab) {
      case 'platform_overview': return 'Platform Control Plane / Overview & Telemetry';
      case 'universal_onboarding': return 'Onboarding / Universal Customer Request & Provisioning Wizard (Phase 8)';
      case 'tenant_control_center': return 'Instance Registry / Customer School Instances';
      case 'docker_orchestration': return 'Infrastructure / Docker Shards & Cgroup Runtime';
      case 'provision_school': return 'Provisioning Engine / Automated Tenant Bootstrap';
      case 'domain_management': return 'Networking / Domains, DNS & NiRA .sch.ng';
      case 'api_webhooks': return 'Integration / Enterprise REST APIs & Webhook Dispatcher';
      case 'messaging_gateway': return 'Messaging Infrastructure / Central SMS & WhatsApp Gateway (CMAG)';
      case 'pricing_management': return 'Financial / Subscription Plans & Product Offers';
      case 'customer_portal': return 'Support / Customer Self-Service & Billing';
      case 'curriculum_changes_audit': return 'Curriculum Governance / NERDC Gazette Ingestion';
      case 'ai_textbook_governance': return 'Curriculum Governance / AI Textbook Generation Governance & QA';
      case 'school_ownership_registry': return 'Central IAM / Authoritative School Ownership & Authorisation Registry';
      case 'iam_governance': return 'Security & Access / Super Admin IAM Policy';
      case 'export_governance': return 'Disaster Recovery / Encrypted Backups & Restoration';
      case 'version_rollout': return 'Release Engineering / Canary & Blue-Green Deployments';
      case 'pilot_validation': return 'Quality Assurance / Phase 12 Pilot Validation';
      case 'production_hardening': return 'Operations / Phase 14 Production Hardening';
      case 'technical_glossary': return 'Reference / Technical Terms Glossary';
      default: return 'Platform Control Plane';
    }
  };

  const admin = adminSession?.authenticated ? adminSession.administrator : null;
  const primaryRole = admin?.roles?.[0] || 'platform_admin';

  return (
    <header className="h-16 border-b border-slate-800 bg-[#0B0F17] px-6 flex items-center justify-between gap-3 shrink-0 text-slate-300">
      {/* Breadcrumb Trail & Sidebar Toggle */}
      <div className="flex items-center gap-3 min-w-0">
        {onToggleSidebar && (
          <button
            onClick={onToggleSidebar}
            className="p-2 rounded-xl bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 border border-purple-500/40 transition-all flex items-center gap-1.5 text-xs font-bold shrink-0 shadow-sm"
            title={isSidebarCollapsed ? "Expand Sidebar Menu" : "Collapse Sidebar Menu"}
          >
            <Menu className="w-4 h-4" />
            <span className="hidden md:inline">{isSidebarCollapsed ? "Expand Menu" : "Collapse Menu"}</span>
          </button>
        )}
        <span className="text-xs font-mono text-purple-400 font-bold bg-purple-500/10 px-2 py-0.5 rounded border border-purple-500/20 hidden sm:inline shrink-0">
          CONTROL PLANE
        </span>
        <span className="text-xs font-semibold text-slate-400 truncate max-w-md">
          {getBreadcrumb(activeTab)}
        </span>
      </div>

      {/* Global Actions & Authenticated Administrator Session */}
      <div className="flex items-center gap-2.5 shrink-0">
        {onViewPublicHomepage && (
          <button
            type="button"
            data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
            onClick={onViewPublicHomepage}
            className="px-3 py-1.5 rounded-xl bg-purple-950/80 hover:bg-purple-900 border border-purple-700/80 text-purple-300 text-xs font-bold transition-all shadow-sm hidden lg:inline-flex"
            title="View Public Corporate Homepage"
          >
            <span>Corporate Homepage</span>
          </button>
        )}

        {onOpenUniversalWizard && (
          <button
            onClick={onOpenUniversalWizard}
            className="px-3 py-1.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs font-bold hidden xl:flex items-center gap-1.5 transition-all shadow-lg shadow-emerald-950/40"
            title="Launch Universal Customer Onboarding Wizard (Phase 8)"
          >
            <span className="w-2 h-2 rounded-full bg-emerald-300 animate-pulse" />
            <span>Universal Onboarding</span>
          </button>
        )}

        <button
          onClick={onSwitchToFlowApp}
          className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-indigo-300 hidden md:flex items-center gap-1.5 transition-all shadow-sm"
          title="Switch to Curriculum Flow (School Academic ERP)"
        >
          <span>Curriculum Flow</span>
          <ArrowRight className="w-3.5 h-3.5 text-indigo-400" />
        </button>

        <PwaSyncIndicator appType="curriculum_server" />

        {admin && (
          <div className="flex items-center gap-2 pl-2 border-l border-slate-800">
            <div className="hidden sm:flex flex-col items-end leading-tight max-w-[180px]">
              <span className="text-xs font-semibold text-white truncate max-w-full" title={admin.email}>
                {admin.email}
              </span>
              <span className="text-[10px] font-mono text-purple-300 flex items-center gap-1">
                <ShieldCheck className="w-3 h-3 text-purple-400" />
                <span>{primaryRole}</span>
                {admin.googleLinked && <span className="text-emerald-400">· Google SSO</span>}
              </span>
            </div>

            {adminSession?.authMethod === 'google_oidc' && !admin.googleLinked && onLinkGoogle && (
              <button
                type="button"
                disabled={isAuthBusy}
                onClick={onLinkGoogle}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-semibold text-slate-200 flex items-center gap-1 transition-colors cursor-pointer"
                title="Link Google account"
              >
                <Link2 className="w-3.5 h-3.5 text-purple-400" />
                <span className="hidden xl:inline">Link Google</span>
              </button>
            )}

            {adminSession?.authMethod === 'google_oidc' && admin.googleLinked && onUnlinkGoogle && (
              <button
                type="button"
                disabled={isAuthBusy}
                onClick={onUnlinkGoogle}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 border border-slate-700 text-[11px] font-semibold text-slate-300 flex items-center gap-1 transition-colors cursor-pointer"
                title="Unlink Google identity (revokes active Google sessions)"
              >
                <Unlink className="w-3.5 h-3.5 text-amber-400" />
                <span className="hidden xl:inline">Unlink Google</span>
              </button>
            )}

            {onLogout && (
              <button
                type="button"
                disabled={isAuthBusy}
                onClick={onLogout}
                className="px-2.5 py-1.5 rounded-lg bg-rose-950/70 hover:bg-rose-900 border border-rose-800/70 text-rose-200 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
                title="Sign out of Administration Plane"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            )}
          </div>
        )}
      </div>
    </header>
  );
};
