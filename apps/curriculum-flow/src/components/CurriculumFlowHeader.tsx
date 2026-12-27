import React from 'react';
import {
  ShieldCheck,
  Server,
  Menu,
  ExternalLink,
  LogOut
} from 'lucide-react';
import { UserProfile } from '@/src/types';
import { CANONICAL_LANDING_URLS } from '../../../../src/services/domainRouter';

interface CurriculumFlowHeaderProps {
  currentUser: UserProfile;
  onChangeUserRole?: (user: UserProfile) => void;
  onSignOut?: () => void;
  onSwitchToServerApp: () => void;
  onOpenFlowAdminConsole?: () => void;
  onViewPublicHomepage?: () => void;
  onPreviewSchoolInstance?: () => void;
  schoolName: string;
  onToggleSidebar?: () => void;
  isSidebarCollapsed?: boolean;
}

export const CurriculumFlowHeader: React.FC<CurriculumFlowHeaderProps> = ({
  currentUser,
  onSignOut,
  onSwitchToServerApp,
  onOpenFlowAdminConsole,
  onViewPublicHomepage,
  onPreviewSchoolInstance,
  schoolName,
  onToggleSidebar,
  isSidebarCollapsed
}) => {
  return (
    <header className="h-16 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 flex items-center justify-between shrink-0 text-slate-800 dark:text-slate-200">
      {/* School Breadcrumb & Sidebar Toggle */}
      <div className="flex items-center gap-3">
        {onToggleSidebar && (
          <button
            onClick={onToggleSidebar}
            className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 dark:hover:bg-indigo-900 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/80 transition-all flex items-center gap-1.5 text-xs font-bold shrink-0 shadow-sm"
            title={isSidebarCollapsed ? "Expand Sidebar Menu" : "Collapse Sidebar Menu"}
          >
            <Menu className="w-4 h-4" />
            <span className="hidden md:inline">{isSidebarCollapsed ? "Expand Menu" : "Collapse Menu"}</span>
          </button>
        )}
        <span className="text-xs font-mono text-indigo-600 dark:text-indigo-400 font-bold bg-indigo-50 dark:bg-indigo-950/60 px-2.5 py-0.5 rounded-lg border border-indigo-200 dark:border-indigo-800/60 hidden sm:inline">
          CURRICULUM FLOW
        </span>
        <span className="text-xs font-bold text-slate-800 dark:text-white truncate max-w-xs sm:max-w-md">
          {schoolName}
        </span>
      </div>

      {/* Right Controls: Navigation, Verified Role, Sign Out */}
      <div className="flex items-center gap-3">
        {onPreviewSchoolInstance && (
          <button
            type="button"
            onClick={onPreviewSchoolInstance}
            className="px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 border border-indigo-200 dark:border-indigo-800/70 text-xs font-bold text-indigo-700 dark:text-indigo-300 hidden md:inline-flex items-center gap-1.5 transition-all shadow-sm cursor-pointer"
            title="View School-Instance Branded Homepage"
          >
            <ExternalLink className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
            <span>School Homepage</span>
          </button>
        )}

        {onViewPublicHomepage && (
          <button
            type="button"
            data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
            onClick={onViewPublicHomepage}
            className="px-3 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 border border-emerald-200 dark:border-emerald-800/60 text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5 transition-all shadow-sm hidden sm:inline-flex"
            title="View Public Education Homepage"
          >
            <span>Public Education Home</span>
          </button>
        )}

        {onOpenFlowAdminConsole && (
          <button
            type="button"
            onClick={onOpenFlowAdminConsole}
            className="px-3 py-1.5 rounded-xl bg-teal-50 dark:bg-teal-950/50 hover:bg-teal-100 dark:hover:bg-teal-900/60 border border-teal-200 dark:border-teal-800/70 text-xs font-bold text-teal-700 dark:text-teal-300 flex items-center gap-1.5 transition-all shadow-sm cursor-pointer"
            title="Sign in to Curriculum Flow Operations Plane via Google SSO"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
            <span className="hidden md:inline">Flow Admin SSO</span>
          </button>
        )}

        {/* Switch to Curriculum Server (Control Plane) */}
        <button
          type="button"
          data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
          onClick={onSwitchToServerApp}
          className="px-3 py-1.5 rounded-xl bg-purple-50 dark:bg-purple-950/40 hover:bg-purple-100 dark:hover:bg-purple-900/50 border border-purple-200 dark:border-purple-800/60 text-xs font-bold text-purple-700 dark:text-purple-300 flex items-center gap-1.5 transition-all shadow-sm"
          title="Switch to Curriculum Server SaaS Control Plane"
        >
          <Server className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
          <span>Control Plane</span>
        </button>

        {/* Server-Verified Institutional Identity */}
        <div className="flex items-center gap-2 pl-2 border-l border-slate-200 dark:border-slate-800">
          <div className="w-8 h-8 rounded-full bg-indigo-600 text-white text-xs font-bold flex items-center justify-center border border-indigo-500/40 uppercase">
            {(currentUser.name || currentUser.email || 'U').slice(0, 2)}
          </div>
          <div className="hidden lg:block text-left text-xs">
            <div className="font-bold text-slate-900 dark:text-white leading-tight">{currentUser.name}</div>
            <div className="text-[10px] text-indigo-600 dark:text-indigo-400 font-semibold">
              {currentUser.title} · {currentUser.role.replace(/_/g, ' ')}
            </div>
          </div>
          {onSignOut && (
            <button
              type="button"
              onClick={onSignOut}
              className="ml-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-600 dark:text-slate-300 flex items-center gap-1 cursor-pointer"
              title="Sign out of school session"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">Sign Out</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
};

