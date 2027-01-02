import React, { useEffect, useState } from 'react';
import {
  ShieldCheck,
  AlertTriangle,
  KeyRound,
  ArrowLeft,
  Loader2,
  Lock,
  ChevronDown,
  ChevronUp,
  CheckCircle2
} from 'lucide-react';
import {
  unifiedApiClient,
  type PlatformAdminAuthSessionResponse
} from '../../../../src/services/unifiedApiClient';
import type { LegalDocumentRecord } from '../../../../packages/shared-types/src/legalPrivacyConsent';
import { legalPrivacyClient } from '../../../../src/services/legalPrivacyClient';
import { AuthPageLegalLinksBar } from '../../../../src/components/LegalDocumentViewerModal';

export interface PlatformAdminLoginGateProps {
  initialErrorCode?: string | null;
  noticeMessage?: string | null;
  googleSsoConfigured?: boolean;
  returnTo: string;
  onAuthenticated: (session: PlatformAdminAuthSessionResponse) => void;
  onBackToHomepage: () => void;
}

const ERROR_MESSAGES: Record<string, { title: string; detail: string }> = {
  GOOGLE_AUTH_CANCELLED: {
    title: 'Google sign-in was cancelled',
    detail: 'You closed or declined the Google consent prompt before authentication finished. You can try again below.'
  },
  OIDC_TRANSACTION_EXPIRED: {
    title: 'Sign-in session expired',
    detail: 'Your Google sign-in request timed out before completion. Start a fresh sign-in to continue.'
  },
  OIDC_STATE_INVALID: {
    title: 'Invalid authentication state',
    detail: 'The sign-in callback could not be matched to an active server transaction. Start a new sign-in.'
  },
  OIDC_TRANSACTION_REPLAYED: {
    title: 'Authentication callback already used',
    detail: 'Each Google sign-in callback is single-use for security. Start a fresh sign-in below.'
  },
  OIDC_CSRF_MISMATCH: {
    title: 'Browser verification check failed',
    detail: 'The browser transaction cookie did not match the server sign-in request. Ensure cookies are enabled and try again.'
  },
  PLATFORM_ADMIN_UNAUTHORIZED: {
    title: 'Account not authorized for Administration Plane',
    detail: 'Google verified your identity, but Central IAM has no active platform administrator authorization for this account.'
  },
  PLATFORM_ADMIN_SUSPENDED: {
    title: 'Platform administrator account suspended',
    detail: 'Your platform administrator access is currently suspended in Central IAM. Contact an active Super Administrator.'
  },
  PLATFORM_ADMIN_REVOKED: {
    title: 'Platform administrator access revoked',
    detail: 'Your platform administrator authorization has been revoked in Central IAM.'
  },
  GOOGLE_ACCOUNT_NOT_LINKED: {
    title: 'Google identity not yet linked',
    detail: 'This Google account is not explicitly linked to an authorized administrator record. Complete controlled enrollment or link your Google account after signing in with your recovery key.'
  },
  GOOGLE_OIDC_NOT_CONFIGURED: {
    title: 'Google SSO is not configured in this environment',
    detail: 'Server-side Google OAuth 2.0 credentials (GOOGLE_OIDC_CLIENT_ID, GOOGLE_OIDC_CLIENT_SECRET, GOOGLE_OIDC_REDIRECT_URI) are not configured on unified-backend yet.'
  },
  CENTRAL_IAM_AUTHORIZATION_INVALID: {
    title: 'Central IAM authorization incomplete',
    detail: 'Your platform administrator record does not have active Central IAM roles or permissions.'
  },
  SESSION_EXPIRED: {
    title: 'Administration session expired',
    detail: 'Your session reached its maximum lifetime. Sign in again to continue.'
  },
  SESSION_IDLE_EXPIRED: {
    title: 'Signed out due to inactivity',
    detail: 'Your Administration Plane session expired after inactivity. Sign in again to continue.'
  },
  SESSION_REVOKED: {
    title: 'Administration session revoked',
    detail: 'Your previous session was revoked server-side. Sign in again if you still hold active Central IAM access.'
  },
  SERVER_SURFACE_UNAUTHORIZED: {
    title: 'Not authorized for Curriculum Server Administration Plane',
    detail: 'Your account may hold Curriculum Flow operator permissions, but Central IAM has not granted Curriculum Server Administration Plane access.'
  },
  HANDOFF_CODE_INVALID: {
    title: 'Cross-surface handoff invalid',
    detail: 'The authentication handoff code could not be verified. Sign in with Google below.'
  },
  HANDOFF_CODE_EXPIRED: {
    title: 'Cross-surface handoff expired',
    detail: 'The single-use authentication handoff code expired. Sign in with Google below.'
  },
  HANDOFF_CODE_REPLAYED: {
    title: 'Cross-surface handoff already used',
    detail: 'Each cross-surface authentication handoff code is single-use. Sign in with Google below.'
  },
  HANDOFF_SURFACE_MISMATCH: {
    title: 'Surface mismatch on handoff',
    detail: 'That handoff code was issued for another surface and cannot be redeemed here.'
  },
  HANDOFF_ORIGIN_MISMATCH: {
    title: 'Origin verification failed',
    detail: 'The handoff code was bound to a different approved origin.'
  }
};

