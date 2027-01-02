import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  CheckCircle2,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  Mail,
  NotebookPen,
  Phone,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  User,
  UserPlus
} from 'lucide-react';
import type {
  CsuidIdentityRecord,
  TeacherSuiteBillingCycle,
  TeacherSuiteEntitlementSnapshot,
  TeacherSuitePriceBookPlan
} from '../../packages/shared-types/src/teachersSuite';
import {
  TeachersSuiteApiError,
  teachersSuiteClient,
  type TeachersSuiteWorkspaceBootstrap
} from '../services/teachersSuiteClient';
import { CANONICAL_LANDING_URLS, setActiveApplication } from '../services/domainRouter';
import type { LegalDocumentRecord } from '../../packages/shared-types/src/legalPrivacyConsent';
import { legalPrivacyClient } from '../services/legalPrivacyClient';
import { AuthPageLegalLinksBar, LegalDocumentViewerModal } from './LegalDocumentViewerModal';

export type IndependentTeachersSuiteAuthMode = 'login' | 'register' | 'recovery';

export interface IndependentTeachersSuiteAuthPageProps {
  initialMode?: IndependentTeachersSuiteAuthMode;
  onBackToPublicHome: () => void;
  onSwitchToSchoolSignIn: () => void;
  onSwitchToServer?: () => void;
  onAuthenticatedWorkspace: (bootstrap: TeachersSuiteWorkspaceBootstrap) => void;
}

interface VerifiedPendingEntitlementState {
  identity: Pick<CsuidIdentityRecord, 'csuid' | 'email' | 'fullName'>;
  entitlement: TeacherSuiteEntitlementSnapshot;
}

const DEFAULT_FALLBACK_PLANS: TeacherSuitePriceBookPlan[] = [
  {
    planCode: 'TEACHERS_SUITE_TERM',
    billingCycle: 'term_4_months',
    displayName: 'Individual Term Plan',
    durationMonths: 4,
    termsCovered: 1,
    currency: 'NGN',
    amountNgn: 13000,
    gracePeriodDays: 7,
    monthlyAiGenerationQuota: 150,
    monthlyAiTokenCap: 750000,
    priceSource: 'control_plane_price_book',
    editableInControlPlane: true,
    updatedAt: ''
  },
  {
    planCode: 'TEACHERS_SUITE_ACADEMIC_SESSION',
    billingCycle: 'academic_session_12_months',
    displayName: 'Academic Session Plan',
    durationMonths: 12,
    termsCovered: 3,
    currency: 'NGN',
    amountNgn: 35000,
    gracePeriodDays: 7,
    monthlyAiGenerationQuota: 200,
    monthlyAiTokenCap: 1000000,
    priceSource: 'control_plane_price_book',
    editableInControlPlane: true,
    updatedAt: ''
  }
];

function looksLikeTrcnAttempt(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('@')) return false;
  return /^trcn[\s/-]?[a-z0-9/-]{3,}$/i.test(trimmed);
}

function getDefaultDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Curriculum Flow Web Browser';
  const ua = navigator.userAgent || '';
  if (/android/i.test(ua)) return 'Curriculum Flow Android Browser';
  if (/iphone|ipad/i.test(ua)) return 'Curriculum Flow iOS Browser';
  return 'Curriculum Flow Desktop Browser';
}

