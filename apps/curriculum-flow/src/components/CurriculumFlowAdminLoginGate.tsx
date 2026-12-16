import React, { useState } from 'react';
import {
  ShieldCheck,
  AlertTriangle,
  ArrowLeft,
  Loader2,
  Lock,
  CheckCircle2,
  School
} from 'lucide-react';
import { unifiedApiClient } from '../../../../src/services/unifiedApiClient';

export interface CurriculumFlowAdminLoginGateProps {
  initialErrorCode?: string | null;
  noticeMessage?: string | null;
  googleSsoConfigured?: boolean;
  returnTo: string;
  onBackToHomepage: () => void;
  onOpenSchoolWorkspace: () => void;
}

const FLOW_AUTH_ERROR_MESSAGES: Record<string, { title: string; detail: string }> = {
  FLOW_SURFACE_UNAUTHORIZED: {
    title: 'Not authorized for Curriculum Flow operations',
    detail:
      'Your Google identity was verified, and your account may have access to other platform surfaces, but Central IAM has not granted Curriculum Flow administrative permissions to this account.'
  },
  FLOW_ACCESS_FORBIDDEN: {
    title: 'Curriculum Flow access denied',
    detail:
      'Your current session lacks the Central IAM permissions required for Curriculum Flow operational management.'
  },
  HANDOFF_CODE_INVALID: {
    title: 'Cross-surface handoff invalid',
    detail:
      'The single-use authentication handoff code could not be verified. Sign in with Google below to establish a fresh Curriculum Flow session.'
  },
  HANDOFF_CODE_EXPIRED: {
    title: 'Cross-surface handoff expired',
    detail:
      'For security, cross-surface authentication handoff codes expire after 60 seconds. Start a fresh Google sign-in below.'
  },
  HANDOFF_CODE_REPLAYED: {
    title: 'Authentication handoff already used',
    detail:
      'Each cross-surface handoff code can only be redeemed once. Start a fresh Google sign-in to continue.'
  },
  HANDOFF_SURFACE_MISMATCH: {
    title: 'Surface mismatch on handoff',
    detail:
      'This handoff code was issued for a different administrative surface and cannot be redeemed on Curriculum Flow.'
  },
  HANDOFF_ORIGIN_MISMATCH: {
    title: 'Origin verification failed',
    detail:
      'The handoff code was bound to a different approved origin. Ensure you are accessing Curriculum Flow from its official domain.'
  },
  GOOGLE_AUTH_CANCELLED: {
    title: 'Google sign-in was cancelled',
    detail:
      'You closed or declined the Google consent prompt before authentication finished. You can try again below.'
  },
  OIDC_TRANSACTION_EXPIRED: {
    title: 'Sign-in session expired',
    detail:
      'Your Google sign-in request timed out before completion. Start a fresh sign-in to continue.'
  },
  OIDC_STATE_INVALID: {
    title: 'Invalid authentication state',
    detail:
      'The sign-in callback could not be matched to an active server transaction. Start a new sign-in.'
  },
  OIDC_TRANSACTION_REPLAYED: {
    title: 'Authentication callback already used',
    detail:
      'Each Google sign-in callback is single-use. Start a fresh sign-in below.'
  },
  OIDC_CSRF_MISMATCH: {
    title: 'Browser verification check failed',
    detail:
      'The browser transaction cookie did not match the server sign-in request. Ensure cookies are enabled and try again.'
  },
  PLATFORM_ADMIN_UNAUTHORIZED: {
    title: 'Account not authorized for platform administration',
    detail:
      'Google verified your identity, but Central IAM has no active platform administrator authorization for this account.'
  },
  PLATFORM_ADMIN_SUSPENDED: {
    title: 'Administrator account suspended',
    detail:
      'Your platform administrator access is currently suspended in Central IAM across all surfaces.'
  },
  PLATFORM_ADMIN_REVOKED: {
    title: 'Administrator access revoked',
    detail:
      'Your platform administrator authorization has been revoked in Central IAM across all surfaces.'
  },
  GOOGLE_ACCOUNT_NOT_LINKED: {
    title: 'Google identity not yet linked',
    detail:
      'This Google account is not explicitly linked to an authorized Central IAM administrator record. Link your Google identity through Curriculum Server Central IAM first.'
  },
  GOOGLE_OIDC_NOT_CONFIGURED: {
    title: 'Google SSO is not configured in this environment',
    detail:
      'Server-side Google OAuth 2.0 credentials (GOOGLE_OIDC_CLIENT_ID, GOOGLE_OIDC_CLIENT_SECRET, GOOGLE_OIDC_REDIRECT_URI) are not yet configured on unified-backend.'
  },
  UNAPPROVED_SURFACE_ORIGIN: {
    title: 'Origin not on approved surface allowlist',
    detail:
      'This origin is not registered in the server-side approved surface origin policy for Curriculum Flow.'
  },
  SESSION_EXPIRED: {
    title: 'Curriculum Flow session expired',
    detail: 'Your session reached its maximum lifetime. Sign in with Google again to continue.'
  },
  SESSION_IDLE_EXPIRED: {
    title: 'Signed out due to inactivity',
    detail: 'Your Curriculum Flow operations session expired after inactivity. Sign in again to continue.'
  },
  SESSION_REVOKED: {
    title: 'Session revoked centrally',
    detail:
      'Your administrative session was revoked across all Curriculum surfaces. Sign in again if you still hold active Central IAM permissions.'
  }
};

