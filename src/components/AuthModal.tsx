import React, { useState, useEffect } from 'react';
import { UserAuthAccount, AuthProviderType } from '../types';
import { unifiedApiClient } from '../services/unifiedApiClient';
import {
  ShieldCheck,
  Mail,
  Lock,
  CheckCircle2,
  AlertCircle,
  Eye,
  EyeOff,
  ArrowRight,
  RefreshCw,
  Building2,
  KeyRound,
  Check,
  X,
  Smartphone,
  Globe
} from 'lucide-react';
import type { LegalDocumentRecord } from '../../packages/shared-types/src/legalPrivacyConsent';
import { legalPrivacyClient } from '../services/legalPrivacyClient';
import { AuthPageLegalLinksBar } from './LegalDocumentViewerModal';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentAccount: UserAuthAccount;
  allAccounts: UserAuthAccount[];
  onLoginSuccess: (account: UserAuthAccount, method: AuthProviderType) => void;
  onUpdateAccount: (updatedAccount: UserAuthAccount) => void;
  onLinkGoogleSuccess?: (account: UserAuthAccount) => void;
  onPhoneVerifySuccess?: (account: UserAuthAccount) => void;
  initialMode?: 'signin' | 'signup' | 'phone_verify' | 'google_sso' | 'mfa_challenge' | 'switch_account';
  mfaReason?: string;
  onMfaVerified?: () => void;
}

type ActiveAuthMode = 'signin' | 'signup' | 'phone_verify' | 'google_sso' | 'mfa_challenge' | 'forgot_password';