export const PlatformAdminLoginGate: React.FC<PlatformAdminLoginGateProps> = ({
  initialErrorCode,
  noticeMessage,
  googleSsoConfigured,
  returnTo,
  onAuthenticated,
  onBackToHomepage
}) => {
  const [errorCode, setErrorCode] = useState<string | null>(initialErrorCode || null);
  const [customError, setCustomError] = useState<string | null>(null);
  const [isStartingGoogle, setIsStartingGoogle] = useState(false);

  const [showRecoveryForm, setShowRecoveryForm] = useState(false);
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [isSubmittingRecovery, setIsSubmittingRecovery] = useState(false);
  const [platformLegalDocs, setPlatformLegalDocs] = useState<LegalDocumentRecord[]>([]);

  useEffect(() => {
    let active = true;
    void legalPrivacyClient
      .listPlatformDocuments({ authPageOnly: true })
      .then(docs => {
        if (active) setPlatformLegalDocs(docs);
      })
      .catch(() => {
        // Non-blocking
      });
    return () => {
      active = false;
    };
  }, []);

  const mappedError = errorCode ? ERROR_MESSAGES[errorCode] : null;

  const handleContinueWithGoogle = async () => {
    setErrorCode(null);
    setCustomError(null);
    setIsStartingGoogle(true);
    try {
      const started = await unifiedApiClient.startPlatformGoogleSso(returnTo);
      if (started?.authorizationUrl) {
        window.location.assign(started.authorizationUrl);
        return;
      }
      setCustomError('Backend did not return a Google authorization URL.');
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { code?: string; error?: string; message?: string };
      if (errObj?.code && ERROR_MESSAGES[errObj.code]) {
        setErrorCode(errObj.code);
      } else {
        setCustomError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Unable to start Google Single Sign-On.');
      }
    } finally {
      setIsStartingGoogle(false);
    }
  };

  const handleRecoveryLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorCode(null);
    setCustomError(null);
    if (!recoveryEmail.trim() || !recoveryKey.trim()) {
      setCustomError('Enter both your allowlisted administrator email and security key.');
      return;
    }
    setIsSubmittingRecovery(true);
    try {
      const res = await unifiedApiClient.loginControlPlane(recoveryEmail.trim(), recoveryKey.trim());
      onAuthenticated({
        authenticated: true,
        authDomain: 'curriculum_server_administration_plane',
        googleSsoConfigured,
        authMethod: 'security_key',
        administrator: {
          id: 'recovery-admin',
          email: res.user?.email || recoveryEmail.trim().toLowerCase(),
          fullName: res.user?.name || recoveryEmail.trim(),
          status: 'active',
          roles: [res.user?.role || 'super_admin'],
          permissions: res.user?.permissions?.length
            ? res.user.permissions
            : ['platform.control_plane.all', 'platform.admin.access'],
          isSuperAdmin: (res.user?.role || 'super_admin') === 'super_admin',
          googleLinked: false
        },
        controlPlaneToken: res.token
      });
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setCustomError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Recovery sign-in was rejected by the backend.');
    } finally {
      setIsSubmittingRecovery(false);
    }
  };

  return (
    <div className="min-h-screen w-full bg-[#070A0F] text-slate-100 flex flex-col justify-between px-4 py-8 font-sans antialiased">
      <div className="max-w-md w-full mx-auto">
        <button
          type="button"
          onClick={onBackToHomepage}
          className="inline-flex items-center gap-2 text-xs font-semibold text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Curriculum Server Homepage</span>
        </button>
      </div>

      <div className="max-w-md w-full mx-auto my-auto py-8">
        <div className="rounded-2xl bg-[#0D131F] border border-slate-800 shadow-2xl overflow-hidden">
          <div className="px-7 pt-7 pb-6 border-b border-slate-800/80">
            <div className="flex items-center gap-2.5 text-purple-300 text-xs font-bold uppercase tracking-wider mb-3">
              <ShieldCheck className="w-4 h-4 text-purple-400" />
              <span>Administration Plane Access</span>
            </div>
            <h1 className="text-2xl font-bold text-white tracking-tight">
              Sign in to Curriculum Server
            </h1>
            <p className="text-xs text-slate-400 mt-2 leading-relaxed">
              Restricted to authorized Curriculum Server platform administrators. School users should sign in through their dedicated school instance.
            </p>
          </div>

          <div className="p-7 space-y-5">
            {noticeMessage && (
              <div className="p-3.5 rounded-xl bg-emerald-950/50 border border-emerald-700/50 flex items-start gap-2.5 text-xs text-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>{noticeMessage}</span>
              </div>
            )}

            {(mappedError || customError) && (
              <div
                role="alert"
                className="p-3.5 rounded-xl bg-rose-950/60 border border-rose-700/50 flex items-start gap-2.5 text-xs text-rose-200"
              >
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  {mappedError ? (
                    <>
                      <div className="font-bold text-rose-100">{mappedError.title}</div>
                      <p className="text-rose-200/90 leading-relaxed">{mappedError.detail}</p>
                    </>
                  ) : (
                    <p className="leading-relaxed">{customError}</p>
                  )}
                </div>
              </div>
            )}

            {googleSsoConfigured === false && !mappedError && (
              <div className="p-3.5 rounded-xl bg-amber-950/40 border border-amber-700/40 text-xs text-amber-200 leading-relaxed">
                Google OAuth credentials are not yet configured on the backend server. Configure{' '}
                <code className="font-mono text-amber-100">GOOGLE_OIDC_CLIENT_ID</code>,{' '}
                <code className="font-mono text-amber-100">GOOGLE_OIDC_CLIENT_SECRET</code>, and{' '}
                <code className="font-mono text-amber-100">GOOGLE_OIDC_REDIRECT_URI</code> to enable live Google sign-in.
              </div>
            )}

            {/* Primary Google SSO Button */}
            <button
              type="button"
              onClick={handleContinueWithGoogle}
              disabled={isStartingGoogle}
              className="w-full py-3.5 px-4 rounded-xl bg-white hover:bg-slate-100 disabled:opacity-60 text-slate-900 font-semibold text-sm flex items-center justify-center gap-3 shadow-lg transition-all cursor-pointer"
            >
              {isStartingGoogle ? (
                <Loader2 className="w-4 h-4 animate-spin text-slate-700" />
              ) : (
                <svg className="w-5 h-5" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.28 14.29A7.19 7.19 0 0 1 4.9 12c0-.79.14-1.56.38-2.29V6.61H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.39l4-3.1z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.61l4 3.1C6.23 6.87 8.88 4.76 12 4.76z"
                  />
                </svg>
              )}
              <span>{isStartingGoogle ? 'Redirecting to Google...' : 'Continue with Google'}</span>
            </button>

            <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800/80 flex items-start gap-2.5 text-[11px] text-slate-400 leading-relaxed">
              <Lock className="w-3.5 h-3.5 text-purple-400 shrink-0 mt-0.5" />
              <span>
                Google verifies your identity via OAuth 2.0 + PKCE. Platform administrator roles and permissions are independently enforced by Curriculum Server Central IAM.
              </span>
            </div>

            {/* Secondary Controlled Recovery Key Sign-In */}
            <div className="pt-2 border-t border-slate-800/80">
              <button
                type="button"
                onClick={() => setShowRecoveryForm(prev => !prev)}
                className="w-full flex items-center justify-between text-xs font-semibold text-slate-400 hover:text-slate-200 py-1 cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>Break-glass recovery key sign-in</span>
                </span>
                {showRecoveryForm ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>

              {showRecoveryForm && (
                <form onSubmit={handleRecoveryLogin} className="mt-3 space-y-3">
                  <div>
                    <label htmlFor="admin-recovery-email" className="block text-[11px] font-semibold text-slate-400 mb-1">
                      Administrator Email
                    </label>
                    <input
                      id="admin-recovery-email"
                      type="email"
                      autoComplete="username"
                      value={recoveryEmail}
                      onChange={e => setRecoveryEmail(e.target.value)}
                      placeholder="admin@domain.tld"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-purple-500"
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-recovery-key" className="block text-[11px] font-semibold text-slate-400 mb-1">
                      Platform Security Key
                    </label>
                    <input
                      id="admin-recovery-key"
                      type="password"
                      autoComplete="current-password"
                      value={recoveryKey}
                      onChange={e => setRecoveryKey(e.target.value)}
                      placeholder="32+ character recovery key"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-purple-500"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={isSubmittingRecovery}
                    className="w-full py-2.5 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-60 text-white text-xs font-bold transition-colors cursor-pointer flex items-center justify-center gap-2"
                  >
                    {isSubmittingRecovery && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    <span>{isSubmittingRecovery ? 'Verifying...' : 'Sign in with Recovery Key'}</span>
                  </button>
                </form>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-md w-full mx-auto text-center text-[11px] text-slate-500 space-y-2">
        <div>Curriculum Server Administration Plane — Isolated from school-instance authentication</div>
        {platformLegalDocs.length > 0 && (
          <AuthPageLegalLinksBar
            domain="platform"
            documents={platformLegalDocs}
            contextLabel="Curriculum Server Platform Legal & Privacy Notices"
            tone="dark"
          />
        )}
      </div>
    </div>
  );
};
