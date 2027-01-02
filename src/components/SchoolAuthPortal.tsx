import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Building2,
  CheckCircle2,
  GraduationCap,
  KeyRound,
  Lock,
  Mail,
  MessageSquare,
  Shield,
  ShieldAlert,
  Smartphone,
  UserCheck,
  UserPlus,
  Users
} from 'lucide-react';
import type {
  PublicSchoolAuthPortalConfig,
  SiratAuthMethod
} from '../../packages/shared-types/src/schoolInstanceAuthTemplate';
import { unifiedApiClient } from '../services/unifiedApiClient';
import type { LegalDocumentRecord } from '../../packages/shared-types/src/legalPrivacyConsent';
import { legalPrivacyClient } from '../services/legalPrivacyClient';
import { AuthPageLegalLinksBar } from './LegalDocumentViewerModal';

export type SchoolAuthPortalScreen =
  | 'school_login'
  | 'google_sso_login'
  | 'email_password_login'
  | 'phone_otp_login'
  | 'email_otp_login'
  | 'whatsapp_otp_login'
  | 'account_registration'
  | 'invitation_acceptance'
  | 'account_activation'
  | 'password_recovery'
  | 'mfa_verification'
  | 'parent_guardian_access'
  | 'student_access'
  | 'staff_access'
  | 'session_expired'
  | 'access_denied';

export interface SchoolAuthPortalProps {
  config: PublicSchoolAuthPortalConfig;
  initialScreen?: SchoolAuthPortalScreen;
  invitationToken?: string;
  activationToken?: string;
  accessDeniedReason?: string;
  onAuthenticated?: (result: {
    sessionId?: string;
    role?: string;
    email?: string;
    applicationInstanceId: string;
  }) => void;
}

const INPUT_CLASS =
  'w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder-slate-400 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/15';

