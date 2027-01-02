import React, { useEffect, useState } from 'react';
import { Check, Edit3, Save, X } from 'lucide-react';
import {
  FooterEditableFields,
  LandingFooterAppKey,
  LandingFooterConfig
} from '../types/homepageEngine';
import { createDefaultLandingFooter } from '../data/homepageTemplatesData';
import { homepageClient } from '../services/homepageClient';
import { CANONICAL_LANDING_URLS } from '../services/domainRouter';
import type { LegalDocumentRecord } from '../../packages/shared-types/src/legalPrivacyConsent';
import { legalPrivacyClient } from '../services/legalPrivacyClient';
import { AuthPageLegalLinksBar } from './LegalDocumentViewerModal';

export interface LandingFooterProps {
  variant: LandingFooterAppKey;
  footer?: FooterEditableFields;
  canEditFooter?: boolean;
  onEditFooter?: () => void;
  onFooterUpdated?: (footer: LandingFooterConfig) => void;
  onExploreFlow?: () => void;
  onSwitchToServer?: () => void;
  onOpenUniversalOnboarding?: () => void;
  onOpenSchoolSignIn?: () => void;
  onOpenControlPlaneLogin?: () => void;
  onAction?: (actionId: string) => void;
}

export const LandingFooter: React.FC<LandingFooterProps> = ({
  variant,
  footer: externalFooter,
  canEditFooter = false,
  onEditFooter,
  onFooterUpdated,
  onExploreFlow,
  onSwitchToServer,
  onOpenUniversalOnboarding,
  onOpenSchoolSignIn,
  onOpenControlPlaneLogin,
  onAction
}) => {
  const isServer = variant === 'curriculum_server';
  const defaultFooter = createDefaultLandingFooter(variant);
  const [footer, setFooter] = useState<FooterEditableFields>(externalFooter || defaultFooter);
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState<FooterEditableFields>(externalFooter || defaultFooter);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [platformLegalDocs, setPlatformLegalDocs] = useState<LegalDocumentRecord[]>([]);

  useEffect(() => {
    if (externalFooter) {
      setFooter(externalFooter);
      setDraft(externalFooter);
    }
  }, [externalFooter]);

  useEffect(() => {
    let active = true;
    void legalPrivacyClient
      .listPlatformDocuments({ authPageOnly: true })
      .then(docs => {
        if (active) setPlatformLegalDocs(docs);
      })
      .catch(() => {
        // Non-blocking fallback
      });
    return () => {
      active = false;
    };
  }, []);

  const handleOpenEdit = () => {
    if (onEditFooter) {
      onEditFooter();
      return;
    }
    setDraft(footer);
    setSaveError(null);
    setSaveMessage(null);
    setIsEditing(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);
    try {
      const result = await homepageClient.updatePlatformFooter(variant, {
        copyrightText: draft.copyrightText,
        institutionalAddress: draft.institutionalAddress,
        email: draft.email,
        phoneNumber: draft.phoneNumber
      });
      setFooter(result.config);
      setDraft(result.config);
      setIsEditing(false);
      setSaveMessage('Footer contact details saved.');
      onFooterUpdated?.(result.config);
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : 'Unable to save footer updates. Super Admin permissions required.';
      setSaveError(message);
    } finally {
      setSaving(false);
    }
  };

  const hasFlowCallback = Boolean(onExploreFlow || onAction);
  const hasServerCallback = Boolean(onSwitchToServer || onAction);

  const handleFlowClick = () => {
    if (onExploreFlow) {
      onExploreFlow();
      return;
    }
    if (onAction) {
      onAction('open_flow');
    }
  };

  const handleServerClick = () => {
    if (onSwitchToServer) {
      onSwitchToServer();
      return;
    }
    if (onAction) {
      onAction('open_server');
    }
  };

  const handleSchoolPortalClick = () => {
    if (onOpenSchoolSignIn) {
      onOpenSchoolSignIn();
      return;
    }
    if (onAction) {
      onAction('open_school_portal');
    }
  };

  const handleOnboardingClick = () => {
    if (!isServer) {
      if (onSwitchToServer) {
        onSwitchToServer();
        return;
      }
      if (onOpenUniversalOnboarding) {
        onOpenUniversalOnboarding();
        return;
      }
      if (onAction) {
        onAction('open_server');
      }
      return;
    }
    if (onOpenUniversalOnboarding) {
      onOpenUniversalOnboarding();
      return;
    }
    if (onAction) {
      onAction('open_onboarding');
    }
  };

  const handleAdminLoginClick = () => {
    if (onOpenControlPlaneLogin) {
      onOpenControlPlaneLogin();
      return;
    }
    if (onAction) {
      onAction('open_admin_login');
    }
  };

  return (
    <footer
      id="contact"
      data-footer-variant={variant}
      className={
        isServer
          ? 'border-t border-white/10 bg-[#07070c] py-14 text-sm text-slate-400'
          : 'border-t border-white/10 bg-[#020617] py-12 text-xs text-slate-400'
      }
    >
      {isServer ? (
        <>
          <div className="mx-auto grid max-w-6xl gap-10 px-5 md:grid-cols-4">
            {/* Brand & Contact */}
            <div className="md:col-span-1">
              <div className="text-base font-bold text-white">Curriculum Server</div>
              <p className="mt-3 text-xs leading-relaxed">{footer.institutionalAddress}</p>
              <p className="mt-2 text-xs">
                <a href={`mailto:${footer.email}`} className="hover:text-white">
                  {footer.email}
                </a>
              </p>
              <p className="mt-1 text-xs">{footer.phoneNumber}</p>

              {canEditFooter && !isEditing && (
                <button
                  type="button"
                  onClick={handleOpenEdit}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-[#9333ea]/40 bg-[#9333ea]/15 px-3 py-1.5 text-xs font-semibold text-purple-200 transition hover:bg-[#9333ea]/25"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  <span>Edit Footer</span>
                </button>
              )}
              {saveMessage && (
                <p className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-400">
                  <Check className="h-3.5 w-3.5" /> {saveMessage}
                </p>
              )}
            </div>

            {/* Column 1 */}
            <div>
              <div className="font-semibold text-white">Products</div>
              <ul className="mt-3 space-y-2 text-xs">
                <li>
                  {hasFlowCallback ? (
                    <button
                      type="button"
                      data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                      onClick={handleFlowClick}
                      className="text-left hover:text-white"
                    >
                      Curriculum Flow ERP
                    </button>
                  ) : (
                    <a
                      href={CANONICAL_LANDING_URLS.FLOW}
                      data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                      className="hover:text-white"
                    >
                      Curriculum Flow ERP
                    </a>
                  )}
                </li>
                <li>
                  <a href="#teachers-suite" className="hover:text-white">
                    Teachers Suite
                  </a>
                </li>
                <li>
                  <a href="#products" className="hover:text-white">
                    CBT Exam Engine
                  </a>
                </li>
                <li>
                  <a href="#products" className="hover:text-white">
                    Policy &amp; Analytics
                  </a>
                </li>
              </ul>
            </div>

            {/* Column 2 */}
            <div>
              <div className="font-semibold text-white">Resources</div>
              <ul className="mt-3 space-y-2 text-xs">
                <li>
                  <a href="#security" className="hover:text-white">
                    Technical Architecture
                  </a>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={handleAdminLoginClick}
                    className="text-left hover:text-white"
                  >
                    Admin Login
                  </button>
                </li>
                <li>
                  <a href="#faq" className="hover:text-white">
                    Help &amp; FAQ
                  </a>
                </li>
              </ul>
            </div>

            {/* Column 3 */}
            <div>
              <div className="font-semibold text-white">Compliance</div>
              <ul className="mt-3 space-y-2 text-xs">
                <li>
                  <a href="#security" className="hover:text-white">
                    NERDC 2026 Aligned
                  </a>
                </li>
                <li>
                  <a href="#security" className="hover:text-white">
                    NDPR Privacy
                  </a>
                </li>
                <li>
                  <a href="#security" className="hover:text-white">
                    FERPA Ready
                  </a>
                </li>
              </ul>
            </div>
          </div>

          {canEditFooter && isEditing && (
            <div className="mx-auto mt-8 max-w-6xl px-5">
              <form
                onSubmit={handleSave}
                className="rounded-2xl border border-white/15 bg-slate-900/95 p-5 shadow-xl"
              >
                <div className="mb-4 flex items-center justify-between">
                  <div>
                    <h4 className="text-sm font-bold text-white">
                      Edit Curriculum Server Public Footer
                    </h4>
                    <p className="text-xs text-slate-400">
                      Changes publish immediately for this platform footer.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsEditing(false)}
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-white"
                    aria-label="Close footer editor"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Copyright Text
                    </label>
                    <input
                      type="text"
                      required
                      value={draft.copyrightText}
                      onChange={e => setDraft(prev => ({ ...prev, copyrightText: e.target.value }))}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-purple-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Institutional Address
                    </label>
                    <input
                      type="text"
                      required
                      value={draft.institutionalAddress}
                      onChange={e =>
                        setDraft(prev => ({ ...prev, institutionalAddress: e.target.value }))
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-purple-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Official Contact Email
                    </label>
                    <input
                      type="email"
                      required
                      value={draft.email}
                      onChange={e => setDraft(prev => ({ ...prev, email: e.target.value }))}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-purple-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Support Phone Number
                    </label>
                    <input
                      type="text"
                      required
                      value={draft.phoneNumber}
                      onChange={e => setDraft(prev => ({ ...prev, phoneNumber: e.target.value }))}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-purple-500 focus:outline-none"
                    />
                  </div>
                </div>

                {saveError && (
                  <p className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {saveError}
                  </p>
                )}

                <div className="mt-4 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setIsEditing(false)}
                    className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-semibold text-slate-300 transition hover:bg-slate-800"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#9333ea] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#a855f7] disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {saving ? 'Saving...' : 'Save Footer'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {platformLegalDocs.length > 0 && (
            <div className="mx-auto mt-8 max-w-6xl px-5">
              <AuthPageLegalLinksBar
                domain="platform"
                documents={platformLegalDocs}
                contextLabel="Curriculum Server Platform Legal & Data Protection Documentation"
                tone="dark"
              />
            </div>
          )}

          <div className="mx-auto mt-6 flex max-w-6xl flex-col justify-between gap-2 border-t border-white/10 px-5 pt-6 text-xs text-slate-500 sm:flex-row">
            <span>{footer.copyrightText}</span>
            <span>Unified Platform v1.4.0</span>
          </div>
        </>
      ) : (
        <>
          <div className="mx-auto grid max-w-6xl gap-8 px-5 sm:grid-cols-3">
            <div>
              <div className="text-sm font-bold text-white">Curriculum Flow</div>
              <p className="mt-2 leading-relaxed">
                One simple workspace for modern schools. Powered by Curriculum Server.
              </p>
              <p className="mt-3 leading-relaxed text-slate-400">{footer.institutionalAddress}</p>
              <p className="mt-1">
                <a href={`mailto:${footer.email}`} className="hover:text-white">
                  {footer.email}
                </a>
                {' · '}
                <span>{footer.phoneNumber}</span>
              </p>

              {canEditFooter && !isEditing && (
                <button
                  type="button"
                  onClick={handleOpenEdit}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-[#10b981]/40 bg-[#10b981]/15 px-3 py-1.5 text-xs font-semibold text-emerald-300 transition hover:bg-[#10b981]/25"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  <span>Edit Footer</span>
                </button>
              )}
              {saveMessage && (
                <p className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-400">
                  <Check className="h-3.5 w-3.5" /> {saveMessage}
                </p>
              )}
            </div>

            <div>
              <div className="font-semibold text-white">Explore</div>
              <ul className="mt-2 space-y-1.5">
                <li>
                  <a href="#features" className="hover:text-white">
                    Features
                  </a>
                </li>
                <li>
                  <a href="#teachers-suite" className="hover:text-white">
                    Teachers Suite
                  </a>
                </li>
                <li>
                  <a href="#demo" className="hover:text-white">
                    Interactive Demo
                  </a>
                </li>
                <li>
                  <a href="#security" className="hover:text-white">
                    Safety &amp; Roles
                  </a>
                </li>
                <li>
                  <a href="#faq" className="hover:text-white">
                    FAQ
                  </a>
                </li>
              </ul>
            </div>

            <div>
              <div className="font-semibold text-white">Platform</div>
              <ul className="mt-2 space-y-1.5">
                <li>
                  {hasServerCallback ? (
                    <button
                      type="button"
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      onClick={handleServerClick}
                      className="text-left hover:text-white"
                    >
                      Curriculum Server &#8599;
                    </button>
                  ) : (
                    <a
                      href={CANONICAL_LANDING_URLS.SERVER}
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      className="hover:text-white"
                    >
                      Curriculum Server
                    </a>
                  )}
                </li>
                <li>
                  <button
                    type="button"
                    onClick={handleSchoolPortalClick}
                    className="text-left hover:text-white"
                  >
                    School Access Portal &#8599;
                  </button>
                </li>
                <li>
                  {hasServerCallback || onOpenUniversalOnboarding ? (
                    <button
                      type="button"
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      onClick={handleOnboardingClick}
                      className="text-left hover:text-white"
                    >
                      Onboard Your School
                    </button>
                  ) : (
                    <a
                      href={CANONICAL_LANDING_URLS.SERVER}
                      data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                      className="hover:text-white"
                    >
                      Onboard Your School
                    </a>
                  )}
                </li>
              </ul>
            </div>
          </div>

          {canEditFooter && isEditing && (
            <div className="mx-auto mt-8 max-w-6xl px-5">
              <form
                onSubmit={handleSave}
                className="rounded-2xl border border-white/15 bg-slate-900/95 p-5 shadow-xl"
              >
                <div className="mb-4 flex items-center justify-between">
                  <div>
                    <h4 className="text-sm font-bold text-white">
                      Edit Curriculum Flow Public Footer
                    </h4>
                    <p className="text-xs text-slate-400">
                      Changes publish immediately for this platform footer.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsEditing(false)}
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-white"
                    aria-label="Close footer editor"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Copyright Text
                    </label>
                    <input
                      type="text"
                      required
                      value={draft.copyrightText}
                      onChange={e => setDraft(prev => ({ ...prev, copyrightText: e.target.value }))}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Institutional Address
                    </label>
                    <input
                      type="text"
                      required
                      value={draft.institutionalAddress}
                      onChange={e =>
                        setDraft(prev => ({ ...prev, institutionalAddress: e.target.value }))
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Official Contact Email
                    </label>
                    <input
                      type="email"
                      required
                      value={draft.email}
                      onChange={e => setDraft(prev => ({ ...prev, email: e.target.value }))}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Support Phone Number
                    </label>
                    <input
                      type="text"
                      required
                      value={draft.phoneNumber}
                      onChange={e => setDraft(prev => ({ ...prev, phoneNumber: e.target.value }))}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                    />
                  </div>
                </div>

                {saveError && (
                  <p className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {saveError}
                  </p>
                )}

                <div className="mt-4 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setIsEditing(false)}
                    className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-semibold text-slate-300 transition hover:bg-slate-800"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#059669] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#10b981] disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {saving ? 'Saving...' : 'Save Footer'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {platformLegalDocs.length > 0 && (
            <div className="mx-auto mt-6 max-w-6xl px-5">
              <AuthPageLegalLinksBar
                domain="platform"
                documents={platformLegalDocs}
                contextLabel="Platform Legal & Privacy Documentation (Each provisioned school governs its own institutional policies)"
                tone="dark"
              />
            </div>
          )}

          <div className="mx-auto mt-6 flex max-w-6xl flex-col justify-between gap-2 border-t border-white/10 px-5 pt-6 text-slate-500 sm:flex-row">
            <span>{footer.copyrightText}</span>
            {hasServerCallback ? (
              <button
                type="button"
                data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                onClick={handleServerClick}
                className="text-left transition hover:text-slate-300"
              >
                Powered by Curriculum Server
              </button>
            ) : (
              <a
                href={CANONICAL_LANDING_URLS.SERVER}
                data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                className="transition hover:text-slate-300"
              >
                Powered by Curriculum Server
              </a>
            )}
          </div>
        </>
      )}
    </footer>
  );
};

export default LandingFooter;
