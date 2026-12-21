import React, { useState, useEffect, useCallback } from 'react';
import { UserProfile } from '../types';
import { unifiedApiClient } from '../services/unifiedApiClient';
import {
  ShieldCheck,
  Lock,
  Unlock,
  Key,
  Smartphone,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Clock,
  ShieldAlert
} from 'lucide-react';

interface Principal2FAGateProps {
  currentUser: UserProfile;
  children: React.ReactNode;
  kioskTitle?: string;
  kioskDescription?: string;
  onAuthenticatedChange?: (isAuthenticated: boolean) => void;
}

const ELEVATED_ROLES = new Set(['principal', 'principal_admin', 'super_admin']);
const STEP_UP_DURATION_SECONDS = 1800; // 30 minutes in-memory elevation

export const Principal2FAGate: React.FC<Principal2FAGateProps> = ({
  currentUser,
  children,
  kioskTitle = 'Executive Examination & CBT Security Kiosk',
  kioskDescription = 'Gated for the Office of the Principal with mandatory server-verified two-factor authentication via CMAG.',
  onAuthenticatedChange
}) => {
  // Elevated 2FA state is kept strictly in React memory (never persisted to sessionStorage/localStorage).
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [tenantIdInput, setTenantIdInput] = useState<string>(
    () => unifiedApiClient.getActiveTenantId() || ''
  );
  const [otpChannel, setOtpChannel] = useState<'sms' | 'whatsapp' | 'email'>('sms');
  const [phoneInput, setPhoneInput] = useState<string>('');
  const [emailInput, setEmailInput] = useState<string>(currentUser.email || '');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [maskedDestination, setMaskedDestination] = useState<string>('');
  const [otpCode, setOtpCode] = useState<string>('');
  const [resendTimer, setResendTimer] = useState<number>(0);
  const [isDispatching, setIsDispatching] = useState<boolean>(false);
  const [isVerifying, setIsVerifying] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [sessionSecondsRemaining, setSessionSecondsRemaining] = useState<number>(
    STEP_UP_DURATION_SECONDS
  );

  const isPrincipal = ELEVATED_ROLES.has(currentUser.role);

  useEffect(() => {
    if (resendTimer <= 0) return;
    const timer = setInterval(() => {
      setResendTimer(prev => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendTimer]);

  const handleLockSession = useCallback(() => {
    setIsAuthenticated(false);
    setChallengeId(null);
    setMaskedDestination('');
    setOtpCode('');
    setSuccessMsg(null);
    setErrorMsg(null);
    onAuthenticatedChange?.(false);
  }, [onAuthenticatedChange]);

  // Auto-lock elevated session when timer expires or user role loses principal authority
  useEffect(() => {
    if (!isAuthenticated) return;
    if (!isPrincipal) {
      handleLockSession();
      return;
    }

    const interval = setInterval(() => {
      setSessionSecondsRemaining(prev => {
        if (prev <= 1) {
          handleLockSession();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [isAuthenticated, isPrincipal, handleLockSession]);

  const resolveTenantId = (): string =>
    tenantIdInput.trim() || unifiedApiClient.getActiveTenantId() || '';

  const handleRequestOtp = async () => {
    if (!isPrincipal) {
      setErrorMsg('Principal or Super Administrator authority is required for executive step-up authentication.');
      return;
    }

    const resolvedTenantId = resolveTenantId();
    if (!resolvedTenantId) {
      setErrorMsg('Sign in to an active school instance or enter your School Tenant ID before requesting a 2FA code.');
      return;
    }

    const normalizedPhone = phoneInput.trim();
    const normalizedEmail = emailInput.trim().toLowerCase();
    if (otpChannel !== 'email' && !/^\+[1-9]\d{7,14}$/.test(normalizedPhone.replace(/[\s()-]/g, ''))) {
      setErrorMsg('Enter a valid E.164 mobile number (for example, +2348031112233) for SMS or WhatsApp 2FA.');
      return;
    }
    if (otpChannel === 'email' && !normalizedEmail) {
      setErrorMsg('Enter your registered institutional email address for email 2FA.');
      return;
    }

    setIsDispatching(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const receipt = await unifiedApiClient.requestSchoolOtp({
        tenantId: resolvedTenantId,
        applicationId: 'app_curriculum_flow',
        phone: otpChannel !== 'email' ? normalizedPhone.replace(/[\s()-]/g, '') : undefined,
        email: normalizedEmail || undefined,
        preferredChannel: otpChannel,
        purpose: 'mfa_verify'
      });
      setChallengeId(receipt.challengeId);
      setMaskedDestination(receipt.maskedDestination || receipt.maskedRecipient || '');
      const waitSec = receipt.resendAvailableAt
        ? Math.max(0, Math.ceil((new Date(receipt.resendAvailableAt).getTime() - Date.now()) / 1000))
        : 45;
      setResendTimer(waitSec);
      setSuccessMsg(
        `Server-issued 6-digit 2FA verification code dispatched via ${receipt.channel.toUpperCase()}${
          receipt.maskedDestination ? ` to ${receipt.maskedDestination}` : ''
        }.`
      );
    } catch (err) {
      const candidate = err as { error?: string; message?: string };
      setErrorMsg(
        candidate?.error ||
          candidate?.message ||
          'Unable to dispatch server 2FA verification code. Verify your school session and CMAG channel configuration.'
      );
    } finally {
      setIsDispatching(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isPrincipal) {
      setErrorMsg('Principal or Super Administrator authority is required.');
      return;
    }
    const resolvedTenantId = resolveTenantId();
    if (!resolvedTenantId || !challengeId) {
      setErrorMsg('Request a server-issued 2FA challenge first.');
      return;
    }
    const cleanInput = otpCode.trim();
    if (!/^\d{6}$/.test(cleanInput)) {
      setErrorMsg('Enter the exact 6-digit verification code sent by the server.');
      return;
    }

    setIsVerifying(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      await unifiedApiClient.verifySchoolOtp({
        tenantId: resolvedTenantId,
        applicationId: 'app_curriculum_flow',
        challengeId,
        phone: otpChannel !== 'email' ? phoneInput.trim().replace(/[\s()-]/g, '') : undefined,
        email: emailInput.trim().toLowerCase() || undefined,
        purpose: 'mfa_verify',
        code: cleanInput,
        issueSession: false
      });

      setIsAuthenticated(true);
      setSessionSecondsRemaining(STEP_UP_DURATION_SECONDS);
      setSuccessMsg('Server-verified Executive 2FA Authorization granted.');
      setOtpCode('');
      onAuthenticatedChange?.(true);
    } catch (err) {
      const candidate = err as { error?: string; message?: string };
      setErrorMsg(
        candidate?.error ||
          candidate?.message ||
          'Invalid or expired 6-digit 2FA code. Request a new challenge if needed.'
      );
    } finally {
      setIsVerifying(false);
    }
  };

  const formatSessionTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  if (isAuthenticated && isPrincipal) {
    return (
      <div className="space-y-6">
        {/* Executive Active Session Strip */}
        <div className="bg-gradient-to-r from-emerald-950/80 via-slate-900 to-amber-950/40 border border-emerald-800/60 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-900/60 text-emerald-400 border border-emerald-700/60 flex items-center justify-center font-mono">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs font-black text-emerald-300 uppercase tracking-wider">
                  Server-Verified 2FA Executive Session Active
                </span>
              </div>
              <p className="text-[11px] text-slate-300">
                Authorized Officer: <strong className="text-white">{currentUser.name}</strong>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 self-end sm:self-center">
            <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs font-mono text-emerald-400">
              <Clock className="w-3.5 h-3.5" />
              <span>Expires in: {formatSessionTime(sessionSecondsRemaining)}</span>
            </div>

            <button
              type="button"
              onClick={handleLockSession}
              className="px-3 py-1.5 rounded-xl bg-rose-950 hover:bg-rose-900 text-rose-300 border border-rose-800 text-xs font-bold transition-all flex items-center gap-1.5 shadow"
              title="Terminate 2FA Session Immediately"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Lock Kiosks</span>
            </button>
          </div>
        </div>

        {children}
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto my-8 bg-slate-900/95 border-2 border-amber-500/40 rounded-3xl p-6 sm:p-10 shadow-2xl shadow-amber-950/30 text-xs space-y-6 animate-fadeIn">
      {/* Header Shield */}
      <div className="text-center space-y-3">
        <div className="w-16 h-16 rounded-3xl bg-gradient-to-br from-amber-500 to-amber-700 text-slate-950 flex items-center justify-center mx-auto shadow-xl shadow-amber-950/60">
          <ShieldAlert className="w-8 h-8" />
        </div>

        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-950/80 text-amber-300 border border-amber-800 font-mono text-[11px] font-bold uppercase tracking-wider">
          <Lock className="w-3.5 h-3.5" />
          <span>Restricted Executive Examination Gate</span>
        </div>

        <h2 className="text-xl sm:text-2xl font-black text-white">{kioskTitle}</h2>
        <p className="text-xs text-slate-300 max-w-xl mx-auto leading-relaxed">
          {kioskDescription}
        </p>
      </div>

      {/* IAM Security Notice Box */}
      <div className="p-4 rounded-2xl bg-slate-950 border border-slate-800 space-y-2">
        <div className="flex items-center justify-between text-[11px] text-slate-400">
          <span className="font-semibold text-slate-200 flex items-center gap-1.5">
            <Key className="w-3.5 h-3.5 text-amber-400" />
            <span>Server-Verified Executive Step-Up Authentication</span>
          </span>
          <span className="font-mono text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-800/60">
            FAIL-CLOSED MFA
          </span>
        </div>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          Generating downloadable exam papers, OMR sheets, confidential marking rubrics, and opening lockdown CBT sessions requires live server-verified two-factor authentication by the <strong>School Principal</strong> or <strong>Super Administrator</strong>.
        </p>
      </div>

      {/* User Verification Summary */}
      <div className="p-4 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-amber-500/20 text-amber-300 border border-amber-500/30 flex items-center justify-center font-bold text-sm">
            {currentUser.name.charAt(0)}
          </div>
          <div>
            <span className="font-bold text-white text-xs block">{currentUser.name}</span>
            <span className="text-[11px] text-slate-400 capitalize">
              {currentUser.role.replace(/_/g, ' ')}
            </span>
          </div>
        </div>

        {isPrincipal ? (
          <span className="px-2.5 py-1 rounded-lg bg-emerald-950 text-emerald-300 border border-emerald-800 text-[10px] font-bold flex items-center gap-1">
            <CheckCircle2 className="w-3 h-3" /> Principal Authority Valid
          </span>
        ) : (
          <span className="px-2.5 py-1 rounded-lg bg-rose-950 text-rose-300 border border-rose-800 text-[10px] font-bold flex items-center gap-1">
            <AlertTriangle className="w-3 h-3" /> Elevation Required
          </span>
        )}
      </div>

      {/* Error / Success feedback */}
      {errorMsg && (
        <div role="alert" className="p-3.5 rounded-xl bg-rose-950/60 border border-rose-800 text-rose-300 flex items-center gap-2 text-xs">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}
      {successMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-800 text-emerald-300 flex items-center gap-2 text-xs">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {!challengeId ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="principal-2fa-tenant" className="text-xs font-semibold text-slate-300 block mb-1.5">
                School Tenant ID
              </label>
              <input
                id="principal-2fa-tenant"
                type="text"
                value={tenantIdInput}
                onChange={e => setTenantIdInput(e.target.value)}
                placeholder="Active school tenant UUID"
                className="w-full py-2.5 px-3.5 rounded-xl bg-slate-950 border border-slate-700 focus:border-amber-500 text-white placeholder-slate-500 outline-none"
              />
            </div>

            <div>
              <label htmlFor="principal-2fa-channel" className="text-xs font-semibold text-slate-300 block mb-1.5">
                Verification Channel
              </label>
              <select
                id="principal-2fa-channel"
                value={otpChannel}
                onChange={e => setOtpChannel(e.target.value as 'sms' | 'whatsapp' | 'email')}
                className="w-full py-2.5 px-3.5 rounded-xl bg-slate-950 border border-slate-700 focus:border-amber-500 text-white outline-none"
              >
                <option value="sms">SMS OTP</option>
                <option value="whatsapp">WhatsApp OTP</option>
                <option value="email">Institutional Email OTP</option>
              </select>
            </div>
          </div>

          {otpChannel !== 'email' ? (
            <div>
              <label htmlFor="principal-2fa-phone" className="text-xs font-semibold text-slate-300 block mb-1.5">
                Registered Mobile Number (E.164 format)
              </label>
              <input
                id="principal-2fa-phone"
                type="tel"
                value={phoneInput}
                onChange={e => setPhoneInput(e.target.value)}
                placeholder="+2348031112233"
                className="w-full py-2.5 px-3.5 rounded-xl bg-slate-950 border border-slate-700 focus:border-amber-500 text-white placeholder-slate-500 outline-none"
              />
            </div>
          ) : (
            <div>
              <label htmlFor="principal-2fa-email" className="text-xs font-semibold text-slate-300 block mb-1.5">
                Registered Institutional Email
              </label>
              <input
                id="principal-2fa-email"
                type="email"
                value={emailInput}
                onChange={e => setEmailInput(e.target.value)}
                placeholder="principal@yourschool.edu.ng"
                className="w-full py-2.5 px-3.5 rounded-xl bg-slate-950 border border-slate-700 focus:border-amber-500 text-white placeholder-slate-500 outline-none"
              />
            </div>
          )}

          <button
            type="button"
            disabled={!isPrincipal || isDispatching}
            onClick={() => void handleRequestOtp()}
            className="w-full py-3 rounded-xl bg-gradient-to-r from-amber-600 to-emerald-600 hover:from-amber-500 hover:to-emerald-500 text-slate-950 font-extrabold text-xs transition-all shadow-lg shadow-amber-950/40 flex items-center justify-center gap-2 disabled:opacity-50"
          >
            {isDispatching ? (
              <>
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>Requesting Server 2FA Challenge...</span>
              </>
            ) : (
              <>
                <Smartphone className="w-4 h-4" />
                <span>Send Server 2FA Verification Code</span>
              </>
            )}
          </button>
        </div>
      ) : (
        <form onSubmit={e => void handleVerifyOtp(e)} className="space-y-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Enter 6-Digit Verification Code</span>
            {maskedDestination && (
              <span className="font-mono text-emerald-400">Sent to {maskedDestination}</span>
            )}
          </div>

          <input
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={otpCode}
            onChange={e => setOtpCode(e.target.value.replace(/\D/g, ''))}
            placeholder="000000"
            className="w-full text-center tracking-[0.4em] font-mono text-xl py-3 px-4 rounded-xl bg-slate-950 border border-slate-700 focus:border-amber-500 text-white placeholder-slate-600 outline-none transition-all"
            autoFocus
          />

          <div className="flex items-center justify-between text-xs text-slate-400">
            <button
              type="button"
              onClick={() => {
                setChallengeId(null);
                setOtpCode('');
                setErrorMsg(null);
              }}
              className="text-slate-400 hover:text-slate-200 underline"
            >
              Change delivery channel
            </button>
            {resendTimer > 0 ? (
              <span>Resend available in {resendTimer}s</span>
            ) : (
              <button
                type="button"
                disabled={isDispatching}
                onClick={() => void handleRequestOtp()}
                className="text-amber-300 hover:text-amber-200 font-semibold"
              >
                Resend Code
              </button>
            )}
          </div>

          <button
            type="submit"
            disabled={!isPrincipal || isVerifying || otpCode.length !== 6}
            className="w-full py-3 rounded-xl bg-gradient-to-r from-amber-600 to-emerald-600 hover:from-amber-500 hover:to-emerald-500 text-slate-950 font-extrabold text-xs transition-all shadow-lg shadow-amber-950/40 flex items-center justify-center gap-2 disabled:opacity-50"
          >
            {isVerifying ? (
              <>
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>Verifying Server Challenge...</span>
              </>
            ) : (
              <>
                <Unlock className="w-4 h-4" />
                <span>Verify &amp; Unlock Executive Kiosk</span>
              </>
            )}
          </button>
        </form>
      )}
    </div>
  );
};
