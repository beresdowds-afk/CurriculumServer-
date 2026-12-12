import React from 'react';
import { Server, GraduationCap, MapPin, Mail, Phone, Pencil } from 'lucide-react';
import { CANONICAL_LANDING_URLS } from '../services/domainRouter';
import type { LandingFooterAppKey, FooterEditableFields } from '../types/homepageEngine';

export interface LandingFooterProps {
  variant: LandingFooterAppKey;
  footer: FooterEditableFields;
  onEditFooter?: () => void;
  canEditFooter?: boolean;
  // Optional navigation callbacks for Curriculum Server variant
  onExploreFlow?: () => void;
  onOpenControlPlaneLogin?: () => void;
  onOpenCustomerPortalLogin?: () => void;
  onNavigateToControlPlaneTab?: (tab: string) => void;
  // Optional navigation callbacks for Curriculum Flow variant
  onSwitchToServer?: () => void;
  onOpenUniversalOnboarding?: () => void;
  onOpenWorkspaceTab?: (tab: string) => void;
}

export const LandingFooter: React.FC<LandingFooterProps> = ({
  variant,
  footer,
  onEditFooter,
  canEditFooter = false,
  onExploreFlow,
  onOpenControlPlaneLogin,
  onOpenCustomerPortalLogin,
  onNavigateToControlPlaneTab,
  onSwitchToServer,
  onOpenUniversalOnboarding,
  onOpenWorkspaceTab
}) => {
  const isServer = variant === 'curriculum_server';

  const scrollToAnchor = (e: React.MouseEvent<HTMLAnchorElement>, sectionId: string) => {
    const el = typeof document !== 'undefined' ? document.getElementById(sectionId) : null;
    if (el) {
      e.preventDefault();
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (typeof window !== 'undefined') {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${sectionId}`);
      }
    }
  };

  return (
    <footer className="bg-[#05070B] border-t border-slate-800/80 py-12 text-slate-400 text-xs">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-8">
        <div className="lg:col-span-2 space-y-4">
          <button
            type="button"
            onClick={() => typeof window !== 'undefined' && window.scrollTo({ top: 0, behavior: 'smooth' })}
            className="flex items-center gap-2 text-white font-bold text-sm hover:opacity-90 transition-opacity cursor-pointer"
          >
            {isServer ? (
              <Server className="w-4 h-4 text-purple-400" />
            ) : (
              <GraduationCap className="w-4 h-4 text-emerald-400" />
            )}
            <span>{isServer ? 'CURRICULUM SERVER' : 'CURRICULUM FLOW'}</span>
          </button>
          <p className="leading-relaxed max-w-md text-slate-400">
            {isServer
              ? 'Authoritative multi-architecture educational SaaS platform providing sovereign instance provisioning, PostgreSQL relational storage, and NERDC curriculum management.'
              : 'Institutional academic operations, curriculum governance, biometric attendance, continuous assessments, and bursary accounting.'}
          </p>

          <div className="space-y-2 pt-1 text-slate-300">
            <div className="flex items-start gap-2">
              <MapPin className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${isServer ? 'text-purple-400' : 'text-emerald-400'}`} />
              <span>{footer.institutionalAddress}</span>
            </div>
            <div className="flex items-center gap-2">
              <Mail className={`w-3.5 h-3.5 shrink-0 ${isServer ? 'text-purple-400' : 'text-emerald-400'}`} />
              <a href={`mailto:${footer.email}`} className="hover:text-white transition-colors">
                {footer.email}
              </a>
            </div>
            <div className="flex items-center gap-2">
              <Phone className={`w-3.5 h-3.5 shrink-0 ${isServer ? 'text-purple-400' : 'text-emerald-400'}`} />
              <a href={`tel:${footer.phoneNumber.replace(/\s+/g, '')}`} className="hover:text-white transition-colors">
                {footer.phoneNumber}
              </a>
            </div>
          </div>
        </div>

        {isServer ? (
          <>
            <div>
              <h4 className="text-white font-bold text-xs uppercase tracking-wider mb-3">Applications</h4>
              <ul className="space-y-2">
                <li>
                  {onExploreFlow ? (
                    <button
                      type="button"
                      onClick={onExploreFlow}
                      data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                      title={`Open Curriculum Flow (${CANONICAL_LANDING_URLS.FLOW})`}
                      className="hover:text-white transition-colors cursor-pointer"
                    >
                      Curriculum Flow ERP
                    </button>
                  ) : (
                    <a
                      href={CANONICAL_LANDING_URLS.FLOW}
                      data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                      className="hover:text-white transition-colors"
                    >
                      Curriculum Flow ERP
                    </a>
                  )}
                </li>
                <li>
                  {onNavigateToControlPlaneTab ? (
                    <button type="button" onClick={() => onNavigateToControlPlaneTab('application_registry')} className="hover:text-white transition-colors cursor-pointer">
                      Research &amp; Policy Analytics
                    </button>
                  ) : (
                    <a href="#ecosystem" onClick={(e) => scrollToAnchor(e, 'ecosystem')} className="hover:text-white transition-colors">
                      Research &amp; Policy Analytics
                    </a>
                  )}
                </li>
                <li>
                  {onNavigateToControlPlaneTab ? (
                    <button type="button" onClick={() => onNavigateToControlPlaneTab('application_registry')} className="hover:text-white transition-colors cursor-pointer">
                      CBT Sovereign Engine
                    </button>
                  ) : (
                    <a href="#ecosystem" onClick={(e) => scrollToAnchor(e, 'ecosystem')} className="hover:text-white transition-colors">
                      CBT Sovereign Engine
                    </a>
                  )}
                </li>
                <li>
                  {onNavigateToControlPlaneTab ? (
                    <button type="button" onClick={() => onNavigateToControlPlaneTab('curriculum_changes_audit')} className="hover:text-white transition-colors cursor-pointer">
                      NERDC Annual Worker
                    </button>
                  ) : (
                    <a href="#overview" onClick={(e) => scrollToAnchor(e, 'overview')} className="hover:text-white transition-colors">
                      NERDC Annual Worker
                    </a>
                  )}
                </li>
              </ul>
            </div>

            <div>
              <h4 className="text-white font-bold text-xs uppercase tracking-wider mb-3">Architecture &amp; Security</h4>
              <ul className="space-y-2">
                <li>
                  <a href="#iiape" onClick={(e) => scrollToAnchor(e, 'iiape')} className="hover:text-white transition-colors">
                    IIAPE Engine
                  </a>
                </li>
                <li>
                  <a href="#overview" onClick={(e) => scrollToAnchor(e, 'overview')} className="hover:text-white transition-colors">
                    PostgreSQL 16 LTS
                  </a>
                </li>
                <li>
                  <a href="#architecture" onClick={(e) => scrollToAnchor(e, 'architecture')} className="hover:text-white transition-colors">
                    Customer Storage Choice
                  </a>
                </li>
                <li>
                  <a href="#architecture" onClick={(e) => scrollToAnchor(e, 'architecture')} className="hover:text-white transition-colors">
                    SHA-256 Tamper Ledger
                  </a>
                </li>
              </ul>
            </div>

            <div>
              <h4 className="text-white font-bold text-xs uppercase tracking-wider mb-3">Governance</h4>
              <ul className="space-y-2">
                <li>
                  {onOpenControlPlaneLogin ? (
                    <button type="button" onClick={onOpenControlPlaneLogin} className="hover:text-white transition-colors cursor-pointer">
                      Platform Admin Access
                    </button>
                  ) : (
                    <a href="#overview" onClick={(e) => scrollToAnchor(e, 'overview')} className="hover:text-white transition-colors">
                      Platform Admin Access
                    </a>
                  )}
                </li>
                <li>
                  {onOpenCustomerPortalLogin ? (
                    <button type="button" onClick={onOpenCustomerPortalLogin} className="hover:text-white transition-colors cursor-pointer">
                      Customer Self-Service
                    </button>
                  ) : onOpenControlPlaneLogin ? (
                    <button type="button" onClick={onOpenControlPlaneLogin} className="hover:text-white transition-colors cursor-pointer">
                      Customer Self-Service
                    </button>
                  ) : (
                    <a href="#pricing" onClick={(e) => scrollToAnchor(e, 'pricing')} className="hover:text-white transition-colors">
                      Customer Self-Service
                    </a>
                  )}
                </li>
                <li>
                  <a href="#architecture" onClick={(e) => scrollToAnchor(e, 'architecture')} className="hover:text-white transition-colors">
                    Statutory NERDC Alignment
                  </a>
                </li>
                <li>
                  <a href="#faq" onClick={(e) => scrollToAnchor(e, 'faq')} className="hover:text-white transition-colors">
                    NDPR / FERPA Compliance
                  </a>
                </li>
              </ul>
            </div>
          </>
        ) : (
          <>
            <div>
              <h4 className="text-white font-bold text-xs uppercase tracking-wider mb-3">Academic Modules</h4>
              <ul className="space-y-2">
                <li>
                  {onOpenWorkspaceTab ? (
                    <button type="button" onClick={() => onOpenWorkspaceTab('curriculum_explorer')} className="hover:text-emerald-300 transition-colors cursor-pointer">
                      NERDC 2026 Curriculum
                    </button>
                  ) : (
                    <a href="#about" onClick={(e) => scrollToAnchor(e, 'about')} className="hover:text-emerald-300 transition-colors">
                      NERDC 2026 Curriculum
                    </a>
                  )}
                </li>
                <li>
                  {onOpenWorkspaceTab ? (
                    <button type="button" onClick={() => onOpenWorkspaceTab('lesson_approval_chain')} className="hover:text-emerald-300 transition-colors cursor-pointer">
                      Lesson Approval Chain
                    </button>
                  ) : (
                    <a href="#teaching" onClick={(e) => scrollToAnchor(e, 'teaching')} className="hover:text-emerald-300 transition-colors">
                      Lesson Approval Chain
                    </a>
                  )}
                </li>
                <li>
                  {onOpenWorkspaceTab ? (
                    <button type="button" onClick={() => onOpenWorkspaceTab('secure_examination')} className="hover:text-emerald-300 transition-colors cursor-pointer">
                      Lockdown CBT Kiosks
                    </button>
                  ) : (
                    <a href="#teaching" onClick={(e) => scrollToAnchor(e, 'teaching')} className="hover:text-emerald-300 transition-colors">
                      Lockdown CBT Kiosks
                    </a>
                  )}
                </li>
                <li>
                  {onOpenWorkspaceTab ? (
                    <button type="button" onClick={() => onOpenWorkspaceTab('remedial_hub')} className="hover:text-emerald-300 transition-colors cursor-pointer">
                      Adaptive Remedials
                    </button>
                  ) : (
                    <a href="#academics" onClick={(e) => scrollToAnchor(e, 'academics')} className="hover:text-emerald-300 transition-colors">
                      Adaptive Remedials
                    </a>
                  )}
                </li>
              </ul>
            </div>

            <div>
              <h4 className="text-white font-bold text-xs uppercase tracking-wider mb-3">Administrative Tools</h4>
              <ul className="space-y-2">
                <li>
                  {onOpenWorkspaceTab ? (
                    <button type="button" onClick={() => onOpenWorkspaceTab('biometric_attendance')} className="hover:text-emerald-300 transition-colors cursor-pointer">
                      Biometric RFID Attendance
                    </button>
                  ) : (
                    <a href="#finance" onClick={(e) => scrollToAnchor(e, 'finance')} className="hover:text-emerald-300 transition-colors">
                      Biometric RFID Attendance
                    </a>
                  )}
                </li>
                <li>
                  {onOpenWorkspaceTab ? (
                    <button type="button" onClick={() => onOpenWorkspaceTab('account_management')} className="hover:text-emerald-300 transition-colors cursor-pointer">
                      Paystack/OPay Bursary
                    </button>
                  ) : (
                    <a href="#finance" onClick={(e) => scrollToAnchor(e, 'finance')} className="hover:text-emerald-300 transition-colors">
                      Paystack/OPay Bursary
                    </a>
                  )}
                </li>
                <li>
                  {onOpenWorkspaceTab ? (
                    <button type="button" onClick={() => onOpenWorkspaceTab('parent_dashboard')} className="hover:text-emerald-300 transition-colors cursor-pointer">
                      Parent Portal Sync
                    </button>
                  ) : (
                    <a href="#security" onClick={(e) => scrollToAnchor(e, 'security')} className="hover:text-emerald-300 transition-colors">
                      Parent Portal Sync
                    </a>
                  )}
                </li>
                <li>
                  {onOpenWorkspaceTab ? (
                    <button type="button" onClick={() => onOpenWorkspaceTab('messaging_gateway')} className="hover:text-emerald-300 transition-colors cursor-pointer">
                      SMS/WhatsApp Broadcast
                    </button>
                  ) : (
                    <a href="#finance" onClick={(e) => scrollToAnchor(e, 'finance')} className="hover:text-emerald-300 transition-colors">
                      SMS/WhatsApp Broadcast
                    </a>
                  )}
                </li>
              </ul>
            </div>

            <div>
              <h4 className="text-white font-bold text-xs uppercase tracking-wider mb-3">Curriculum Platform</h4>
              <ul className="space-y-2">
                <li>
                  {onSwitchToServer ? (
                    <button
                      type="button"
                      onClick={onSwitchToServer}
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      title={`Return to Curriculum Server (${CANONICAL_LANDING_URLS.SERVER})`}
                      className="hover:text-white transition-colors cursor-pointer"
                    >
                      Curriculum Server SaaS
                    </button>
                  ) : (
                    <a
                      href={CANONICAL_LANDING_URLS.SERVER}
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      className="hover:text-white transition-colors"
                    >
                      Curriculum Server SaaS
                    </a>
                  )}
                </li>
                <li>
                  {onOpenUniversalOnboarding ? (
                    <button type="button" onClick={onOpenUniversalOnboarding} className="hover:text-white transition-colors cursor-pointer">
                      Sovereign Instance Deployment
                    </button>
                  ) : onSwitchToServer ? (
                    <button
                      type="button"
                      onClick={onSwitchToServer}
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      title={`Return to Curriculum Server (${CANONICAL_LANDING_URLS.SERVER})`}
                      className="hover:text-white transition-colors cursor-pointer"
                    >
                      Sovereign Instance Deployment
                    </button>
                  ) : (
                    <a
                      href={CANONICAL_LANDING_URLS.SERVER}
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      className="hover:text-white transition-colors"
                    >
                      Sovereign Instance Deployment
                    </a>
                  )}
                </li>
                <li>
                  {onSwitchToServer ? (
                    <button
                      type="button"
                      onClick={onSwitchToServer}
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      title={`Return to Curriculum Server (${CANONICAL_LANDING_URLS.SERVER})`}
                      className="hover:text-white transition-colors cursor-pointer"
                    >
                      Customer-Selectable Cloud
                    </button>
                  ) : (
                    <a
                      href={CANONICAL_LANDING_URLS.SERVER}
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      className="hover:text-white transition-colors"
                    >
                      Customer-Selectable Cloud
                    </a>
                  )}
                </li>
                <li>
                  <a href="#security" onClick={(e) => scrollToAnchor(e, 'security')} className="hover:text-white transition-colors">
                    Privacy &amp; NDPR Compliance
                  </a>
                </li>
              </ul>
            </div>
          </>
        )}
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mt-10 pt-6 border-t border-slate-800/80 flex flex-col sm:flex-row items-center justify-between gap-4">
        <p className="text-slate-300">{footer.copyrightText}</p>
        <div className="flex flex-wrap items-center gap-4">
          {canEditFooter && onEditFooter && (
            <button
              type="button"
              onClick={onEditFooter}
              className={`px-3 py-1.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isServer
                  ? 'bg-purple-950/60 hover:bg-purple-900/70 text-purple-200 border-purple-700/60'
                  : 'bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-200 border-emerald-700/60'
              }`}
            >
              <Pencil className="w-3 h-3" />
              <span>Edit Footer</span>
            </button>
          )}
          {isServer ? (
            <span className="text-slate-500">Unified Architecture v1.4.0</span>
          ) : onSwitchToServer ? (
            <button
              type="button"
              onClick={onSwitchToServer}
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              title={`Return to Curriculum Server (${CANONICAL_LANDING_URLS.SERVER})`}
              className="text-slate-400 hover:text-white transition-colors cursor-pointer"
            >
              Powered by Curriculum Server
            </button>
          ) : (
            <a
              href={CANONICAL_LANDING_URLS.SERVER}
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              className="text-slate-400 hover:text-white transition-colors"
            >
              Powered by Curriculum Server
            </a>
          )}
        </div>
      </div>
    </footer>
  );
};