export const CurriculumFlowAdminLoginGate: React.FC<CurriculumFlowAdminLoginGateProps> = ({
  initialErrorCode,
  noticeMessage,
  googleSsoConfigured,
  returnTo,
  onBackToHomepage,
  onOpenSchoolWorkspace
}) => {
  const [errorCode, setErrorCode] = useState<string | null>(initialErrorCode || null);
  const [customError, setCustomError] = useState<string | null>(null);
  const [isStartingGoogle, setIsStartingGoogle] = useState(false);

  const mappedError = errorCode ? FLOW_AUTH_ERROR_MESSAGES[errorCode] : null;

  const handleContinueWithGoogle = async () => {
    setErrorCode(null);
    setCustomError(null);
    setIsStartingGoogle(true);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : undefined;
      const started = await unifiedApiClient.startPlatformGoogleSso(
        returnTo || '/#/flow_admin',
        'curriculum_flow',
        origin
      );
      if (started?.authorizationUrl) {
        window.location.assign(started.authorizationUrl);
        return;
      }
      setCustomError('Central authentication service did not return a Google authorization URL.');
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { code?: string; error?: string; message?: string };
      if (errObj?.code && FLOW_AUTH_ERROR_MESSAGES[errObj.code]) {
        setErrorCode(errObj.code);
      } else {
        setCustomError(
          errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Unable to start shared Google Single Sign-On for Curriculum Flow.'
        );
      }
    } finally {
      setIsStartingGoogle(false);
    }
  };

  return (
    <div className="min-h-screen w-full bg-slate-950 text-slate-100 flex flex-col justify-between px-4 py-8 font-sans antialiased">
      <div className="max-w-md w-full mx-auto flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBackToHomepage}
          className="inline-flex items-center gap-2 text-xs font-semibold text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Curriculum Flow Home</span>
        </button>

        <button
          type="button"
          onClick={onOpenSchoolWorkspace}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
        >
          <School className="w-3.5 h-3.5" />
          <span>School Instance Login</span>
        </button>
      </div>

      <div className="max-w-md w-full mx-auto my-auto py-8">
        <div className="rounded-2xl bg-slate-900 border border-slate-800 shadow-2xl overflow-hidden">
          <div className="px-7 pt-7 pb-6 border-b border-slate-800/80">
            <div className="flex items-center gap-2.5 text-emerald-300 text-xs font-bold uppercase tracking-wider mb-3">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <span>Curriculum Flow Operations Plane</span>
            </div>
            <h1 className="text-2xl font-bold text-white tracking-tight">
              Sign in to Curriculum Flow Admin
            </h1>
            <p className="text-xs text-slate-400 mt-2 leading-relaxed">
              Restricted to authorized platform operators for provisioning, tenant configuration, feature orchestration, and operational monitoring.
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
                Central Google OAuth credentials are not yet configured on{' '}
                <code className="font-mono text-amber-100">unified-backend</code>. Configure{' '}
                <code className="font-mono text-amber-100">GOOGLE_OIDC_CLIENT_ID</code>,{' '}
                <code className="font-mono text-amber-100">GOOGLE_OIDC_CLIENT_SECRET</code>, and{' '}
                <code className="font-mono text-amber-100">GOOGLE_OIDC_REDIRECT_URI</code> to enable live SSO across Curriculum Server and Curriculum Flow.
              </div>
            )}

            {/* Primary Shared Google SSO Button */}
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

            <div className="p-3.5 rounded-xl bg-slate-950/70 border border-slate-800 flex items-start gap-2.5 text-[11px] text-slate-400 leading-relaxed">
              <Lock className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
              <span>
                Shared central Google OAuth 2.0 + PKCE authentication governed by Curriculum Server Central IAM. Flow administrative permissions are verified independently from school-instance SIRAT accounts.
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-md w-full mx-auto text-center text-[11px] text-slate-500">
        Curriculum Flow Operations Plane — Centrally authenticated · Strictly isolated from tenant school logins
      </div>
    </div>
  );
};
