import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Building2,
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  RefreshCw,
  ShieldCheck,
  UserPlus
} from 'lucide-react';
import { SchoolRegistrationWizard } from './SchoolRegistrationWizard';

interface CustomerApplicationRecord {
  id: string;
  institutionName: string;
  institutionSlug?: string | null;
  schoolType?: string | null;
  country?: string | null;
  status: string;
  currentStep: number;
  representativeName?: string | null;
  representativeEmail?: string | null;
  updatedAt?: string;
  createdAt?: string;
  draftPayload?: {
    provisioningSubmission?: {
      requestReference?: string;
      submittedAt?: string;
      commercialCatalogStatus?: string;
      humanApprovalRequired?: boolean;
    };
  };
}

interface CustomerSelfServicePortalGateProps {
  onBackToHomepage: () => void;
}

export const CustomerSelfServicePortalGate: React.FC<CustomerSelfServicePortalGateProps> = ({
  onBackToHomepage
}) => {
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [customerToken, setCustomerToken] = useState('');
  const [customerProfile, setCustomerProfile] = useState<{
    customerId: string;
    email: string;
    fullName: string;
  } | null>(null);
  const [applications, setApplications] = useState<CustomerApplicationRecord[]>([]);
  const [isLoadingApps, setIsLoadingApps] = useState(false);
  const [isSubmittingAuth, setIsSubmittingAuth] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [isWizardOpen, setIsWizardOpen] = useState(false);

  const loadApplications = useCallback(async (token: string) => {
    if (!token) return;
    setIsLoadingApps(true);
    setError('');
    try {
      const response = await fetch('/api/v1/customer/onboarding/applications', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` }
      });
      const json = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 401) {
          setCustomerToken('');
          setCustomerProfile(null);
          setError('Your customer session has expired. Please sign in again.');
          return;
        }
        setError(json?.error || `Unable to load your school onboarding applications (${response.status}).`);
        return;
      }
      setApplications(Array.isArray(json?.data) ? json.data : []);
    } catch {
      setError('Unable to reach the Customer Onboarding API. Check service connectivity.');
    } finally {
      setIsLoadingApps(false);
    }
  }, []);

  useEffect(() => {
    if (customerToken) {
      void loadApplications(customerToken);
    }
  }, [customerToken, loadApplications]);

  const handleAuthenticate = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setNotice('');
    if (!email.trim() || !password) {
      setError('Enter your institutional email and password.');
      return;
    }
    if (authMode === 'register' && (!fullName.trim() || password.length < 10)) {
      setError('Full name and a password of at least 10 characters are required to create a customer account.');
      return;
    }

    setIsSubmittingAuth(true);
    try {
      const endpoint =
        authMode === 'register' ? '/api/v1/customer/auth/register' : '/api/v1/customer/auth/login';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          authMode === 'register'
            ? { email: email.trim(), password, fullName: fullName.trim() }
            : { email: email.trim(), password }
        )
      });
      const json = await response.json().catch(() => ({}));
      const issuedToken = json?.data?.accessToken || json?.data?.token || '';
      if (!response.ok || !issuedToken) {
        setError(
          json?.error ||
            (response.status === 503
              ? 'Customer self-service persistence is temporarily unavailable (DATABASE_URL not configured).'
              : 'Customer authentication failed. Check your email and password.')
        );
        return;
      }
      setCustomerToken(issuedToken);
      setCustomerProfile({
        customerId: json?.data?.customer?.id || '',
        email: json?.data?.customer?.email || email.trim(),
        fullName: json?.data?.customer?.fullName || fullName.trim() || email.trim()
      });
      setPassword('');
      setNotice(
        authMode === 'register'
          ? 'Customer account created. You can now start and track your school provisioning request.'
          : 'Signed in to your Curriculum Server Customer Self-Service workspace.'
      );
    } catch {
      setError('Network error while contacting Central Customer IAM.');
    } finally {
      setIsSubmittingAuth(false);
    }
  };

  const handleSignOut = () => {
    setCustomerToken('');
    setCustomerProfile(null);
    setApplications([]);
    setNotice('You have signed out of the Customer Self-Service portal.');
    setError('');
  };

  return (
    <div className="min-h-screen bg-[#070A0F] text-slate-100 px-4 py-10">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <button
            type="button"
            onClick={onBackToHomepage}
            className="inline-flex items-center gap-2 text-xs font-semibold text-slate-400 hover:text-white transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Curriculum Server Homepage</span>
          </button>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-[11px] font-semibold text-emerald-300">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Central Customer IAM · Public Self-Service Domain</span>
          </span>
        </div>

        {!customerToken || !customerProfile ? (
          <div className="max-w-lg mx-auto rounded-2xl border border-slate-800 bg-slate-900/90 p-6 sm:p-8 shadow-2xl space-y-6">
            <div className="space-y-2">
              <div className="w-11 h-11 rounded-xl bg-purple-600/20 border border-purple-500/30 flex items-center justify-center text-purple-300">
                <Building2 className="w-6 h-6" />
              </div>
              <h1 className="text-2xl font-bold text-white">Customer Self-Service Portal</h1>
              <p className="text-xs text-slate-400 leading-relaxed">
                Sign in or create your school representative customer account to register an institution, resume saved onboarding applications, and track Platform Administrator provisioning approvals.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-800 bg-slate-950 p-1 text-xs font-semibold">
              <button
                type="button"
                onClick={() => {
                  setAuthMode('login');
                  setError('');
                }}
                className={`rounded-lg py-2 transition-colors flex items-center justify-center gap-1.5 ${
                  authMode === 'login' ? 'bg-purple-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>Customer Sign In</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthMode('register');
                  setError('');
                }}
                className={`rounded-lg py-2 transition-colors flex items-center justify-center gap-1.5 ${
                  authMode === 'register' ? 'bg-purple-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Create Account</span>
              </button>
            </div>

            {notice && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/40 px-4 py-3 text-xs text-emerald-200">
                {notice}
              </div>
            )}

            {error && (
              <div role="alert" className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-xs text-rose-200">
                {error}
              </div>
            )}

            <form onSubmit={handleAuthenticate} className="space-y-4">
              {authMode === 'register' && (
                <label className="block text-xs text-slate-300">
                  Full Name (Authorised School Representative)
                  <input
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="e.g. Dr. Amina Bello"
                    className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white outline-none focus:border-purple-400"
                  />
                </label>
              )}

              <label className="block text-xs text-slate-300">
                Institutional Email
                <input
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="principal@school.edu.ng"
                  className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white outline-none focus:border-purple-400"
                />
              </label>

              <label className="block text-xs text-slate-300">
                Password {authMode === 'register' ? '(minimum 10 characters)' : ''}
                <input
                  type="password"
                  required
                  minLength={authMode === 'register' ? 10 : 1}
                  autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white outline-none focus:border-purple-400"
                />
              </label>

              <button
                type="submit"
                disabled={isSubmittingAuth}
                className="w-full rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-60 px-4 py-3 text-sm font-bold text-white transition-colors flex items-center justify-center gap-2"
              >
                {isSubmittingAuth ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Authenticating…</span>
                  </>
                ) : (
                  <span>{authMode === 'register' ? 'Create Customer Account' : 'Sign In to Customer Portal'}</span>
                )}
              </button>
            </form>

            <p className="text-[11px] text-slate-500 border-t border-slate-800 pt-4">
              This portal authenticates prospective and active school customers via Central Customer IAM. Platform Administration Console access remains strictly isolated.
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-purple-300">
                  Customer Self-Service Workspace
                </p>
                <h1 className="text-2xl font-bold text-white mt-1">{customerProfile.fullName}</h1>
                <p className="text-xs text-slate-400 mt-0.5">{customerProfile.email}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setIsWizardOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-purple-600 hover:bg-purple-500 px-4 py-2.5 text-xs font-bold text-white transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span>New School Provisioning Request</span>
                </button>
                <button
                  type="button"
                  onClick={() => void loadApplications(customerToken)}
                  disabled={isLoadingApps}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 hover:bg-slate-800 px-3.5 py-2.5 text-xs font-semibold text-slate-200 disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingApps ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 hover:bg-slate-800 px-3.5 py-2.5 text-xs font-semibold text-slate-300"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Sign Out</span>
                </button>
              </div>
            </div>

            {notice && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/40 px-4 py-3 text-xs text-emerald-200">
                {notice}
              </div>
            )}

            {error && (
              <div role="alert" className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-xs text-rose-200">
                {error}
              </div>
            )}

            <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-white">Your School Onboarding & Provisioning Requests</h2>
                <span className="text-xs text-slate-400">{applications.length} record(s)</span>
              </div>

              {isLoadingApps ? (
                <div className="py-10 flex items-center justify-center gap-2 text-xs text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin text-purple-400" />
                  <span>Loading your saved school applications…</span>
                </div>
              ) : applications.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-700 bg-slate-950/50 p-8 text-center space-y-3">
                  <p className="text-sm font-semibold text-white">No school onboarding requests yet</p>
                  <p className="text-xs text-slate-400 max-w-md mx-auto">
                    Start the School Registration Wizard to describe your school requirements, review authoritative commercial options, and submit a provisioning request for Platform Administrator approval.
                  </p>
                  <button
                    type="button"
                    onClick={() => setIsWizardOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-purple-600 hover:bg-purple-500 px-4 py-2.5 text-xs font-bold text-white"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Start School Registration</span>
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {applications.map((app) => {
                    const submission = app.draftPayload?.provisioningSubmission;
                    const isSubmitted = app.status !== 'draft';
                    return (
                      <div
                        key={app.id}
                        className="rounded-xl border border-slate-800 bg-slate-950/80 p-4 space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <h3 className="text-sm font-bold text-white">
                              {app.institutionName || 'Unnamed Institution'}
                            </h3>
                            <p className="text-[11px] text-slate-400">
                              {app.schoolType || 'School'} · {app.country || 'Nigeria'}
                            </p>
                          </div>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                              isSubmitted
                                ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                : 'bg-slate-800 text-slate-300 border border-slate-700'
                            }`}
                          >
                            {isSubmitted ? <CheckCircle2 className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                            <span>{app.status.replace(/_/g, ' ')}</span>
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 space-y-1">
                          <div>Application ID: <span className="font-mono text-slate-300">{app.id}</span></div>
                          {submission?.requestReference && (
                            <div>
                              Reference: <span className="font-mono text-purple-300">{submission.requestReference}</span>
                            </div>
                          )}
                          {submission?.humanApprovalRequired && (
                            <p className="text-amber-300/90">
                              Pending mandatory Platform Administrator governance &amp; infrastructure approval.
                            </p>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {isWizardOpen && (
        <SchoolRegistrationWizard
          isOpen={isWizardOpen}
          initialCustomerToken={customerToken}
          initialCustomerEmail={customerProfile?.email || email}
          onClose={() => {
            setIsWizardOpen(false);
            if (customerToken) {
              void loadApplications(customerToken);
            }
          }}
        />
      )}
    </div>
  );
};