function normalizeInitialMode(initialMode: AuthModalProps['initialMode']): ActiveAuthMode {
  if (!initialMode || initialMode === 'switch_account') {
    return 'signin';
  }
  return initialMode;
}

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  onClose,
  currentAccount,
  allAccounts,
  onLoginSuccess,
  onUpdateAccount,
  onLinkGoogleSuccess: _onLinkGoogleSuccess,
  onPhoneVerifySuccess,
  initialMode = 'signin',
  mfaReason,
  onMfaVerified
}) => {
  const [mode, setMode] = useState<ActiveAuthMode>(() => normalizeInitialMode(initialMode));

  // Form State
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // School scope & phone verification state (CMAG SMS / WhatsApp OTP)
  const [tenantIdInput, setTenantIdInput] = useState(
    () => unifiedApiClient.getActiveTenantId() || ''
  );
  const [applicationInstanceIdInput, setApplicationInstanceIdInput] = useState(
    () => unifiedApiClient.getSchoolFlowSession()?.applicationInstanceId || ''
  );
  const [otpChannel, setOtpChannel] = useState<'sms' | 'whatsapp'>('sms');
  const [countryCode, setCountryCode] = useState('+234');
  const [phoneNumber, setPhoneNumber] = useState(
    currentAccount.phone ? currentAccount.phone.replace('+234 ', '').replace('+234', '') : ''
  );
  const [otpCode, setOtpCode] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [maskedRecipient, setMaskedRecipient] = useState<string>('');
  const [otpSent, setOtpSent] = useState(false);
  const [resendTimer, setResendTimer] = useState(0);

  // Password Recovery state (wired to SIRAT /api/v1/schools/auth/recovery/*)
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [recoveryChannel, setRecoveryChannel] = useState<'email' | 'sms' | 'whatsapp'>('email');
  const [recoveryChallengeId, setRecoveryChallengeId] = useState<string | null>(null);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [newRecoveryPassword, setNewRecoveryPassword] = useState('');

  // Google SSO state
  const [googleAuthLoading, setGoogleAuthLoading] = useState(false);

  // Status & Alerts
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [legalDocs, setLegalDocs] = useState<LegalDocumentRecord[]>([]);

  useEffect(() => {
    setMode(normalizeInitialMode(initialMode));
    setErrorMsg(null);
    setSuccessMsg(null);
  }, [initialMode, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void legalPrivacyClient
      .listPlatformDocuments({ authPageOnly: true })
      .then(docs => {
        if (active) setLegalDocs(docs);
      })
      .catch(() => {
        // Non-blocking fallback
      });
    return () => {
      active = false;
    };
  }, [isOpen]);

  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | undefined;
    if (resendTimer > 0) {
      interval = setInterval(() => {
        setResendTimer(prev => (prev > 0 ? prev - 1 : 0));
      }, 1000);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [resendTimer]);

  if (!isOpen) return null;

  const resolveTenantId = () => tenantIdInput.trim() || unifiedApiClient.getActiveTenantId() || '';
  const resolveInstanceId = () =>
    applicationInstanceIdInput.trim() ||
    unifiedApiClient.getSchoolFlowSession()?.applicationInstanceId ||
    '';

  // --- Handlers ---
  const handleEmailSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedTenantId = resolveTenantId();
    if (!resolvedTenantId) {
      setErrorMsg('Enter your School Tenant ID to authenticate against your school instance.');
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsSubmitting(true);
    try {
      const response = await unifiedApiClient.loginSchoolAdministrator(
        resolvedTenantId,
        email.trim().toLowerCase(),
        password
      );
      if ('mfaRequired' in response && response.mfaRequired) {
        setMode('mfa_challenge');
        return;
      }
      const inputEmail = email.trim().toLowerCase();
      const matched =
        allAccounts.find(a => a.email.toLowerCase() === inputEmail) || {
          ...currentAccount,
          email: inputEmail,
          lastLoginAt: new Date().toISOString(),
          lastLoginMethod: 'email_password' as const
        };
      onLoginSuccess(matched, 'email_password');
      setSuccessMsg(`Authenticated into school instance as ${matched.fullName}.`);
      onClose();
    } catch (err) {
      const candidate = err as { error?: string; message?: string };
      setErrorMsg(candidate?.error || candidate?.message || 'Invalid credentials or inactive school membership.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleGoogleSignIn = async () => {
    const resolvedTenantId = resolveTenantId();
    if (!resolvedTenantId) {
      setErrorMsg('Enter your School Tenant ID before starting Google Workspace OIDC sign-in.');
      return;
    }
    setGoogleAuthLoading(true);
    setErrorMsg(null);
    try {
      const redirectUri = `${window.location.origin}${window.location.pathname}?oidc_callback=1`;
      const started = await unifiedApiClient.startGoogleOidcSignIn(resolvedTenantId, redirectUri);
      window.location.assign(started.authorizationUrl);
    } catch (err) {
      const candidate = err as { error?: string; message?: string };
      setErrorMsg(candidate?.error || candidate?.message || 'Google OIDC sign-in could not be started for this school instance.');
    } finally {
      setGoogleAuthLoading(false);
    }
  };

  const formatE164Phone = () => {
    const digits = phoneNumber.replace(/\D/g, '').replace(/^0+/, '');
    return `${countryCode}${digits}`;
  };

  const handleSendPhoneOtp = async () => {
    const e164Phone = formatE164Phone();
    const resolvedTenantId = resolveTenantId();
    if (!/^\+[1-9]\d{7,14}$/.test(e164Phone)) {
      setErrorMsg('Please enter a valid mobile phone number.');
      return;
    }
    if (!resolvedTenantId) {
      setErrorMsg('Enter your School Tenant ID before requesting an SMS or WhatsApp OTP.');
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsSubmitting(true);
    try {
      const receipt = await unifiedApiClient.requestSchoolOtp({
        tenantId: resolvedTenantId,
        applicationId: 'app_curriculum_flow',
        phone: e164Phone,
        email: currentAccount.email || undefined,
        preferredChannel: otpChannel,
        purpose: mode === 'mfa_challenge' ? 'mfa_verify' : 'account_verify'
      });
      setChallengeId(receipt.challengeId);
      setMaskedRecipient(receipt.maskedDestination || receipt.maskedRecipient || e164Phone);
      setOtpSent(true);
      const secondsUntilResend = receipt.resendAvailableAt
        ? Math.max(0, Math.ceil((new Date(receipt.resendAvailableAt).getTime() - Date.now()) / 1000))
        : 45;
      setResendTimer(secondsUntilResend);
      setSuccessMsg(
        `6-digit verification code queued via ${receipt.channel.toUpperCase()} to ${receipt.maskedDestination || e164Phone}.`
      );
    } catch (err) {
      const candidate = err as { error?: string; message?: string };
      setErrorMsg(candidate?.error || candidate?.message || 'Unable to dispatch verification OTP.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyPhoneOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedTenantId = resolveTenantId();
    if (!challengeId) {
      setErrorMsg('Request a verification code first.');
      return;
    }
    if (!otpCode || otpCode.length !== 6) {
      setErrorMsg('Please enter the 6-digit OTP code received.');
      return;
    }

    setIsSubmitting(true);
    setErrorMsg(null);

    try {
      const e164Phone = formatE164Phone();
      await unifiedApiClient.verifySchoolOtp({
        tenantId: resolvedTenantId,
        applicationId: 'app_curriculum_flow',
        challengeId,
        phone: e164Phone,
        email: currentAccount.email || undefined,
        purpose: mode === 'mfa_challenge' ? 'mfa_verify' : 'account_verify',
        code: otpCode.trim(),
        issueSession: mode === 'mfa_challenge'
      });

      const updated: UserAuthAccount = {
        ...currentAccount,
        phone: e164Phone,
        isPhoneVerified: true,
        authProviders: Array.from(new Set([...currentAccount.authProviders, 'phone_otp'])),
        lastLoginAt: new Date().toISOString(),
        lastLoginMethod: 'phone_otp'
      };

      onUpdateAccount(updated);
      if (onPhoneVerifySuccess) onPhoneVerifySuccess(updated);

      if (mode === 'mfa_challenge') {
        if (onMfaVerified) onMfaVerified();
        setSuccessMsg('MFA verification successful! Access authorized.');
        setTimeout(() => onClose(), 800);
        return;
      }

      setSuccessMsg(`Mobile number ${e164Phone} verified via CMAG!`);
      setTimeout(() => {
        onClose();
      }, 900);
    } catch (err) {
      const candidate = err as { error?: string; message?: string };
      setErrorMsg(candidate?.error || candidate?.message || 'OTP verification failed or expired.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRequestPasswordRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedTenantId = resolveTenantId();
    const resolvedInstanceId = resolveInstanceId();
    if (!resolvedTenantId || !resolvedInstanceId) {
      setErrorMsg('Enter both your School Tenant ID and School Instance ID to initiate password recovery.');
      return;
    }
    if (!recoveryEmail.trim()) {
      setErrorMsg('Enter your registered institutional email address.');
      return;
    }

    setIsSubmitting(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const receipt = await unifiedApiClient.requestPasswordRecovery({
        tenantId: resolvedTenantId,
        applicationInstanceId: resolvedInstanceId,
        email: recoveryEmail.trim().toLowerCase(),
        preferredChannel: recoveryChannel
      });
      if (receipt.challengeId) {
        setRecoveryChallengeId(receipt.challengeId);
      }
      setSuccessMsg(
        receipt.message ||
          'If an active account matches that address in this school instance, a recovery verification code has been dispatched.'
      );
    } catch (err) {
      const candidate = err as { error?: string; message?: string };
      setErrorMsg(candidate?.error || candidate?.message || 'Unable to start password recovery.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCompletePasswordRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedTenantId = resolveTenantId();
    const resolvedInstanceId = resolveInstanceId();
    if (!resolvedTenantId || !resolvedInstanceId || !recoveryChallengeId) {
      setErrorMsg('Request a password recovery challenge first.');
      return;
    }
    if (newRecoveryPassword.length < 12) {
      setErrorMsg('New password must be at least 12 characters long.');
      return;
    }
    setIsSubmitting(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await unifiedApiClient.completePasswordRecovery({
        tenantId: resolvedTenantId,
        applicationInstanceId: resolvedInstanceId,
        email: recoveryEmail.trim().toLowerCase(),
        challengeId: recoveryChallengeId,
        code: recoveryCode.trim(),
        newPassword: newRecoveryPassword
      });
      setRecoveryChallengeId(null);
      setRecoveryCode('');
      setNewRecoveryPassword('');
      setSuccessMsg('Password updated and previous sessions revoked. Sign in with your new password.');
      setMode('signin');
    } catch (err) {
      const candidate = err as { error?: string; message?: string };
      setErrorMsg(candidate?.error || candidate?.message || 'Password recovery verification failed.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fadeIn">
      <div className="bg-slate-900 border border-slate-700/80 rounded-2xl w-full max-w-xl overflow-hidden shadow-2xl flex flex-col text-slate-100 max-h-[92vh]">
        {/* Modal Header */}
        <div className="px-6 py-5 bg-gradient-to-r from-slate-900 via-slate-800 to-slate-900 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-900/60 border border-purple-500/40 flex items-center justify-center text-purple-300 shadow-md">
              <ShieldCheck className="w-5 h-5 text-purple-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-white tracking-tight">Institutional Auth &amp; IAM Portal</h3>
                <span className="text-[10px] uppercase font-bold tracking-widest px-2 py-0.5 rounded bg-purple-950/80 text-purple-300 border border-purple-800/60">
                  School Instance
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Email, Google Workspace SSO, Phone OTP Verification &amp; Password Recovery
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation Tabs (Strictly server-verified authentication methods only) */}
        <div className="flex border-b border-slate-800 bg-slate-950/60 px-4 pt-2 gap-1 overflow-x-auto">
          <button
            type="button"
            onClick={() => { setMode('signin'); setErrorMsg(null); }}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t-lg transition-all border-b-2 ${
              mode === 'signin'
                ? 'text-purple-300 border-purple-500 bg-slate-900'
                : 'text-slate-400 border-transparent hover:text-slate-200'
            }`}
          >
            <Mail className="w-3.5 h-3.5" />
            Email Login
          </button>

          <button
            type="button"
            onClick={() => { setMode('google_sso'); setErrorMsg(null); }}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t-lg transition-all border-b-2 ${
              mode === 'google_sso'
                ? 'text-sky-300 border-sky-500 bg-slate-900'
                : 'text-slate-400 border-transparent hover:text-slate-200'
            }`}
          >
            <Globe className="w-3.5 h-3.5 text-sky-400" />
            Google SSO
          </button>

          <button
            type="button"
            onClick={() => { setMode('phone_verify'); setErrorMsg(null); }}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t-lg transition-all border-b-2 ${
              mode === 'phone_verify' || mode === 'mfa_challenge'
                ? 'text-emerald-300 border-emerald-500 bg-slate-900'
                : 'text-slate-400 border-transparent hover:text-slate-200'
            }`}
          >
            <Smartphone className="w-3.5 h-3.5 text-emerald-400" />
            Phone Verification
          </button>

          <button
            type="button"
            onClick={() => { setMode('forgot_password'); setErrorMsg(null); }}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-t-lg transition-all border-b-2 ${
              mode === 'forgot_password'
                ? 'text-amber-300 border-amber-500 bg-slate-900'
                : 'text-slate-400 border-transparent hover:text-slate-200'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5 text-amber-400" />
            Recovery
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-6 overflow-y-auto space-y-5">
          {/* Status Banners */}
          {errorMsg && (
            <div role="alert" className="p-3.5 bg-rose-950/60 border border-rose-800/80 rounded-xl text-xs text-rose-200 flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {successMsg && (
            <div className="p-3.5 bg-emerald-950/60 border border-emerald-800/80 rounded-xl text-xs text-emerald-200 flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <span>{successMsg}</span>
            </div>
          )}

          {/* Current Auth Status Badge */}
          <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-3 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center font-bold text-sm text-purple-300">
                {currentAccount.avatar || 'FA'}
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-white">{currentAccount.fullName}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-purple-950/80 text-purple-300 border border-purple-800/50">
                    {currentAccount.primaryRole === 'principal_admin' ? 'Principal Admin' : currentAccount.primaryRole}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-[11px] text-slate-400 mt-0.5">
                  <span className="flex items-center gap-1">
                    <Mail className="w-3 h-3 text-slate-500" />
                    {currentAccount.isEmailVerified ? (
                      <span className="text-emerald-400">Email Verified</span>
                    ) : (
                      <span className="text-amber-400">Unverified</span>
                    )}
                  </span>
                  <span>•</span>
                  <span className="flex items-center gap-1">
                    <Smartphone className="w-3 h-3 text-slate-500" />
                    {currentAccount.isPhoneVerified ? (
                      <span className="text-emerald-400">{currentAccount.phone || 'Phone Verified'}</span>
                    ) : (
                      <span className="text-rose-400">No Phone Linked</span>
                    )}
                  </span>
                  <span>•</span>
                  <span className="flex items-center gap-1">
                    <Globe className="w-3 h-3 text-slate-500" />
                    {currentAccount.isGoogleLinked ? (
                      <span className="text-sky-400">Google SSO Active</span>
                    ) : (
                      <span className="text-slate-500">Not Linked</span>
                    )}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* 1. EMAIL SIGN IN */}
          {mode === 'signin' && (
            <form onSubmit={e => void handleEmailSignIn(e)} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  School Tenant ID
                </label>
                <input
                  type="text"
                  required
                  value={tenantIdInput}
                  onChange={e => setTenantIdInput(e.target.value)}
                  placeholder="Enter your school tenant UUID"
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Institutional Email Address
                </label>
                <div className="relative">
                  <Mail className="w-4 h-4 text-slate-500 absolute left-3 top-3" />
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder="e.g. principal@yourschool.edu.ng"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl pl-9 pr-4 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500"
                  />
                </div>
                <div className="flex items-center justify-between mt-1 text-[11px] text-slate-400">
                  <span>Independent authentication for this school instance only</span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Account Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-500 absolute left-3 top-3" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="Enter account password"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl pl-9 pr-10 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-3 text-slate-400 hover:text-slate-200"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-end text-xs pt-1">
                <button
                  type="button"
                  onClick={() => setMode('forgot_password')}
                  className="text-purple-400 hover:text-purple-300"
                >
                  Forgot Password?
                </button>
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white text-xs font-bold transition-all shadow-lg shadow-purple-950/40 flex items-center justify-center gap-2 cursor-pointer"
              >
                {isSubmitting ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>Authenticating Credentials...</span>
                  </>
                ) : (
                  <>
                    <span>Sign In to School Account</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>

              <div className="relative py-2">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-slate-800"></div>
                </div>
                <div className="relative flex justify-center text-[10px] uppercase">
                  <span className="bg-slate-900 px-2 text-slate-500 font-semibold">Or Authenticate With</span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setMode('google_sso')}
                  className="flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-slate-950 border border-slate-800 hover:border-slate-700 text-slate-200 text-xs font-medium transition-colors"
                >
                  <Globe className="w-4 h-4 text-sky-400" />
                  <span>Google SSO</span>
                </button>

                <button
                  type="button"
                  onClick={() => setMode('phone_verify')}
                  className="flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-slate-950 border border-slate-800 hover:border-slate-700 text-slate-200 text-xs font-medium transition-colors"
                >
                  <Smartphone className="w-4 h-4 text-emerald-400" />
                  <span>Phone OTP</span>
                </button>
              </div>
            </form>
          )}

          {/* 2. GOOGLE SINGLE SIGN-ON (SSO) */}
          {mode === 'google_sso' && (
            <div className="space-y-4">
              <div className="text-center p-4 bg-slate-950/80 border border-slate-800 rounded-xl space-y-2">
                <div className="w-12 h-12 rounded-full bg-white/10 border border-white/20 flex items-center justify-center mx-auto text-sky-400">
                  <Globe className="w-6 h-6" />
                </div>
                <h4 className="text-sm font-bold text-white">Google Workspace Single Sign-On</h4>
                <p className="text-xs text-slate-400 max-w-sm mx-auto">
                  Redirects to Google OIDC to verify your explicitly linked school account using PKCE.
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  School Tenant ID
                </label>
                <input
                  type="text"
                  value={tenantIdInput}
                  onChange={e => setTenantIdInput(e.target.value)}
                  placeholder="Enter your school tenant UUID"
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500"
                />
              </div>

              <button
                type="button"
                onClick={() => void handleGoogleSignIn()}
                disabled={googleAuthLoading}
                className="w-full py-2.5 px-4 rounded-xl bg-white hover:bg-slate-100 text-slate-900 text-xs font-bold transition-all shadow-lg flex items-center justify-center gap-2.5 cursor-pointer mt-2"
              >
                {googleAuthLoading ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin text-slate-900" />
                    <span>Starting Google Workspace OIDC...</span>
                  </>
                ) : (
                  <>
                    <svg className="w-4 h-4" viewBox="0 0 24 24">
                      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
                      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                      <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z" />
                      <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" />
                    </svg>
                    <span>Continue with Google Workspace</span>
                  </>
                )}
              </button>
            </div>
          )}

          {/* 3. PHONE NUMBER VERIFICATION */}
          {(mode === 'phone_verify' || mode === 'mfa_challenge') && (
            <div className="space-y-4">
              <div className="p-4 bg-emerald-950/40 border border-emerald-800/60 rounded-xl space-y-1.5">
                <div className="flex items-center gap-2">
                  <Smartphone className="w-5 h-5 text-emerald-400" />
                  <h4 className="text-xs font-bold text-white">
                    {mode === 'mfa_challenge' ? 'Two-Factor Authentication Challenge' : 'Mobile Phone Number Verification & MFA'}
                  </h4>
                </div>
                <p className="text-[11px] text-emerald-200/80">
                  {mfaReason || 'Mandatory for Office of Principal, Examination Officers, and staff holding administrative broadsheet access.'}
                </p>
              </div>

              {!otpSent ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        School Tenant ID
                      </label>
                      <input
                        type="text"
                        value={tenantIdInput}
                        onChange={e => setTenantIdInput(e.target.value)}
                        placeholder="School tenant UUID"
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        Delivery Channel
                      </label>
                      <select
                        value={otpChannel}
                        onChange={e => setOtpChannel(e.target.value as 'sms' | 'whatsapp')}
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-emerald-500"
                      >
                        <option value="sms">SMS</option>
                        <option value="whatsapp">WhatsApp</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Enter Official Mobile Number
                    </label>
                    <div className="flex gap-2">
                      <select
                        value={countryCode}
                        onChange={e => setCountryCode(e.target.value)}
                        className="bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-emerald-500"
                      >
                        <option value="+234">Nigeria (+234)</option>
                        <option value="+1">USA (+1)</option>
                        <option value="+44">UK (+44)</option>
                        <option value="+233">Ghana (+233)</option>
                        <option value="+254">Kenya (+254)</option>
                        <option value="+27">South Africa (+27)</option>
                      </select>
                      <input
                        type="tel"
                        value={phoneNumber}
                        onChange={e => setPhoneNumber(e.target.value)}
                        placeholder="803 111 2233"
                        className="flex-1 bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500"
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => void handleSendPhoneOtp()}
                    className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-bold transition-all shadow-lg shadow-emerald-950/40 flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Smartphone className="w-4 h-4" />
                    <span>{isSubmitting ? 'Dispatching OTP…' : `Send 6-Digit ${otpChannel.toUpperCase()} Verification Code`}</span>
                  </button>
                </div>
              ) : (
                <form onSubmit={e => void handleVerifyPhoneOtp(e)} className="space-y-3">
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-xs font-semibold text-slate-300">
                        Enter 6-Digit Verification Code ({otpChannel.toUpperCase()})
                      </label>
                      <span className="text-[11px] text-emerald-400 font-mono">
                        Sent to {maskedRecipient || `${countryCode} ${phoneNumber}`}
                      </span>
                    </div>
                    <div className="relative">
                      <KeyRound className="w-4 h-4 text-slate-500 absolute left-3 top-3" />
                      <input
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        required
                        value={otpCode}
                        onChange={e => setOtpCode(e.target.value.replace(/\D/g, ''))}
                        placeholder="Enter 6-digit code"
                        className="w-full bg-slate-950 border border-emerald-500/80 rounded-xl pl-9 pr-4 py-2.5 text-sm text-white font-mono tracking-widest placeholder-slate-600 focus:outline-none focus:ring-1 focus:ring-emerald-500 text-center"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span>Didn&apos;t receive code?</span>
                    {resendTimer > 0 ? (
                      <span className="text-slate-500 text-[11px]">Resend in {resendTimer}s</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleSendPhoneOtp()}
                        className="text-emerald-400 hover:text-emerald-300 font-semibold"
                      >
                        Resend Code
                      </button>
                    )}
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs font-bold transition-all shadow-lg shadow-emerald-950/40 flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isSubmitting ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>Validating OTP Code...</span>
                      </>
                    ) : (
                      <>
                        <Check className="w-4 h-4" />
                        <span>Verify Mobile Phone &amp; Grant Access</span>
                      </>
                    )}
                  </button>
                </form>
              )}
            </div>
          )}

          {/* 4. FORGOT PASSWORD (REAL SIRAT RECOVERY FLOW) */}
          {mode === 'forgot_password' && (
            <div className="space-y-4">
              <div className="p-4 bg-slate-950/80 border border-slate-800 rounded-xl space-y-2 text-center">
                <Mail className="w-8 h-8 text-purple-400 mx-auto" />
                <h4 className="text-xs font-bold text-white">Reset Account Password</h4>
                <p className="text-xs text-slate-400">
                  Enter your school details and registered email to receive a server-issued recovery code.
                </p>
              </div>

              {!recoveryChallengeId ? (
                <form onSubmit={e => void handleRequestPasswordRecovery(e)} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        School Tenant ID
                      </label>
                      <input
                        type="text"
                        required
                        value={tenantIdInput}
                        onChange={e => setTenantIdInput(e.target.value)}
                        placeholder="School tenant UUID"
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-purple-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        School Instance ID
                      </label>
                      <input
                        type="text"
                        required
                        value={applicationInstanceIdInput}
                        onChange={e => setApplicationInstanceIdInput(e.target.value)}
                        placeholder="School application instance UUID"
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-purple-500"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        Registered Email Address
                      </label>
                      <input
                        type="email"
                        required
                        value={recoveryEmail}
                        onChange={e => setRecoveryEmail(e.target.value)}
                        placeholder="principal@yourschool.edu.ng"
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-xs text-white focus:outline-none focus:border-purple-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        Channel
                      </label>
                      <select
                        value={recoveryChannel}
                        onChange={e => setRecoveryChannel(e.target.value as 'email' | 'sms' | 'whatsapp')}
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-purple-500"
                      >
                        <option value="email">Email</option>
                        <option value="sms">SMS</option>
                        <option value="whatsapp">WhatsApp</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setMode('signin')}
                      className="flex-1 py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold"
                    >
                      Back to Sign In
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="flex-1 py-2 px-3 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold disabled:opacity-60"
                    >
                      {isSubmitting ? 'Dispatching...' : 'Send Recovery Code'}
                    </button>
                  </div>
                </form>
              ) : (
                <form onSubmit={e => void handleCompletePasswordRecovery(e)} className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      6-Digit Recovery Code
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      required
                      value={recoveryCode}
                      onChange={e => setRecoveryCode(e.target.value.replace(/\D/g, ''))}
                      placeholder="Enter 6-digit code"
                      className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-xs font-mono text-white focus:outline-none focus:border-purple-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      New Password (12+ characters)
                    </label>
                    <input
                      type="password"
                      required
                      minLength={12}
                      value={newRecoveryPassword}
                      onChange={e => setNewRecoveryPassword(e.target.value)}
                      placeholder="Enter a strong new password"
                      className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-xs text-white focus:outline-none focus:border-purple-500"
                    />
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setRecoveryChallengeId(null)}
                      className="flex-1 py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold"
                    >
                      Start Over
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="flex-1 py-2 px-3 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold disabled:opacity-60"
                    >
                      {isSubmitting ? 'Updating Password...' : 'Reset Password'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="px-6 py-3 bg-slate-950 border-t border-slate-800 space-y-2 text-[11px] text-slate-400">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Building2 className="w-3.5 h-3.5 text-purple-400" />
              <span>School Instance Auth • Server-Enforced Session Layer</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-slate-500">Zero-Trust Verified</span>
            </div>
          </div>
          {legalDocs.length > 0 && (
            <AuthPageLegalLinksBar
              domain="platform"
              documents={legalDocs}
              contextLabel="Curriculum Server Platform Legal & Privacy Notices"
              tone="dark"
            />
          )}
        </div>
      </div>
    </div>
  );
};