export const IndependentTeachersSuiteAuthPage: React.FC<IndependentTeachersSuiteAuthPageProps> = ({
  initialMode = 'login',
  onBackToPublicHome,
  onSwitchToSchoolSignIn,
  onSwitchToServer,
  onAuthenticatedWorkspace
}) => {
  const [authMode, setAuthMode] = useState<IndependentTeachersSuiteAuthMode>(initialMode);
  const [plans, setPlans] = useState<TeacherSuitePriceBookPlan[]>([]);
  const [selectedCycle, setSelectedCycle] = useState<TeacherSuiteBillingCycle>('term_4_months');
  const [checkingExistingSession, setCheckingExistingSession] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  // Sign-in form state (personal educator account — never takes a school tenantId)
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [deviceLabel, setDeviceLabel] = useState<string>(getDefaultDeviceLabel);

  // Registration form state
  const [regFullName, setRegFullName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regWorkspaceName, setRegWorkspaceName] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPassword, setRegConfirmPassword] = useState('');
  const [acceptedMandatoryTerms, setAcceptedMandatoryTerms] = useState(false);
  const [optionalConsentSelections, setOptionalConsentSelections] = useState<Record<string, boolean>>({});
  const [authLegalDocs, setAuthLegalDocs] = useState<LegalDocumentRecord[]>([]);
  const [optionalConsentDocs, setOptionalConsentDocs] = useState<LegalDocumentRecord[]>([]);
  const [previewLegalDoc, setPreviewLegalDoc] = useState<LegalDocumentRecord | null>(null);

  // Account recovery state (revokes all prior sessions on completion)
  const [recoveryStep, setRecoveryStep] = useState<'initiate' | 'complete'>('initiate');
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [recoveryToken, setRecoveryToken] = useState('');
  const [recoveryExpiresAt, setRecoveryExpiresAt] = useState<string | null>(null);
  const [recoveryNewPassword, setRecoveryNewPassword] = useState('');
  const [recoveryConfirmPassword, setRecoveryConfirmPassword] = useState('');

  // Verified educator identity awaiting subscription activation or read-only entry
  const [pendingEntitlement, setPendingEntitlement] = useState<VerifiedPendingEntitlementState | null>(null);
  const [paymentReference, setPaymentReference] = useState('');

  useEffect(() => {
    setAuthMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    let active = true;

    const loadInitialState = async () => {
      try {
        const fetchedPlans = await teachersSuiteClient.getPriceBook();
        if (active && Array.isArray(fetchedPlans) && fetchedPlans.length > 0) {
          setPlans(fetchedPlans);
        }
      } catch {
        // Fallback plans remain available if price-book discovery is temporarily offline
      }

      try {
        const tsDocs = await legalPrivacyClient.listTeachersSuiteDocuments({ authPageOnly: false });
        if (active) {
          setAuthLegalDocs(tsDocs.filter(d => d.showOnAuthPages));
          setOptionalConsentDocs(tsDocs.filter(d => d.isOptionalConsent));
        }
      } catch {
        // Non-blocking if legal catalog is temporarily unavailable
      }

      try {
        const verified = await teachersSuiteClient.getWorkspaceMe();
        if (!active) return;
        if (verified.entitlement.status === 'active' || verified.entitlement.status === 'grace_period') {
          onAuthenticatedWorkspace(verified);
          return;
        }
        setPendingEntitlement({
          identity: {
            csuid: verified.csuid,
            email: verified.email,
            fullName: verified.fullName
          },
          entitlement: verified.entitlement
        });
      } catch {
        // No active verified session yet — show authentication portal
      } finally {
        if (active) {
          setCheckingExistingSession(false);
        }
      }
    };

    void loadInitialState();
    return () => {
      active = false;
    };
  }, [onAuthenticatedWorkspace]);

  const effectivePlans = plans.length > 0 ? plans : DEFAULT_FALLBACK_PLANS;
  const selectedPlan =
    effectivePlans.find(plan => plan.billingCycle === selectedCycle) || effectivePlans[0];

  const handleGoToServer = () => {
    if (onSwitchToServer) {
      onSwitchToServer();
      return;
    }
    setActiveApplication('curriculum_server');
  };

  const resetMessages = () => {
    setErrorMsg(null);
    setNoticeMsg(null);
  };

  const switchMode = (next: IndependentTeachersSuiteAuthMode) => {
    setAuthMode(next);
    resetMessages();
  };

  const completeVerifiedWorkspaceEntry = async (
    identity: Pick<CsuidIdentityRecord, 'csuid' | 'email' | 'fullName'>,
    entitlement: TeacherSuiteEntitlementSnapshot
  ) => {
    if (entitlement.status === 'active' || entitlement.status === 'grace_period') {
      const bootstrap = await teachersSuiteClient.getWorkspaceMe();
      onAuthenticatedWorkspace(bootstrap);
      return;
    }
    setPendingEntitlement({ identity, entitlement });
    setNoticeMsg(
      entitlement.status === 'expired_read_only'
        ? 'Your personal educator account is verified. Renew your plan for full AI and editing tools, or open your personal library in read-only mode.'
        : 'Your personal educator identity is verified. Activate an individual Teacher Suite subscription to unlock your exclusive workspace.'
    );
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    const identifier = loginEmail.trim();

    if (looksLikeTrcnAttempt(identifier)) {
      setBusy(true);
      try {
        await teachersSuiteClient.login({ trcnOnlyAttempt: identifier });
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'TRCN registration numbers verify professional credentials only and cannot be used to sign in.'
        );
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!identifier || !identifier.includes('@') || !loginPassword) {
      setErrorMsg('Please enter your personal account email address and password.');
      return;
    }

    setBusy(true);
    try {
      const result = await teachersSuiteClient.login({
        email: identifier.toLowerCase(),
        password: loginPassword,
        deviceLabel: deviceLabel.trim() || getDefaultDeviceLabel()
      });
      setLoginPassword('');
      await completeVerifiedWorkspaceEntry(result.identity, result.entitlement);
    } catch (err) {
      if (err instanceof TeachersSuiteApiError) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to sign in to Independent Teachers Suite.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    const cleanName = regFullName.trim();
    const cleanEmail = regEmail.trim().toLowerCase();

    if (!cleanName || !cleanEmail || !cleanEmail.includes('@')) {
      setErrorMsg('Please enter your full name and a valid personal email address.');
      return;
    }
    if (regPassword.length < 10) {
      setErrorMsg('Password must be at least 10 characters long to protect your personal workspace.');
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setErrorMsg('Password confirmation does not match.');
      return;
    }
    if (!acceptedMandatoryTerms) {
      setErrorMsg(
        'You must review and accept the Teachers Suite Terms of Use, Privacy Policy, and Educator Account Agreement before creating an account.'
      );
      return;
    }

    const acceptedDocumentIds = authLegalDocs
      .filter(d => d.requiredOnRegistration)
      .map(d => d.documentId);
    const optionalConsentDocumentIds = optionalConsentDocs
      .filter(d => Boolean(optionalConsentSelections[d.documentId]))
      .map(d => d.documentId);

    setBusy(true);
    try {
      const result = await teachersSuiteClient.register({
        fullName: cleanName,
        email: cleanEmail,
        password: regPassword,
        phoneNumber: regPhone.trim() || undefined,
        displayName: regWorkspaceName.trim() || `${cleanName}'s Teaching Studio`,
        enforceLegalAcceptance: true,
        legalAcceptances: {
          acceptedDocumentIds,
          optionalConsentDocumentIds
        }
      });
      setRegPassword('');
      setRegConfirmPassword('');
      await completeVerifiedWorkspaceEntry(result.identity, result.entitlement);
    } catch (err) {
      if (err instanceof TeachersSuiteApiError) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Account registration failed.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleInitiateRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    const cleanEmail = recoveryEmail.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setErrorMsg('Enter the email address registered to your personal Teachers Suite account.');
      return;
    }
    setBusy(true);
    try {
      const result = await teachersSuiteClient.initiateRecovery(cleanEmail);
      setRecoveryExpiresAt(result.expiresAt);
      if (result.recoveryToken) {
        setRecoveryToken(result.recoveryToken);
      }
      setRecoveryStep('complete');
      setNoticeMsg(
        'Recovery token issued. Complete your password reset below — all active device sessions will be revoked immediately.'
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Account recovery request could not be processed.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!recoveryToken.trim()) {
      setErrorMsg('Please enter your recovery token.');
      return;
    }
    if (recoveryNewPassword.length < 10) {
      setErrorMsg('New password must be at least 10 characters long.');
      return;
    }
    if (recoveryNewPassword !== recoveryConfirmPassword) {
      setErrorMsg('New password confirmation does not match.');
      return;
    }

    setBusy(true);
    try {
      await teachersSuiteClient.completeRecovery(recoveryToken.trim(), recoveryNewPassword);
      setRecoveryToken('');
      setRecoveryNewPassword('');
      setRecoveryConfirmPassword('');
      setRecoveryStep('initiate');
      setAuthMode('login');
      setLoginEmail(recoveryEmail.trim().toLowerCase());
      setNoticeMsg(
        'Password updated and all previous device sessions revoked. Sign in with your new password.'
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Password recovery failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleActivateSubscription = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    const cleanRef = paymentReference.trim();
    if (!cleanRef) {
      setErrorMsg('Enter your verified individual payment reference to activate your subscription.');
      return;
    }
    setBusy(true);
    try {
      await teachersSuiteClient.activateSubscription({
        billingCycle: selectedPlan.billingCycle,
        paymentReference: cleanRef
      });
      const verified = await teachersSuiteClient.getWorkspaceMe();
      onAuthenticatedWorkspace(verified);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Subscription activation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleEnterReadOnlyMode = async () => {
    resetMessages();
    setBusy(true);
    try {
      const verified = await teachersSuiteClient.getWorkspaceMe();
      onAuthenticatedWorkspace(verified);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to open personal library.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOutPending = async () => {
    setBusy(true);
    try {
      await teachersSuiteClient.logout();
    } finally {
      setPendingEntitlement(null);
      setPaymentReference('');
      setNoticeMsg('Signed out securely and cleared local session state.');
      setErrorMsg(null);
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen w-full bg-[#020b14] text-slate-100 font-sans antialiased">
      {/* Top Navigation Bar */}
      <header className="border-b border-[#1fe374]/20 bg-[#020b14]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-5 py-3.5 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBackToPublicHome}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/5 px-3.5 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-[#1fe374]/60 hover:text-white"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Curriculum Flow</span>
            </button>
            <div className="hidden h-5 w-px bg-white/15 sm:block" />
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#1fe374]/15 text-[#1fe374] ring-1 ring-[#1fe374]/40">
                <NotebookPen className="h-4 w-4" />
              </span>
              <div>
                <div className="text-sm font-extrabold tracking-tight text-white">
                  Independent Teachers Suite
                </div>
                <div className="text-[11px] text-emerald-300/90">
                  Personal Educator Identity &amp; Exclusive Workspace
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onSwitchToSchoolSignIn}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/5 px-3.5 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-emerald-400/50 hover:text-white"
            >
              <Building2 className="h-3.5 w-3.5 text-emerald-300" />
              <span>School Portal Sign In</span>
            </button>
            <button
              type="button"
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              onClick={handleGoToServer}
              className="hidden items-center gap-1.5 rounded-full border border-[#1fe374]/40 bg-[#041b1b]/80 px-3.5 py-1.5 text-xs font-semibold text-emerald-100 transition hover:border-[#1fe374] hover:bg-[#062925] sm:inline-flex"
            >
              <span>Curriculum Server &#8599;</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto grid max-w-6xl gap-10 px-5 py-10 sm:px-6 lg:grid-cols-12 lg:items-start lg:px-8 lg:py-14">
        {/* Left Column: Independent Educator Identity & Security Contract */}
        <section className="space-y-6 lg:col-span-5">
          <div>
            <span className="inline-flex items-center gap-2 rounded-full border border-[#1fe374]/40 bg-[#052922] px-3.5 py-1 text-[11px] font-bold uppercase tracking-wider text-[#1fe374]">
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>Portable Educator Account · No School Code Required</span>
            </span>
            <h1 className="mt-4 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
              Your private teaching studio—owned solely by you.
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-slate-300 sm:text-base">
              Sign in with your personal Curriculum Server Universal Identity (CSUID) to draft NERDC 2026 lesson notes, lecture guides, and verified student handouts—completely independent of any school administrator account.
            </p>
          </div>

          <div className="space-y-3 rounded-2xl border border-white/10 bg-[#051521]/90 p-5">
            <div className="text-xs font-bold uppercase tracking-wider text-emerald-300">
              Authorization &amp; Privacy Guarantees
            </div>
            <ul className="space-y-3 text-xs leading-relaxed text-slate-300 sm:text-sm">
              <li className="flex items-start gap-2.5">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#1fe374]" />
                <span>
                  <strong className="text-white">Strict Owner Exclusivity:</strong> Only the verified account owner can access this workspace. School proprietors, principals, and ICT admins are denied access server-side.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#1fe374]" />
                <span>
                  <strong className="text-white">Portable Across Schools:</strong> Linking or leaving a school never deletes your personal lesson notes, drafts, or subscription entitlement.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#1fe374]" />
                <span>
                  <strong className="text-white">TRCN Credential Separation:</strong> TRCN registration numbers verify professional status inside your workspace after login and never grant sign-in access on their own.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#1fe374]" />
                <span>
                  <strong className="text-white">Protected Sessions:</strong> Password recovery immediately revokes all active device sessions across phones and laptops.
                </span>
              </li>
            </ul>
          </div>

          {/* Live Price Book Overview */}
          <div className="rounded-2xl border border-[#1fe374]/25 bg-[#04141d] p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Individual Educator Plans
              </span>
              <span className="rounded-full bg-[#1fe374]/15 px-2.5 py-0.5 text-[11px] font-semibold text-[#1fe374]">
                Official Price Book
              </span>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              {effectivePlans.map(plan => (
                <button
                  key={plan.planCode}
                  type="button"
                  onClick={() => setSelectedCycle(plan.billingCycle)}
                  className={`rounded-xl border p-3.5 text-left transition ${
                    selectedCycle === plan.billingCycle
                      ? 'border-[#1fe374] bg-[#062925]/90'
                      : 'border-white/10 bg-[#061c28]/80 hover:border-emerald-400/40'
                  }`}
                >
                  <div className="text-[11px] font-semibold text-emerald-300">
                    {plan.durationMonths} Months · {plan.termsCovered}{' '}
                    {plan.termsCovered === 1 ? 'Term' : 'Terms'}
                  </div>
                  <div className="mt-1 text-lg font-extrabold text-white tabular-nums">
                    &#8358;{plan.amountNgn.toLocaleString('en-NG')}
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    {plan.gracePeriodDays}-day grace · {plan.monthlyAiGenerationQuota} AI runs/mo
                  </div>
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* Right Column: Authentication / Subscription Entitlement Card */}
        <section className="lg:col-span-7">
          <div className="rounded-2xl border border-[#1fe374]/40 bg-[#051521]/95 p-6 shadow-[0_0_50px_-14px_rgba(31,227,116,0.3)] sm:p-8">
            {checkingExistingSession ? (
              <div className="flex flex-col items-center justify-center gap-3 py-14 text-center">
                <RefreshCw className="h-6 w-6 animate-spin text-[#1fe374]" />
                <p className="text-sm text-slate-300">
                  Checking for an existing verified educator session...
                </p>
              </div>
            ) : pendingEntitlement ? (
              /* POST-AUTH ENTITLEMENT GATE (Server-verified CSUID, awaiting active subscription or read-only entry) */
              <div className="space-y-6">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/10 pb-4">
                  <div>
                    <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#1fe374]">
                      <ShieldCheck className="h-4 w-4" />
                      <span>Educator Identity Verified</span>
                    </div>
                    <h2 className="mt-1 text-xl font-extrabold text-white">
                      {pendingEntitlement.identity.fullName}
                    </h2>
                    <p className="text-xs text-slate-400">
                      {pendingEntitlement.identity.email} · ID: {pendingEntitlement.identity.csuid}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSignOutPending()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:bg-white/10"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>Sign Out</span>
                  </button>
                </div>

                {errorMsg && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3.5 py-2.5 text-xs text-rose-200"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
                    <span>{errorMsg}</span>
                  </div>
                )}
                {noticeMsg && (
                  <div className="flex items-start gap-2 rounded-xl border border-[#1fe374]/40 bg-[#1fe374]/10 px-3.5 py-2.5 text-xs text-emerald-100">
                    <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-[#1fe374]" />
                    <span>{noticeMsg}</span>
                  </div>
                )}

                <div className="rounded-xl border border-white/10 bg-[#04141d] p-4 text-xs text-slate-300">
                  <div className="font-semibold text-white">
                    Entitlement Status:{' '}
                    <span className="text-amber-300">
                      {pendingEntitlement.entitlement.status === 'expired_read_only'
                        ? 'Expired — Read-Only Personal Access Available'
                        : 'Subscription Activation Required'}
                    </span>
                  </div>
                  <p className="mt-1 text-slate-400">
                    {pendingEntitlement.entitlement.reason}
                  </p>
                </div>

                <form onSubmit={handleActivateSubscription} className="space-y-4">
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Selected Individual Plan
                    </label>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {effectivePlans.map(plan => (
                        <button
                          key={plan.planCode}
                          type="button"
                          onClick={() => setSelectedCycle(plan.billingCycle)}
                          className={`rounded-xl border p-3 text-left transition ${
                            selectedCycle === plan.billingCycle
                              ? 'border-[#1fe374] bg-[#062925]'
                              : 'border-slate-700 bg-[#0b1f2e]/70 hover:border-slate-500'
                          }`}
                        >
                          <div className="text-xs font-bold text-white">{plan.displayName}</div>
                          <div className="mt-0.5 text-sm font-extrabold text-[#1fe374] tabular-nums">
                            &#8358;{plan.amountNgn.toLocaleString('en-NG')}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label htmlFor="ts-payment-ref" className="mb-1.5 block text-xs font-semibold text-slate-300">
                      Verified Individual Payment Reference
                    </label>
                    <input
                      id="ts-payment-ref"
                      type="text"
                      required
                      value={paymentReference}
                      onChange={e => setPaymentReference(e.target.value)}
                      placeholder="e.g. PAY-TS-2026-REF001"
                      className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 px-3.5 py-2.5 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none focus:ring-1 focus:ring-[#1fe374]"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={busy}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#1fe374] px-5 py-3 text-sm font-bold text-[#02120b] shadow-[0_0_24px_-4px_rgba(31,227,116,0.55)] transition hover:bg-[#3df08c] disabled:opacity-60"
                  >
                    <span>
                      {busy
                        ? 'Activating Subscription...'
                        : `Activate ${selectedPlan.displayName} (₦${selectedPlan.amountNgn.toLocaleString('en-NG')})`}
                    </span>
                    <ArrowRight className="h-4 w-4" />
                  </button>
                </form>

                {pendingEntitlement.entitlement.canReadOwnDocuments && (
                  <div className="border-t border-white/10 pt-4 text-center">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleEnterReadOnlyMode()}
                      className="text-xs font-semibold text-emerald-300 underline decoration-emerald-400/60 underline-offset-4 hover:text-[#1fe374]"
                    >
                      Continue to My Personal Library (Read-Only &amp; PDF Export)
                    </button>
                  </div>
                )}
              </div>
            ) : (
              /* AUTHENTICATION MODES: SIGN IN / CREATE ACCOUNT / ACCOUNT RECOVERY */
              <div>
                <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-white/10 bg-[#03101a] p-1">
                  <button
                    type="button"
                    onClick={() => switchMode('login')}
                    className={`rounded-lg px-3 py-2 text-xs font-bold transition ${
                      authMode === 'login'
                        ? 'bg-[#1fe374] text-[#02120b]'
                        : 'text-slate-300 hover:bg-white/5 hover:text-white'
                    }`}
                  >
                    Sign In
                  </button>
                  <button
                    type="button"
                    onClick={() => switchMode('register')}
                    className={`rounded-lg px-3 py-2 text-xs font-bold transition ${
                      authMode === 'register'
                        ? 'bg-[#1fe374] text-[#02120b]'
                        : 'text-slate-300 hover:bg-white/5 hover:text-white'
                    }`}
                  >
                    Create Account
                  </button>
                  <button
                    type="button"
                    onClick={() => switchMode('recovery')}
                    className={`rounded-lg px-3 py-2 text-xs font-bold transition ${
                      authMode === 'recovery'
                        ? 'bg-[#1fe374] text-[#02120b]'
                        : 'text-slate-300 hover:bg-white/5 hover:text-white'
                    }`}
                  >
                    Recover Access
                  </button>
                </div>

                {errorMsg && (
                  <div
                    role="alert"
                    className="mt-4 flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3.5 py-2.5 text-xs text-rose-200"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                {noticeMsg && (
                  <div className="mt-4 flex items-start gap-2 rounded-xl border border-[#1fe374]/40 bg-[#1fe374]/10 px-3.5 py-2.5 text-xs text-emerald-100">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#1fe374]" />
                    <span>{noticeMsg}</span>
                  </div>
                )}

                {authMode === 'login' && (
                  <form onSubmit={handleSignIn} className="mt-6 space-y-4">
                    <div>
                      <h2 className="text-xl font-extrabold text-white">
                        Sign in to Independent Teachers Suite
                      </h2>
                      <p className="mt-1 text-xs text-slate-400">
                        Use your personal educator email and password. No school code required.
                      </p>
                    </div>

                    <div>
                      <label htmlFor="ts-login-email" className="mb-1.5 block text-xs font-semibold text-slate-300">
                        Personal Email Address
                      </label>
                      <div className="relative">
                        <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                        <input
                          id="ts-login-email"
                          type="email"
                          required
                          autoComplete="email"
                          value={loginEmail}
                          onChange={e => setLoginEmail(e.target.value)}
                          placeholder="educator@example.com"
                          className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-3 pl-10 pr-4 text-sm text-white placeholder-slate-400 transition focus:border-[#1fe374] focus:outline-none focus:ring-1 focus:ring-[#1fe374]"
                        />
                      </div>
                    </div>

                    <div>
                      <div className="mb-1.5 flex items-center justify-between">
                        <label htmlFor="ts-login-password" className="text-xs font-semibold text-slate-300">
                          Password
                        </label>
                        <button
                          type="button"
                          onClick={() => switchMode('recovery')}
                          className="text-xs font-semibold text-[#1fe374] hover:underline"
                        >
                          Forgot password?
                        </button>
                      </div>
                      <div className="relative">
                        <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                        <input
                          id="ts-login-password"
                          type="password"
                          required
                          autoComplete="current-password"
                          value={loginPassword}
                          onChange={e => setLoginPassword(e.target.value)}
                          placeholder="Enter your password"
                          className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-3 pl-10 pr-4 text-sm text-white placeholder-slate-400 transition focus:border-[#1fe374] focus:outline-none focus:ring-1 focus:ring-[#1fe374]"
                        />
                      </div>
                    </div>

                    <div>
                      <label htmlFor="ts-device-label" className="mb-1.5 block text-xs font-semibold text-slate-300">
                        Device Label <span className="font-normal text-slate-500">(for active session tracking)</span>
                      </label>
                      <input
                        id="ts-device-label"
                        type="text"
                        maxLength={120}
                        value={deviceLabel}
                        onChange={e => setDeviceLabel(e.target.value)}
                        placeholder="e.g. Personal Laptop"
                        className="w-full rounded-xl border border-slate-700 bg-[#081826] px-3.5 py-2.5 text-xs text-slate-200 placeholder-slate-500 focus:border-[#1fe374] focus:outline-none"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={busy}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#1fe374] px-5 py-3 text-sm font-bold text-[#02120b] shadow-[0_0_24px_-4px_rgba(31,227,116,0.65)] transition hover:bg-[#3df08c] disabled:opacity-60"
                    >
                      <LogIn className="h-4 w-4" />
                      <span>{busy ? 'Verifying Educator Account...' : 'Sign In to Teachers Suite'}</span>
                    </button>

                    <p className="text-center text-xs text-slate-400">
                      New to Teachers Suite?{' '}
                      <button
                        type="button"
                        onClick={() => switchMode('register')}
                        className="font-semibold text-[#1fe374] hover:underline"
                      >
                        Create your portable educator account
                      </button>
                    </p>
                  </form>
                )}

                {authMode === 'register' && (
                  <form onSubmit={handleRegister} className="mt-6 space-y-4">
                    <div>
                      <h2 className="text-xl font-extrabold text-white">
                        Create your personal educator account
                      </h2>
                      <p className="mt-1 text-xs text-slate-400">
                        Registers your portable Curriculum Server Universal Identity (CSUID) and personal Teachers Suite workspace.
                      </p>
                    </div>

                    <div className="grid gap-3.5 sm:grid-cols-2">
                      <div>
                        <label htmlFor="ts-reg-name" className="mb-1.5 block text-xs font-semibold text-slate-300">
                          Full Name
                        </label>
                        <div className="relative">
                          <User className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                          <input
                            id="ts-reg-name"
                            type="text"
                            required
                            value={regFullName}
                            onChange={e => setRegFullName(e.target.value)}
                            placeholder="Mrs. Amina Bello"
                            className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-2.5 pl-10 pr-3 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                          />
                        </div>
                      </div>

                      <div>
                        <label htmlFor="ts-reg-email" className="mb-1.5 block text-xs font-semibold text-slate-300">
                          Personal Email Address
                        </label>
                        <div className="relative">
                          <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                          <input
                            id="ts-reg-email"
                            type="email"
                            required
                            autoComplete="email"
                            value={regEmail}
                            onChange={e => setRegEmail(e.target.value)}
                            placeholder="amina.bello@teachers.ng"
                            className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-2.5 pl-10 pr-3 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="grid gap-3.5 sm:grid-cols-2">
                      <div>
                        <label htmlFor="ts-reg-phone" className="mb-1.5 block text-xs font-semibold text-slate-300">
                          Phone Number <span className="font-normal text-slate-500">(optional)</span>
                        </label>
                        <div className="relative">
                          <Phone className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                          <input
                            id="ts-reg-phone"
                            type="tel"
                            value={regPhone}
                            onChange={e => setRegPhone(e.target.value)}
                            placeholder="+234 800 000 0000"
                            className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-2.5 pl-10 pr-3 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                          />
                        </div>
                      </div>

                      <div>
                        <label htmlFor="ts-reg-studio" className="mb-1.5 block text-xs font-semibold text-slate-300">
                          Personal Studio Name <span className="font-normal text-slate-500">(optional)</span>
                        </label>
                        <input
                          id="ts-reg-studio"
                          type="text"
                          value={regWorkspaceName}
                          onChange={e => setRegWorkspaceName(e.target.value)}
                          placeholder="e.g. Mathematics & Physics Studio"
                          className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 px-3.5 py-2.5 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                        />
                      </div>
                    </div>

                    <div className="grid gap-3.5 sm:grid-cols-2">
                      <div>
                        <label htmlFor="ts-reg-password" className="mb-1.5 block text-xs font-semibold text-slate-300">
                          Password <span className="font-normal text-slate-400">(min 10 chars)</span>
                        </label>
                        <input
                          id="ts-reg-password"
                          type="password"
                          required
                          minLength={10}
                          autoComplete="new-password"
                          value={regPassword}
                          onChange={e => setRegPassword(e.target.value)}
                          placeholder="At least 10 characters"
                          className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 px-3.5 py-2.5 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                        />
                      </div>

                      <div>
                        <label htmlFor="ts-reg-confirm" className="mb-1.5 block text-xs font-semibold text-slate-300">
                          Confirm Password
                        </label>
                        <input
                          id="ts-reg-confirm"
                          type="password"
                          required
                          minLength={10}
                          autoComplete="new-password"
                          value={regConfirmPassword}
                          onChange={e => setRegConfirmPassword(e.target.value)}
                          placeholder="Repeat password"
                          className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 px-3.5 py-2.5 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                        />
                      </div>
                    </div>

                    {/* Mandatory Contractual Acceptance & Unbundled Optional Consents */}
                    <div className="space-y-3 rounded-xl border border-white/10 bg-[#04141d]/90 p-3.5 text-xs text-slate-300">
                      <label className="flex items-start gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          required
                          checked={acceptedMandatoryTerms}
                          onChange={e => setAcceptedMandatoryTerms(e.target.checked)}
                          className="mt-0.5 h-4 w-4 rounded border-slate-500 bg-[#0b1f2e] text-[#1fe374] focus:ring-[#1fe374]"
                        />
                        <span className="leading-relaxed">
                          <strong className="text-white">Required:</strong> I have read and accept the Independent Teachers Suite{' '}
                          {authLegalDocs
                            .filter(d => d.requiredOnRegistration)
                            .map((doc, idx, arr) => (
                              <React.Fragment key={doc.documentId}>
                                <button
                                  type="button"
                                  onClick={() => setPreviewLegalDoc(doc)}
                                  className="font-semibold text-[#1fe374] underline underline-offset-2 hover:text-emerald-200"
                                >
                                  {doc.shortLabel}
                                </button>
                                {idx < arr.length - 1 ? ', ' : ''}
                              </React.Fragment>
                            ))}
                          {authLegalDocs.filter(d => d.requiredOnRegistration).length === 0 &&
                            'Terms of Use, Privacy Policy, and Individual Educator Service Agreement'}
                          . This personal account is governed independently of any school instance.
                        </span>
                      </label>

                      {optionalConsentDocs.length > 0 && (
                        <div className="space-y-2 border-t border-white/10 pt-2.5">
                          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                            Optional Preferences (Not required to register; withdraw anytime)
                          </p>
                          {optionalConsentDocs.map(doc => (
                            <label key={doc.documentId} className="flex items-start gap-2.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={Boolean(optionalConsentSelections[doc.documentId])}
                                onChange={e =>
                                  setOptionalConsentSelections(prev => ({
                                    ...prev,
                                    [doc.documentId]: e.target.checked
                                  }))
                                }
                                className="mt-0.5 h-4 w-4 rounded border-slate-500 bg-[#0b1f2e] text-[#1fe374] focus:ring-[#1fe374]"
                              />
                              <span className="leading-relaxed text-slate-300">
                                <button
                                  type="button"
                                  onClick={() => setPreviewLegalDoc(doc)}
                                  className="font-medium text-slate-100 underline decoration-slate-500 underline-offset-2 hover:text-white"
                                >
                                  {doc.title}
                                </button>{' '}
                                <span className="text-slate-400">(Optional)</span>
                              </span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>

                    <button
                      type="submit"
                      disabled={busy}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#1fe374] px-5 py-3 text-sm font-bold text-[#02120b] shadow-[0_0_24px_-4px_rgba(31,227,116,0.65)] transition hover:bg-[#3df08c] disabled:opacity-60"
                    >
                      <UserPlus className="h-4 w-4" />
                      <span>{busy ? 'Creating Educator Account...' : 'Create Personal Educator Account'}</span>
                    </button>

                    <p className="text-center text-xs text-slate-400">
                      Already have a personal account?{' '}
                      <button
                        type="button"
                        onClick={() => switchMode('login')}
                        className="font-semibold text-[#1fe374] hover:underline"
                      >
                        Sign in instead
                      </button>
                    </p>
                  </form>
                )}

                {authMode === 'recovery' && (
                  <div className="mt-6 space-y-5">
                    <div>
                      <h2 className="text-xl font-extrabold text-white">
                        Recover personal educator account
                      </h2>
                      <p className="mt-1 text-xs text-slate-400">
                        Completing password recovery immediately revokes all active device sessions for your account.
                      </p>
                    </div>

                    {recoveryStep === 'initiate' ? (
                      <form onSubmit={handleInitiateRecovery} className="space-y-4">
                        <div>
                          <label htmlFor="ts-recovery-email" className="mb-1.5 block text-xs font-semibold text-slate-300">
                            Registered Personal Email
                          </label>
                          <div className="relative">
                            <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                            <input
                              id="ts-recovery-email"
                              type="email"
                              required
                              value={recoveryEmail}
                              onChange={e => setRecoveryEmail(e.target.value)}
                              placeholder="educator@example.com"
                              className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-3 pl-10 pr-4 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                            />
                          </div>
                        </div>

                        <button
                          type="submit"
                          disabled={busy}
                          className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#1fe374] px-5 py-3 text-sm font-bold text-[#02120b] transition hover:bg-[#3df08c] disabled:opacity-60"
                        >
                          <KeyRound className="h-4 w-4" />
                          <span>{busy ? 'Issuing Recovery Token...' : 'Request Recovery Token'}</span>
                        </button>

                        <div className="text-center">
                          <button
                            type="button"
                            onClick={() => setRecoveryStep('complete')}
                            className="text-xs font-semibold text-emerald-300 hover:underline"
                          >
                            Already have a recovery token? Enter it here
                          </button>
                        </div>
                      </form>
                    ) : (
                      <form onSubmit={handleCompleteRecovery} className="space-y-4">
                        {recoveryExpiresAt && (
                          <div className="rounded-lg border border-white/10 bg-[#04141d] px-3 py-2 text-[11px] text-slate-300">
                            Token expires at: <span className="font-mono text-emerald-300">{recoveryExpiresAt}</span>
                          </div>
                        )}
                        <div>
                          <label htmlFor="ts-recovery-token" className="mb-1.5 block text-xs font-semibold text-slate-300">
                            Recovery Token
                          </label>
                          <input
                            id="ts-recovery-token"
                            type="text"
                            required
                            value={recoveryToken}
                            onChange={e => setRecoveryToken(e.target.value)}
                            placeholder="f0rec_..."
                            className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 px-3.5 py-2.5 font-mono text-xs text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                          />
                        </div>

                        <div className="grid gap-3.5 sm:grid-cols-2">
                          <div>
                            <label htmlFor="ts-recovery-newpass" className="mb-1.5 block text-xs font-semibold text-slate-300">
                              New Password (min 10 chars)
                            </label>
                            <input
                              id="ts-recovery-newpass"
                              type="password"
                              required
                              minLength={10}
                              autoComplete="new-password"
                              value={recoveryNewPassword}
                              onChange={e => setRecoveryNewPassword(e.target.value)}
                              placeholder="New strong password"
                              className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 px-3.5 py-2.5 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                            />
                          </div>
                          <div>
                            <label htmlFor="ts-recovery-confirmpass" className="mb-1.5 block text-xs font-semibold text-slate-300">
                              Confirm New Password
                            </label>
                            <input
                              id="ts-recovery-confirmpass"
                              type="password"
                              required
                              minLength={10}
                              autoComplete="new-password"
                              value={recoveryConfirmPassword}
                              onChange={e => setRecoveryConfirmPassword(e.target.value)}
                              placeholder="Repeat new password"
                              className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 px-3.5 py-2.5 text-sm text-white placeholder-slate-400 focus:border-[#1fe374] focus:outline-none"
                            />
                          </div>
                        </div>

                        <button
                          type="submit"
                          disabled={busy}
                          className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#1fe374] px-5 py-3 text-sm font-bold text-[#02120b] transition hover:bg-[#3df08c] disabled:opacity-60"
                        >
                          <ShieldCheck className="h-4 w-4" />
                          <span>{busy ? 'Resetting Password...' : 'Reset Password & Revoke Old Sessions'}</span>
                        </button>

                        <div className="text-center">
                          <button
                            type="button"
                            onClick={() => setRecoveryStep('initiate')}
                            className="text-xs font-semibold text-slate-400 hover:text-white"
                          >
                            Request a new recovery token
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                )}

                <div className="mt-6 border-t border-white/10 pt-4 text-center text-xs text-slate-400">
                  Signing in on behalf of a school campus (principal, bursar, student, or parent)?{' '}
                  <button
                    type="button"
                    onClick={onSwitchToSchoolSignIn}
                    className="font-semibold text-emerald-300 hover:text-[#1fe374] hover:underline"
                  >
                    Switch to School Portal Sign In
                  </button>
                </div>

                <AuthPageLegalLinksBar
                  domain="teachers_suite"
                  documents={authLegalDocs}
                  contextLabel="Independent Teachers Suite Legal & Data Privacy (Personal Account — Isolated from School Instances)"
                  tone="dark"
                />
              </div>
            )}
          </div>
        </section>
      </main>
      <LegalDocumentViewerModal
        document={previewLegalDoc}
        onClose={() => setPreviewLegalDoc(null)}
      />
    </div>
  );
};

export default IndependentTeachersSuiteAuthPage;