export const SchoolAuthPortal: React.FC<SchoolAuthPortalProps> = ({
  config,
  initialScreen = 'school_login',
  invitationToken: initialInvitationToken = '',
  activationToken: initialActivationToken = '',
  accessDeniedReason,
  onAuthenticated
}) => {
  const [screen, setScreen] = useState<SchoolAuthPortalScreen>(initialScreen);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [registrationRole, setRegistrationRole] = useState<'parent' | 'student'>('parent');
  const [invitationToken, setInvitationToken] = useState(initialInvitationToken);
  const [activationToken, setActivationToken] = useState(initialActivationToken);
  const [otpChallengeId, setOtpChallengeId] = useState<string | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [otpMaskedDest, setOtpMaskedDest] = useState('');
  const [otpCooldown, setOtpCooldown] = useState(0);
  const [mfaChallengeId, setMfaChallengeId] = useState('');
  const [mfaChallengeToken, setMfaChallengeToken] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [recoveryChallengeId, setRecoveryChallengeId] = useState<string | null>(null);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [schoolAuthLegalDocs, setSchoolAuthLegalDocs] = useState<LegalDocumentRecord[]>([]);

  useEffect(() => {
    let active = true;
    const schoolLookupId = config.tenantId || config.applicationInstanceId;
    if (!schoolLookupId) return;
    void legalPrivacyClient
      .listPublicSchoolAuthDocuments({
        schoolId: schoolLookupId
      })
      .then(res => {
        if (active) setSchoolAuthLegalDocs(res.documents);
      })
      .catch(() => {
        // Fallback branding links remain visible if school legal package is not yet published
      });
    return () => {
      active = false;
    };
  }, [config.tenantId, config.applicationInstanceId]);

  useEffect(() => {
    setScreen(initialScreen);
    setError('');
    setStatusMessage('');
    if (initialScreen === 'session_expired') {
      unifiedApiClient.clearSchoolFlowToken();
    }
  }, [initialScreen]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    if (!code || !state) return;

    const redirectUri = `${window.location.origin}${window.location.pathname}`;
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('code');
    cleanUrl.searchParams.delete('state');
    cleanUrl.searchParams.delete('scope');
    cleanUrl.searchParams.delete('authuser');
    cleanUrl.searchParams.delete('prompt');
    window.history.replaceState({}, '', cleanUrl);

    setLoading(true);
    setError('');
    unifiedApiClient
      .completeInstanceGoogleSso({
        tenantId: config.tenantId,
        applicationInstanceId: config.applicationInstanceId,
        state,
        code,
        redirectUri
      })
      .then(session => {
        setStatusMessage(`Signed into ${config.branding.schoolName} with Google SSO.`);
        onAuthenticated?.({
          sessionId: session.sessionId,
          role: session.role,
          email: session.email,
          applicationInstanceId: session.applicationInstanceId
        });
      })
      .catch(err => {
        setError(
          (err as { error?: string; message?: string })?.error ||
            'Google SSO sign-in could not be completed for this school instance.'
        );
      })
      .finally(() => setLoading(false));
  }, [config.tenantId, config.applicationInstanceId, config.branding.schoolName, onAuthenticated]);

  useEffect(() => {
    if (otpCooldown <= 0) return;
    const timer = setInterval(() => setOtpCooldown(prev => Math.max(0, prev - 1)), 1000);
    return () => clearInterval(timer);
  }, [otpCooldown]);

  const hasMethod = (method: SiratAuthMethod): boolean =>
    config.enabledMethods.includes(method);

  const primaryColor = config.branding.primaryColor || '#1e3a8a';
  const accentColor = config.branding.accentColor || '#0f766e';

  const switchScreen = (next: SchoolAuthPortalScreen) => {
    setError('');
    setStatusMessage('');
    setOtpChallengeId(null);
    setOtpCode('');
    setScreen(next);
  };

  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    setStatusMessage('');
    try {
      const response = await unifiedApiClient.loginSchoolAdministrator(
        config.tenantId,
        email.trim(),
        password,
        config.applicationInstanceId
      );
      if ('mfaRequired' in response && response.mfaRequired) {
        setMfaChallengeId(response.challengeId);
        setMfaChallengeToken(response.challengeToken);
        setScreen('mfa_verification');
        return;
      }
      setStatusMessage(`Signed into ${config.branding.schoolName}.`);
      onAuthenticated?.({
        role: 'user' in response ? response.user?.role : undefined,
        email: 'user' in response ? response.user?.email || email.trim() : email.trim(),
        applicationInstanceId: config.applicationInstanceId
      });
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'Authentication failed. Check your credentials for this school.');
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleSsoStart = async () => {
    setLoading(true);
    setError('');
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const pathname = typeof window !== 'undefined' ? window.location.pathname : '/auth/google/callback';
      const redirectUri = `${origin}${pathname}`;
      const started = await unifiedApiClient.startInstanceGoogleSso({
        tenantId: config.tenantId,
        applicationInstanceId: config.applicationInstanceId,
        redirectUri,
        intent: 'login'
      });
      if (typeof window !== 'undefined' && started.authorizationUrl) {
        window.location.assign(started.authorizationUrl);
      } else {
        setStatusMessage('Google OIDC authorization request prepared.');
      }
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'Unable to start Google SSO for this school instance.');
    } finally {
      setLoading(false);
    }
  };

  const handleRequestOtp = async (channel: 'sms' | 'email' | 'whatsapp', e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    setStatusMessage('');
    try {
      const receipt = await unifiedApiClient.requestSchoolOtp({
        tenantId: config.tenantId,
        applicationId: 'app_curriculum_flow',
        applicationInstanceId: config.applicationInstanceId,
        email: channel === 'email' ? email.trim() : email.trim() || undefined,
        phone: channel !== 'email' ? phone.trim() : undefined,
        preferredChannel: channel,
        purpose: 'login_otp'
      });
      setOtpChallengeId(receipt.challengeId);
      setOtpMaskedDest(receipt.maskedDestination || (channel === 'email' ? email : phone));
      setOtpCooldown(45);
      setStatusMessage(`A 6-digit verification code was sent via CMAG (${channel.toUpperCase()}).`);
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || `Unable to send ${channel.toUpperCase()} OTP.`);
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (channel: 'sms' | 'email' | 'whatsapp', e: React.FormEvent) => {
    e.preventDefault();
    if (!otpChallengeId) return;
    setLoading(true);
    setError('');
    try {
      const verified = await unifiedApiClient.verifySchoolOtp({
        tenantId: config.tenantId,
        applicationId: 'app_curriculum_flow',
        applicationInstanceId: config.applicationInstanceId,
        challengeId: otpChallengeId,
        email: channel === 'email' ? email.trim() : email.trim() || undefined,
        phone: channel !== 'email' ? phone.trim() : undefined,
        purpose: 'login_otp',
        code: otpCode.trim(),
        issueSession: true
      });
      setStatusMessage(`Verified via CMAG ${channel.toUpperCase()} OTP.`);
      onAuthenticated?.({
        role: verified.user?.role || undefined,
        email: verified.user?.email || verified.email || email.trim() || undefined,
        applicationInstanceId: config.applicationInstanceId
      });
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'OTP code is invalid or expired.');
    } finally {
      setLoading(false);
    }
  };

  const handleMfaVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const verified = await unifiedApiClient.verifySchoolMfaLogin({
        tenantId: config.tenantId,
        applicationInstanceId: config.applicationInstanceId,
        challengeId: mfaChallengeId,
        challengeToken: mfaChallengeToken,
        code: mfaCode.trim()
      });
      setStatusMessage('MFA verification succeeded.');
      onAuthenticated?.({
        role: verified.user?.role,
        email: verified.user?.email || email.trim() || undefined,
        applicationInstanceId: config.applicationInstanceId
      });
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'MFA code could not be verified.');
    } finally {
      setLoading(false);
    }
  };

  const handleSelfRegistration = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await unifiedApiClient.selfRegisterSchoolUser({
        tenantId: config.tenantId,
        applicationInstanceId: config.applicationInstanceId,
        fullName: fullName.trim(),
        email: email.trim(),
        password,
        requestedRole: registrationRole,
        dateOfBirth: registrationRole === 'student' ? dateOfBirth : undefined
      });
      setStatusMessage(
        `Registration submitted for ${res.role} role (status: ${res.membershipStatus}). Complete school verification before signing in.`
      );
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'Registration could not be completed.');
    } finally {
      setLoading(false);
    }
  };

  const handleAcceptInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      await unifiedApiClient.acceptMemberInvitation(
        invitationToken.trim(),
        password,
        config.applicationInstanceId
      );
      setStatusMessage('Invitation accepted and school membership activated. You can now sign in.');
      setScreen('email_password_login');
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'Invitation token is invalid, expired, or revoked.');
    } finally {
      setLoading(false);
    }
  };

  const handleAccountActivation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      await unifiedApiClient.activateSchoolAdministrator(activationToken.trim(), password);
      setStatusMessage('School account activated successfully. Sign in to establish your school session.');
      setScreen('email_password_login');
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'Activation token could not be verified.');
    } finally {
      setLoading(false);
    }
  };

  const handleRecoveryRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const res = await unifiedApiClient.requestPasswordRecovery({
        tenantId: config.tenantId,
        applicationInstanceId: config.applicationInstanceId,
        email: email.trim(),
        preferredChannel: 'email'
      });
      setStatusMessage(res.message);
      if (res.challengeId) setRecoveryChallengeId(res.challengeId);
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'Unable to initiate password recovery.');
    } finally {
      setLoading(false);
    }
  };

  const handleRecoveryComplete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recoveryChallengeId) return;
    setLoading(true);
    setError('');
    try {
      const res = await unifiedApiClient.completePasswordRecovery({
        tenantId: config.tenantId,
        applicationInstanceId: config.applicationInstanceId,
        email: email.trim(),
        challengeId: recoveryChallengeId,
        code: recoveryCode.trim(),
        newPassword
      });
      setStatusMessage(`Password updated (${res.sessionsRevoked} prior school session(s) invalidated). Sign in with your new password.`);
      setRecoveryChallengeId(null);
      setScreen('email_password_login');
    } catch (err) {
      setError((err as { error?: string; message?: string })?.error || 'Password recovery failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Top School Identity Header */}
      <header className="bg-white border-b border-slate-200 px-4 sm:px-8 py-4">
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            {config.branding.logoUrl ? (
              <img
                src={config.branding.logoUrl}
                alt={`${config.branding.schoolName} crest`}
                className="w-10 h-10 rounded-lg object-cover border border-slate-200"
              />
            ) : (
              <div
                className="w-10 h-10 rounded-lg flex items-center justify-center text-white font-semibold text-sm"
                style={{ backgroundColor: primaryColor }}
              >
                <Building2 className="w-5 h-5" />
              </div>
            )}
            <div>
              <h1 className="text-base sm:text-lg font-semibold text-slate-900 leading-tight">
                {config.branding.schoolName}
              </h1>
              <p className="text-xs text-slate-500 font-mono">
                {config.branding.customDomain || `Instance ${config.applicationInstanceId.slice(0, 8)}`}
              </p>
            </div>
          </div>

          <div className="text-right text-xs text-slate-500">
            <div className="font-medium text-slate-700">Independent School Authentication</div>
            <div>Login Policy: {config.loginPolicy.replace(/_/g, ' ')}</div>
          </div>
        </div>
      </header>

      {/* Main Centered Auth Workspace */}
      <main className="flex-1 flex items-start justify-center px-4 py-8 sm:py-12">
        <div className="w-full max-w-2xl space-y-5">
          {/* Mandatory Independent School Instance Notice */}
          <div
            role="note"
            className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-700 flex items-start gap-3"
          >
            <Shield className="w-4 h-4 shrink-0 mt-0.5" style={{ color: accentColor }} />
            <div className="space-y-1">
              <p className="font-medium text-slate-900">{config.independentAuthNotice}</p>
              <p className="text-slate-600">{config.centralIamBridgeNotice}</p>
            </div>
          </div>

          {/* Primary Auth Card */}
          <section className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8 shadow-sm">
            {screen !== 'school_login' && (
              <button
                type="button"
                onClick={() => switchScreen('school_login')}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 mb-5"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                All sign-in options for {config.branding.schoolName}
              </button>
            )}

            {error && (
              <div role="alert" className="mb-5 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
                {error}
              </div>
            )}

            {statusMessage && (
              <div role="status" className="mb-5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{statusMessage}</span>
              </div>
            )}

            {/* SCREEN 1: SCHOOL LOGIN HUB */}
            {screen === 'school_login' && (
              <div className="space-y-6">
                <div>
                  <h2 className="text-xl font-semibold text-slate-900">
                    Sign in to {config.branding.schoolName}
                  </h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Choose an authentication method enabled by this school instance.
                  </p>
                </div>

                {/* Configured Authentication Methods */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {hasMethod('email_password') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('email_password_login')}
                      className="flex items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 text-left hover:border-slate-400 transition-colors"
                    >
                      <Lock className="w-4 h-4 text-slate-700 shrink-0" />
                      <div>
                        <div className="text-sm font-medium text-slate-900">Email &amp; Password</div>
                        <div className="text-xs text-slate-500">Standard school credentials</div>
                      </div>
                    </button>
                  )}

                  {config.googleSsoEnabled && hasMethod('google_sso') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('google_sso_login')}
                      className="flex items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 text-left hover:border-slate-400 transition-colors"
                    >
                      <UserCheck className="w-4 h-4 text-slate-700 shrink-0" />
                      <div>
                        <div className="text-sm font-medium text-slate-900">Google SSO</div>
                        <div className="text-xs text-slate-500">Explicitly linked Google account</div>
                      </div>
                    </button>
                  )}

                  {hasMethod('phone_otp') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('phone_otp_login')}
                      className="flex items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 text-left hover:border-slate-400 transition-colors"
                    >
                      <Smartphone className="w-4 h-4 text-slate-700 shrink-0" />
                      <div>
                        <div className="text-sm font-medium text-slate-900">Phone SMS OTP</div>
                        <div className="text-xs text-slate-500">One-time SMS via CMAG</div>
                      </div>
                    </button>
                  )}

                  {hasMethod('email_otp') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('email_otp_login')}
                      className="flex items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 text-left hover:border-slate-400 transition-colors"
                    >
                      <Mail className="w-4 h-4 text-slate-700 shrink-0" />
                      <div>
                        <div className="text-sm font-medium text-slate-900">Email OTP</div>
                        <div className="text-xs text-slate-500">One-time email code via CMAG</div>
                      </div>
                    </button>
                  )}

                  {hasMethod('whatsapp_otp') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('whatsapp_otp_login')}
                      className="flex items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 text-left hover:border-slate-400 transition-colors"
                    >
                      <MessageSquare className="w-4 h-4 text-slate-700 shrink-0" />
                      <div>
                        <div className="text-sm font-medium text-slate-900">WhatsApp OTP</div>
                        <div className="text-xs text-slate-500">Verified WhatsApp code via CMAG</div>
                      </div>
                    </button>
                  )}
                </div>

                {/* Role-Specific Entry Portals */}
                <div className="border-t border-slate-200 pt-5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-3">
                    Role-Specific Access Portals
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <button
                      type="button"
                      onClick={() => switchScreen('staff_access')}
                      className="rounded-lg border border-slate-200 px-3.5 py-3 text-left hover:bg-slate-50"
                    >
                      <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                        <Building2 className="w-4 h-4 text-slate-600" />
                        Staff &amp; Leadership
                      </div>
                      <p className="mt-1 text-xs text-slate-500">Proprietor, Principal, ICT, Teachers</p>
                    </button>

                    <button
                      type="button"
                      onClick={() => switchScreen('parent_guardian_access')}
                      className="rounded-lg border border-slate-200 px-3.5 py-3 text-left hover:bg-slate-50"
                    >
                      <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                        <Users className="w-4 h-4 text-slate-600" />
                        Parent / Guardian
                      </div>
                      <p className="mt-1 text-xs text-slate-500">Verified wards in this school only</p>
                    </button>

                    <button
                      type="button"
                      onClick={() => switchScreen('student_access')}
                      className="rounded-lg border border-slate-200 px-3.5 py-3 text-left hover:bg-slate-50"
                    >
                      <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                        <GraduationCap className="w-4 h-4 text-slate-600" />
                        Student Portal
                      </div>
                      <p className="mt-1 text-xs text-slate-500">Age policy: {config.studentMinSelfLoginAge}+ self-login</p>
                    </button>
                  </div>
                </div>

                {/* Enrollment, Activation & Recovery Actions */}
                <div className="border-t border-slate-200 pt-4 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="flex flex-wrap gap-4">
                    <button
                      type="button"
                      onClick={() => switchScreen('invitation_acceptance')}
                      className="font-medium text-slate-700 hover:text-slate-900 underline underline-offset-4"
                    >
                      Accept School Invitation
                    </button>
                    <button
                      type="button"
                      onClick={() => switchScreen('account_activation')}
                      className="font-medium text-slate-700 hover:text-slate-900 underline underline-offset-4"
                    >
                      Activate Admin Account
                    </button>
                    {config.registrationPolicy === 'approved_self_registration' && (
                      <button
                        type="button"
                        onClick={() => switchScreen('account_registration')}
                        className="font-medium underline underline-offset-4"
                        style={{ color: primaryColor }}
                      >
                        Register New Account
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => switchScreen('password_recovery')}
                    className="font-medium text-slate-600 hover:text-slate-900"
                  >
                    Recover Password
                  </button>
                </div>
              </div>
            )}

            {/* SCREEN 2: GOOGLE SSO LOGIN */}
            {screen === 'google_sso_login' && (
              <div className="space-y-5">
                <div>
                  <h2 className="text-xl font-semibold text-slate-900">Google SSO Sign-In</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Sign in using your explicitly linked Google account for {config.branding.schoolName}.
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700 space-y-1">
                  <p className="font-medium text-slate-900">Explicit Account Linking Enforced</p>
                  <p>
                    Google SSO authenticates your identity via OpenID Connect (PKCE + RS256). It does not
                    automatically grant school membership or administrative privileges unless your Google
                    account is explicitly linked to an active membership in this school instance.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={loading || !config.googleSsoEnabled || !hasMethod('google_sso')}
                  onClick={handleGoogleSsoStart}
                  className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                  style={{ backgroundColor: primaryColor }}
                >
                  {loading ? 'Redirecting to Google OIDC…' : `Continue with Google for ${config.branding.schoolName}`}
                </button>
              </div>
            )}

            {/* SCREEN 3: EMAIL & PASSWORD LOGIN */}
            {screen === 'email_password_login' && (
              <form onSubmit={handlePasswordLogin} className="space-y-4">
                <div>
                  <h2 className="text-xl font-semibold text-slate-900">Email &amp; Password Sign-In</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Enter your credentials for {config.branding.schoolName}.
                  </p>
                </div>
                <label className="block text-sm font-medium text-slate-700">
                  Email Address
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder="user@school.edu"
                    className={`${INPUT_CLASS} mt-1.5`}
                  />
                </label>
                <label className="block text-sm font-medium text-slate-700">
                  Password
                  <input
                    type="password"
                    required
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="Enter password"
                    className={`${INPUT_CLASS} mt-1.5`}
                  />
                </label>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => switchScreen('password_recovery')}
                    className="text-xs font-medium text-slate-600 hover:text-slate-900"
                  >
                    Forgot password?
                  </button>
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                  style={{ backgroundColor: primaryColor }}
                >
                  {loading ? 'Signing in…' : `Sign in to ${config.branding.schoolName}`}
                </button>
              </form>
            )}

            {/* SCREENS 4, 5, 6: PHONE SMS OTP, EMAIL OTP, WHATSAPP OTP */}
            {(screen === 'phone_otp_login' ||
              screen === 'email_otp_login' ||
              screen === 'whatsapp_otp_login') && (() => {
              const channel: 'sms' | 'email' | 'whatsapp' =
                screen === 'phone_otp_login'
                  ? 'sms'
                  : screen === 'whatsapp_otp_login'
                    ? 'whatsapp'
                    : 'email';
              const heading =
                channel === 'sms'
                  ? 'Phone SMS OTP Sign-In'
                  : channel === 'whatsapp'
                    ? 'WhatsApp OTP Sign-In'
                    : 'Email OTP Sign-In';
              return !otpChallengeId ? (
                <form onSubmit={e => handleRequestOtp(channel, e)} className="space-y-4">
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">{heading}</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Delivered via Central Messaging Gateway (CMAG) strictly scoped to {config.branding.schoolName}.
                    </p>
                  </div>
                  {channel === 'email' ? (
                    <label className="block text-sm font-medium text-slate-700">
                      Registered Email Address
                      <input
                        type="email"
                        required
                        value={email}
                        onChange={e => setEmail(e.target.value)}
                        placeholder="member@school.edu"
                        className={`${INPUT_CLASS} mt-1.5`}
                      />
                    </label>
                  ) : (
                    <>
                      <label className="block text-sm font-medium text-slate-700">
                        Registered Mobile Number (E.164)
                        <input
                          type="tel"
                          required
                          value={phone}
                          onChange={e => setPhone(e.target.value)}
                          placeholder="+2348012345678"
                          className={`${INPUT_CLASS} mt-1.5`}
                        />
                      </label>
                      <label className="block text-sm font-medium text-slate-700">
                        School Email (optional disambiguation)
                        <input
                          type="email"
                          value={email}
                          onChange={e => setEmail(e.target.value)}
                          placeholder="member@school.edu"
                          className={`${INPUT_CLASS} mt-1.5`}
                        />
                      </label>
                    </>
                  )}
                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                    style={{ backgroundColor: primaryColor }}
                  >
                    {loading ? 'Sending code…' : `Send 6-Digit ${channel.toUpperCase()} Code`}
                  </button>
                </form>
              ) : (
                <form onSubmit={e => handleVerifyOtp(channel, e)} className="space-y-4">
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">Verify {channel.toUpperCase()} Code</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Enter the 6-digit single-use code sent to <span className="font-mono text-slate-900">{otpMaskedDest}</span>.
                    </p>
                  </div>
                  <label className="block text-sm font-medium text-slate-700">
                    6-Digit Verification Code
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      minLength={6}
                      maxLength={6}
                      required
                      value={otpCode}
                      onChange={e => setOtpCode(e.target.value.replace(/\D/g, ''))}
                      placeholder="000000"
                      className={`${INPUT_CLASS} mt-1.5 font-mono tracking-widest text-center text-base`}
                    />
                  </label>
                  <div className="flex items-center justify-between text-xs text-slate-600">
                    <button
                      type="button"
                      onClick={() => {
                        setOtpChallengeId(null);
                        setOtpCode('');
                      }}
                      className="underline"
                    >
                      Change destination
                    </button>
                    {otpCooldown > 0 ? (
                      <span className="tabular-nums">Resend available in {otpCooldown}s</span>
                    ) : (
                      <button
                        type="button"
                        onClick={e => handleRequestOtp(channel, e)}
                        className="font-medium underline"
                        style={{ color: primaryColor }}
                      >
                        Resend code
                      </button>
                    )}
                  </div>
                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                    style={{ backgroundColor: primaryColor }}
                  >
                    {loading ? 'Verifying…' : 'Verify Code & Sign In'}
                  </button>
                </form>
              );
            })()}

            {/* SCREEN 7: ACCOUNT REGISTRATION (ONLY WHEN POLICY PERMITS) */}
            {screen === 'account_registration' && (
              config.registrationPolicy !== 'approved_self_registration' ? (
                <div className="space-y-4">
                  <h2 className="text-xl font-semibold text-slate-900">Registration Policy</h2>
                  <p className="text-sm text-slate-600">
                    Self-registration is disabled for {config.branding.schoolName} (policy:{' '}
                    <span className="font-medium text-slate-900">{config.registrationPolicy.replace(/_/g, ' ')}</span>).
                    Request an official invitation from your school administrator.
                  </p>
                  <button
                    type="button"
                    onClick={() => switchScreen('invitation_acceptance')}
                    className="rounded-lg px-4 py-2.5 text-sm font-semibold text-white"
                    style={{ backgroundColor: primaryColor }}
                  >
                    Accept an Existing Invitation
                  </button>
                </div>
              ) : (
                <form onSubmit={handleSelfRegistration} className="space-y-4">
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">Register for {config.branding.schoolName}</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Self-registration is limited to parent/guardian and eligible student accounts. Staff and administrators require an official invitation.
                    </p>
                  </div>
                  <label className="block text-sm font-medium text-slate-700">
                    Account Category
                    <select
                      value={registrationRole}
                      onChange={e => setRegistrationRole(e.target.value as 'parent' | 'student')}
                      className={`${INPUT_CLASS} mt-1.5`}
                    >
                      <option value="parent">Parent / Guardian</option>
                      <option value="student">Student (Age {config.studentMinSelfLoginAge}+)</option>
                    </select>
                  </label>
                  <label className="block text-sm font-medium text-slate-700">
                    Full Name
                    <input
                      type="text"
                      required
                      value={fullName}
                      onChange={e => setFullName(e.target.value)}
                      className={`${INPUT_CLASS} mt-1.5`}
                    />
                  </label>
                  <label className="block text-sm font-medium text-slate-700">
                    Email Address
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      className={`${INPUT_CLASS} mt-1.5`}
                    />
                  </label>
                  {registrationRole === 'student' && (
                    <label className="block text-sm font-medium text-slate-700">
                      Date of Birth
                      <input
                        type="date"
                        required
                        value={dateOfBirth}
                        onChange={e => setDateOfBirth(e.target.value)}
                        className={`${INPUT_CLASS} mt-1.5`}
                      />
                    </label>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="block text-sm font-medium text-slate-700">
                      Password (min 10 chars)
                      <input
                        type="password"
                        required
                        minLength={10}
                        value={password}
                        onChange={e => setPassword(e.target.value)}
                        className={`${INPUT_CLASS} mt-1.5`}
                      />
                    </label>
                    <label className="block text-sm font-medium text-slate-700">
                      Confirm Password
                      <input
                        type="password"
                        required
                        minLength={10}
                        value={confirmPassword}
                        onChange={e => setConfirmPassword(e.target.value)}
                        className={`${INPUT_CLASS} mt-1.5`}
                      />
                    </label>
                  </div>
                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                    style={{ backgroundColor: primaryColor }}
                  >
                    {loading ? 'Submitting registration…' : 'Submit School Registration'}
                  </button>
                </form>
              )
            )}

            {/* SCREEN 8: INVITATION ACCEPTANCE */}
            {screen === 'invitation_acceptance' && (
              <form onSubmit={handleAcceptInvitation} className="space-y-4">
                <div>
                  <h2 className="text-xl font-semibold text-slate-900">Accept School Invitation</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Complete enrollment into {config.branding.schoolName} using your single-use invitation token.
                  </p>
                </div>
                <label className="block text-sm font-medium text-slate-700">
                  Invitation Token
                  <input
                    type="text"
                    required
                    value={invitationToken}
                    onChange={e => setInvitationToken(e.target.value)}
                    placeholder="Paste single-use invitation token"
                    className={`${INPUT_CLASS} mt-1.5 font-mono`}
                  />
                </label>
                <label className="block text-sm font-medium text-slate-700">
                  Full Name
                  <input
                    type="text"
                    value={fullName}
                    onChange={e => setFullName(e.target.value)}
                    className={`${INPUT_CLASS} mt-1.5`}
                  />
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block text-sm font-medium text-slate-700">
                    Set Password
                    <input
                      type="password"
                      required
                      minLength={12}
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      className={`${INPUT_CLASS} mt-1.5`}
                    />
                  </label>
                  <label className="block text-sm font-medium text-slate-700">
                    Confirm Password
                    <input
                      type="password"
                      required
                      minLength={12}
                      value={confirmPassword}
                      onChange={e => setConfirmPassword(e.target.value)}
                      className={`${INPUT_CLASS} mt-1.5`}
                    />
                  </label>
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                  style={{ backgroundColor: primaryColor }}
                >
                  {loading ? 'Activating membership…' : 'Accept Invitation & Activate Membership'}
                </button>
              </form>
            )}

            {/* SCREEN 9: ACCOUNT ACTIVATION */}
            {screen === 'account_activation' && (
              <form onSubmit={handleAccountActivation} className="space-y-4">
                <div>
                  <h2 className="text-xl font-semibold text-slate-900">Activate School Account</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Activate your initial administrator or member account for {config.branding.schoolName}.
                  </p>
                </div>
                <label className="block text-sm font-medium text-slate-700">
                  Activation Token
                  <input
                    type="text"
                    required
                    value={activationToken}
                    onChange={e => setActivationToken(e.target.value)}
                    placeholder="Paste activation token"
                    className={`${INPUT_CLASS} mt-1.5 font-mono`}
                  />
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block text-sm font-medium text-slate-700">
                    Create Password
                    <input
                      type="password"
                      required
                      minLength={12}
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      className={`${INPUT_CLASS} mt-1.5`}
                    />
                  </label>
                  <label className="block text-sm font-medium text-slate-700">
                    Confirm Password
                    <input
                      type="password"
                      required
                      minLength={12}
                      value={confirmPassword}
                      onChange={e => setConfirmPassword(e.target.value)}
                      className={`${INPUT_CLASS} mt-1.5`}
                    />
                  </label>
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                  style={{ backgroundColor: primaryColor }}
                >
                  {loading ? 'Activating…' : 'Activate School Account'}
                </button>
              </form>
            )}

            {/* SCREEN 10: PASSWORD RECOVERY */}
            {screen === 'password_recovery' && (
              !recoveryChallengeId ? (
                <form onSubmit={handleRecoveryRequest} className="space-y-4">
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">Password Recovery</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Request a CMAG single-use recovery code for {config.branding.schoolName}. Changing your password invalidates existing sessions in this school.
                    </p>
                  </div>
                  <label className="block text-sm font-medium text-slate-700">
                    School Account Email
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      className={`${INPUT_CLASS} mt-1.5`}
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                    style={{ backgroundColor: primaryColor }}
                  >
                    {loading ? 'Dispatching recovery code…' : 'Send Recovery Verification Code'}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleRecoveryComplete} className="space-y-4">
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">Set New Password</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Enter the 6-digit recovery code and choose a new password (min 10 characters, mixed case &amp; digit).
                    </p>
                  </div>
                  <label className="block text-sm font-medium text-slate-700">
                    6-Digit Recovery Code
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      required
                      value={recoveryCode}
                      onChange={e => setRecoveryCode(e.target.value.replace(/\D/g, ''))}
                      className={`${INPUT_CLASS} mt-1.5 font-mono tracking-widest`}
                    />
                  </label>
                  <label className="block text-sm font-medium text-slate-700">
                    New Password
                    <input
                      type="password"
                      required
                      minLength={10}
                      value={newPassword}
                      onChange={e => setNewPassword(e.target.value)}
                      className={`${INPUT_CLASS} mt-1.5`}
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                    style={{ backgroundColor: primaryColor }}
                  >
                    {loading ? 'Updating password…' : 'Reset Password & Revoke Old Sessions'}
                  </button>
                </form>
              )
            )}

            {/* SCREEN 11: MFA VERIFICATION */}
            {screen === 'mfa_verification' && (
              <form onSubmit={handleMfaVerify} className="space-y-4">
                <div className="flex items-start gap-3">
                  <KeyRound className="w-5 h-5 mt-0.5 text-slate-700" />
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">Multi-Factor Verification</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Enter your 6-digit authenticator code to complete privileged sign-in for {config.branding.schoolName}.
                    </p>
                  </div>
                </div>
                <label className="block text-sm font-medium text-slate-700">
                  6-Digit MFA Code
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    value={mfaCode}
                    onChange={e => setMfaCode(e.target.value.replace(/\D/g, ''))}
                    className={`${INPUT_CLASS} mt-1.5 font-mono tracking-widest text-center text-base`}
                  />
                </label>
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white disabled:opacity-50"
                  style={{ backgroundColor: primaryColor }}
                >
                  {loading ? 'Verifying MFA…' : 'Verify & Establish School Session'}
                </button>
              </form>
            )}

            {/* SCREEN 12: PARENT / GUARDIAN ACCESS */}
            {screen === 'parent_guardian_access' && (
              <div className="space-y-5">
                <div>
                  <h2 className="text-xl font-semibold text-slate-900">Parent &amp; Guardian Access</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Access verified student records linked exclusively to your guardian account in {config.branding.schoolName}.
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700">
                  Parents with wards across multiple schools must sign in separately into each school instance. Your guardian session here exposes only your explicitly verified wards in {config.branding.schoolName}.
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {hasMethod('phone_otp') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('phone_otp_login')}
                      className="rounded-lg px-4 py-3 text-sm font-semibold text-white"
                      style={{ backgroundColor: primaryColor }}
                    >
                      Sign In with Phone SMS OTP
                    </button>
                  )}
                  {hasMethod('email_password') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('email_password_login')}
                      className="rounded-lg border border-slate-300 px-4 py-3 text-sm font-medium text-slate-800 hover:bg-slate-50"
                    >
                      Sign In with Email &amp; Password
                    </button>
                  )}
                  {hasMethod('whatsapp_otp') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('whatsapp_otp_login')}
                      className="rounded-lg border border-slate-300 px-4 py-3 text-sm font-medium text-slate-800 hover:bg-slate-50"
                    >
                      Sign In with WhatsApp OTP
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* SCREEN 13: STUDENT ACCESS */}
            {screen === 'student_access' && (
              <div className="space-y-5">
                <div>
                  <h2 className="text-xl font-semibold text-slate-900">Student Portal Access</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Sign in to your {config.branding.schoolName} student account.
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700">
                  Student self-login requires an active student enrollment and satisfies this school&apos;s minimum age policy ({config.studentMinSelfLoginAge}+ years). Younger students are managed via verified parent/guardian accounts.
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {hasMethod('email_password') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('email_password_login')}
                      className="rounded-lg px-4 py-3 text-sm font-semibold text-white"
                      style={{ backgroundColor: primaryColor }}
                    >
                      Student Email &amp; Password
                    </button>
                  )}
                  {hasMethod('email_otp') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('email_otp_login')}
                      className="rounded-lg border border-slate-300 px-4 py-3 text-sm font-medium text-slate-800 hover:bg-slate-50"
                    >
                      Student Email OTP
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* SCREEN 14: STAFF & LEADERSHIP ACCESS (+ CENTRAL IAM BOUNDARY) */}
            {screen === 'staff_access' && (
              <div className="space-y-5">
                <div>
                  <h2 className="text-xl font-semibold text-slate-900">Staff, Teachers &amp; School Leadership</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Dedicated sign-in for Proprietors, Principals, ICT Administrators, Teachers, and Support Staff at {config.branding.schoolName}.
                  </p>
                </div>
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900 space-y-1">
                  <p className="font-semibold">Central IAM Separation Rule</p>
                  <p>
                    Even if Curriculum Server Central IAM has verified your Proprietor, Principal, or ICT Administrator authority, you must still hold an active membership and sign in independently into {config.branding.schoolName}. Privileged roles require MFA ({config.loginPolicy.replace(/_/g, ' ')}).
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {hasMethod('email_password') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('email_password_login')}
                      className="rounded-lg px-4 py-3 text-sm font-semibold text-white"
                      style={{ backgroundColor: primaryColor }}
                    >
                      Staff Email &amp; Password
                    </button>
                  )}
                  {config.googleSsoEnabled && hasMethod('google_sso') && (
                    <button
                      type="button"
                      onClick={() => switchScreen('google_sso_login')}
                      className="rounded-lg border border-slate-300 px-4 py-3 text-sm font-medium text-slate-800 hover:bg-slate-50"
                    >
                      Staff Google SSO
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => switchScreen('invitation_acceptance')}
                    className="rounded-lg border border-slate-300 px-4 py-3 text-sm font-medium text-slate-800 hover:bg-slate-50 flex items-center justify-center gap-2"
                  >
                    <UserPlus className="w-4 h-4" />
                    Accept Staff Invitation
                  </button>
                </div>
              </div>
            )}

            {/* SCREEN 15A: SESSION EXPIRED */}
            {screen === 'session_expired' && (
              <div className="space-y-4">
                <div className="flex items-start gap-3">
                  <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">School Session Expired</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      Your authenticated session for {config.branding.schoolName} has expired or been revoked for security. Sign in again to continue.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => switchScreen('school_login')}
                  className="w-full rounded-lg px-4 py-3 text-sm font-semibold text-white"
                  style={{ backgroundColor: primaryColor }}
                >
                  Sign In Again to {config.branding.schoolName}
                </button>
              </div>
            )}

            {/* SCREEN 15B: ACCESS DENIED */}
            {screen === 'access_denied' && (
              <div className="space-y-4">
                <div className="flex items-start gap-3">
                  <ShieldAlert className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                  <div>
                    <h2 className="text-xl font-semibold text-slate-900">Access Denied</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      {accessDeniedReason ||
                        `Your account does not have an active membership or required permission in ${config.branding.schoolName}. Sessions from another school instance or Central IAM cannot be used here.`}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={() => switchScreen('school_login')}
                    className="rounded-lg px-4 py-2.5 text-sm font-semibold text-white"
                    style={{ backgroundColor: primaryColor }}
                  >
                    Return to School Sign-In
                  </button>
                  <button
                    type="button"
                    onClick={() => switchScreen('invitation_acceptance')}
                    className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Accept School Invitation
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      {/* School Contact, Terms & Privacy Footer */}
      <footer className="border-t border-slate-200 bg-white px-4 sm:px-8 py-4 text-xs text-slate-500">
        <div className="max-w-5xl mx-auto space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <span>{config.branding.schoolName}</span>
              {config.branding.supportEmail && <span>Support: {config.branding.supportEmail}</span>}
              {config.branding.supportPhone && <span>Tel: {config.branding.supportPhone}</span>}
            </div>
            <div className="flex items-center gap-4">
              {schoolAuthLegalDocs.length === 0 && config.branding.termsUrl && (
                <a href={config.branding.termsUrl} rel="noopener noreferrer" className="hover:text-slate-800 underline">
                  Terms of Use
                </a>
              )}
              {schoolAuthLegalDocs.length === 0 && config.branding.privacyUrl && (
                <a href={config.branding.privacyUrl} rel="noopener noreferrer" className="hover:text-slate-800 underline">
                  Privacy Policy
                </a>
              )}
              <span className="font-mono text-[11px] text-slate-400">
                SIRAT v{config.templateVersion}
              </span>
            </div>
          </div>
          {schoolAuthLegalDocs.length > 0 && (
            <AuthPageLegalLinksBar
              domain="school_instance"
              documents={schoolAuthLegalDocs}
              contextLabel={`${config.branding.schoolName} Institutional Legal & Data Privacy (Data Controller: ${config.branding.schoolName})`}
              tone="light"
              schoolId={config.tenantId}
            />
          )}
        </div>
      </footer>
    </div>
  );
};
