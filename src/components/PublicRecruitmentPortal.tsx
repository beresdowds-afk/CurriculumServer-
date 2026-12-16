import React, { useCallback, useEffect, useState } from 'react';
import { Briefcase, CheckCircle2, FileUp, Search, XCircle } from 'lucide-react';
import type { PublicVacancySummary } from '../../packages/shared-types/src/hrManagement';
import { unifiedApiClient } from '../services/unifiedApiClient';

export interface PublicRecruitmentPortalProps {
  tenantId: string;
  applicationInstanceId: string;
  initialPortalData?: {
    schoolDisplayName: string;
    headline: string;
    brandPrimaryColor: string;
    brandAccentColor: string;
    portalEnabled: boolean;
    vacancies: PublicVacancySummary[];
  };
}

export const PublicRecruitmentPortal: React.FC<PublicRecruitmentPortalProps> = ({
  tenantId,
  applicationInstanceId,
  initialPortalData
}) => {
  const [portal, setPortal] = useState(initialPortalData ?? null);
  const [loading, setLoading] = useState(!initialPortalData);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'vacancies' | 'apply' | 'track'>('vacancies');
  const [selectedVacancy, setSelectedVacancy] = useState<PublicVacancySummary | null>(null);

  // Application form fields
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [qualification, setQualification] = useState('');
  const [yearsExperience, setYearsExperience] = useState('2');
  const [coverNote, setCoverNote] = useState('');
  const [consentComms, setConsentComms] = useState(true);
  const [consentData, setConsentData] = useState(false);
  const [cvFile, setCvFile] = useState<{ fileName: string; mimeType: string; contentBase64: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [receipt, setReceipt] = useState<{
    referenceNumber: string;
    trackingSecret: string;
    stage: string;
  } | null>(null);

  // Tracking / Withdraw fields
  const [trackRef, setTrackRef] = useState('');
  const [trackSecret, setTrackSecret] = useState('');
  const [trackResult, setTrackResult] = useState<{
    referenceNumber: string;
    vacancyTitle: string;
    stage: string;
    submittedAt: string;
    updatedAt: string;
    withdrawnAt: string | null;
  } | null>(null);

  const loadPortal = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await unifiedApiClient.getPublicHrPortal(tenantId, applicationInstanceId);
      setPortal(data);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Unable to load this school recruitment portal.');
    } finally {
      setLoading(false);
    }
  }, [tenantId, applicationInstanceId]);

  useEffect(() => {
    if (!initialPortalData) {
      void loadPortal();
    }
  }, [initialPortalData, loadPortal]);

  const handleCvSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setCvFile(null);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const base64 = raw.includes(',') ? raw.split(',')[1] : raw;
      setCvFile({
        fileName: file.name,
        mimeType: file.type || 'application/pdf',
        contentBase64: base64
      });
    };
    reader.readAsDataURL(file);
  };

  const handleSubmitApplication = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedVacancy) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await unifiedApiClient.submitPublicHrApplication(applicationInstanceId, {
        tenantId,
        vacancyId: selectedVacancy.id,
        fullName: `${firstName.trim()} ${lastName.trim()}`.trim(),
        email: email.trim(),
        phone: phone.trim(),
        qualifications: qualification.trim() ? [qualification.trim()] : [],
        experienceYears: Number(yearsExperience) || 0,
        coverLetter: coverNote.trim() || undefined,
        communicationConsent: consentComms,
        documents: cvFile
          ? [{ category: 'cv_resume', ...cvFile }]
          : []
      });
      setReceipt({
        referenceNumber: result.application.referenceNumber,
        trackingSecret: result.trackingSecret,
        stage: result.application.stage
      });
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Application submission failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleTrack = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const result = await unifiedApiClient.trackPublicHrApplication(applicationInstanceId, {
        tenantId,
        referenceNumber: trackRef.trim(),
        trackingSecret: trackSecret.trim()
      });
      setTrackResult(result);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not verify application reference and secret.');
      setTrackResult(null);
    } finally {
      setSubmitting(false);
    }
  };

  const handleWithdraw = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await unifiedApiClient.withdrawPublicHrApplication(applicationInstanceId, {
        tenantId,
        referenceNumber: trackRef.trim(),
        trackingSecret: trackSecret.trim()
      });
      setTrackResult(prev =>
        prev ? { ...prev, stage: res.stage, withdrawnAt: res.withdrawnAt } : null
      );
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not withdraw application.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-5xl mx-auto px-6 py-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              School Careers Portal
            </div>
            <h1 className="mt-1 text-2xl font-semibold text-slate-900">
              {portal?.schoolDisplayName || 'School Recruitment Portal'}
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              {portal?.headline || 'Explore current teaching and non-teaching opportunities directly with this school.'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setView('vacancies');
                setReceipt(null);
              }}
              className={`px-3.5 py-2 text-sm font-medium rounded-md ${
                view === 'vacancies' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              Open Roles
            </button>
            <button
              type="button"
              onClick={() => setView('track')}
              className={`px-3.5 py-2 text-sm font-medium rounded-md ${
                view === 'track' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              Track Application
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-6 py-8">
        {error && (
          <div role="alert" className="mb-6 p-4 rounded-md bg-rose-50 border border-rose-200 text-sm text-rose-800">
            {error}
          </div>
        )}

        {loading && (
          <div className="bg-white border border-slate-200 rounded-lg p-8 text-sm text-slate-500">
            Loading school vacancies...
          </div>
        )}

        {/* VACANCIES LIST */}
        {!loading && view === 'vacancies' && (
          <section className="space-y-4">
            {!portal || portal.vacancies.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-lg p-8 text-sm text-slate-600">
                There are currently no published vacancies at this school. Please check back later.
              </div>
            ) : (
              portal.vacancies.map(vacancy => (
                <article
                  key={vacancy.id}
                  className="bg-white border border-slate-200 rounded-lg p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4"
                >
                  <div>
                    <div className="flex items-center gap-2 text-xs text-slate-500 uppercase tracking-wide">
                      <Briefcase className="w-3.5 h-3.5" />
                      <span>{vacancy.employmentCategory}</span>
                      <span>·</span>
                      <span>{vacancy.employmentType}</span>
                    </div>
                    <h2 className="mt-1 text-lg font-semibold text-slate-900">{vacancy.title}</h2>
                    <p className="mt-1 text-sm text-slate-600">{vacancy.description}</p>
                    {vacancy.closesAt && (
                      <p className="mt-2 text-xs text-slate-500">Closing date: {vacancy.closesAt}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedVacancy(vacancy);
                      setReceipt(null);
                      setView('apply');
                    }}
                    className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 flex-shrink-0"
                  >
                    Apply Now
                  </button>
                </article>
              ))
            )}
          </section>
        )}

        {/* APPLICATION FORM */}
        {!loading && view === 'apply' && selectedVacancy && (
          <section className="bg-white border border-slate-200 rounded-lg p-6">
            {receipt ? (
              <div className="space-y-4">
                <div className="flex items-center gap-2 text-emerald-700 font-semibold">
                  <CheckCircle2 className="w-5 h-5" />
                  Application Received by {portal?.schoolDisplayName}
                </div>
                <p className="text-sm text-slate-600">
                  Save your reference number and tracking secret below. Your application belongs strictly to this school and does not create a school staff login unless an employment offer is formally approved, accepted, and onboarded.
                </p>
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-2 text-sm">
                  <div>
                    <span className="text-slate-500">Reference Number: </span>
                    <span className="font-mono font-semibold text-slate-900">{receipt.referenceNumber}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Tracking Secret: </span>
                    <span className="font-mono font-semibold text-slate-900">{receipt.trackingSecret}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Current Stage: </span>
                    <span className="font-medium text-slate-900">{receipt.stage}</span>
                  </div>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmitApplication} className="space-y-5">
                <div>
                  <h2 className="text-lg font-semibold text-slate-900">Apply for {selectedVacancy.title}</h2>
                  <p className="text-sm text-slate-600 mt-1">
                    Submit your details directly to {portal?.schoolDisplayName}. Uploaded documents are validated and scanned before review.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="pub-first-name" className="block text-xs font-medium text-slate-700 mb-1">
                      First Name
                    </label>
                    <input
                      id="pub-first-name"
                      type="text"
                      required
                      value={firstName}
                      onChange={e => setFirstName(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label htmlFor="pub-last-name" className="block text-xs font-medium text-slate-700 mb-1">
                      Last Name
                    </label>
                    <input
                      id="pub-last-name"
                      type="text"
                      required
                      value={lastName}
                      onChange={e => setLastName(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label htmlFor="pub-email" className="block text-xs font-medium text-slate-700 mb-1">
                      Email Address
                    </label>
                    <input
                      id="pub-email"
                      type="email"
                      required
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label htmlFor="pub-phone" className="block text-xs font-medium text-slate-700 mb-1">
                      Phone Number
                    </label>
                    <input
                      id="pub-phone"
                      type="tel"
                      value={phone}
                      onChange={e => setPhone(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label htmlFor="pub-qual" className="block text-xs font-medium text-slate-700 mb-1">
                      Highest Qualification
                    </label>
                    <input
                      id="pub-qual"
                      type="text"
                      value={qualification}
                      onChange={e => setQualification(e.target.value)}
                      placeholder="e.g., B.Ed Mathematics, TRCN"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label htmlFor="pub-exp" className="block text-xs font-medium text-slate-700 mb-1">
                      Years of Experience
                    </label>
                    <input
                      id="pub-exp"
                      type="number"
                      min={0}
                      max={60}
                      value={yearsExperience}
                      onChange={e => setYearsExperience(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="pub-cover" className="block text-xs font-medium text-slate-700 mb-1">
                    Cover Note
                  </label>
                  <textarea
                    id="pub-cover"
                    rows={3}
                    value={coverNote}
                    onChange={e => setCoverNote(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>

                <div>
                  <label htmlFor="pub-cv" className="block text-xs font-medium text-slate-700 mb-1">
                    Curriculum Vitae (PDF or DOCX)
                  </label>
                  <div className="flex items-center gap-3">
                    <FileUp className="w-4 h-4 text-slate-500" />
                    <input
                      id="pub-cv"
                      type="file"
                      accept=".pdf,.docx,.txt"
                      onChange={handleCvSelected}
                      className="text-sm text-slate-700"
                    />
                  </div>
                </div>

                <div className="space-y-2 pt-2 border-t border-slate-200 text-sm text-slate-700">
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={consentComms}
                      onChange={e => setConsentComms(e.target.checked)}
                      className="mt-1"
                    />
                    <span>I consent to receive recruitment updates from this school via email or messaging.</span>
                  </label>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      required
                      checked={consentData}
                      onChange={e => setConsentData(e.target.checked)}
                      className="mt-1"
                    />
                    <span>
                      I consent to this school processing my application records solely for its recruitment process.
                    </span>
                  </label>
                </div>

                <div className="flex items-center gap-3">
                  <button
                    type="submit"
                    disabled={submitting}
                    className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
                  >
                    Submit Application
                  </button>
                  <button
                    type="button"
                    onClick={() => setView('vacancies')}
                    className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md"
                  >
                    Back to Vacancies
                  </button>
                </div>
              </form>
            )}
          </section>
        )}

        {/* TRACK & WITHDRAW */}
        {!loading && view === 'track' && (
          <section className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Track or Withdraw Application</h2>
              <p className="text-sm text-slate-600 mt-1">
                Enter the reference number and tracking secret provided when you submitted your application to this school.
              </p>
            </div>
            <form onSubmit={handleTrack} className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <input
                type="text"
                required
                aria-label="Application Reference Number"
                placeholder="Reference Number"
                value={trackRef}
                onChange={e => setTrackRef(e.target.value)}
                className="px-3 py-2 text-sm border border-slate-300 rounded-md font-mono"
              />
              <input
                type="password"
                required
                aria-label="Tracking Secret"
                placeholder="Tracking Secret"
                value={trackSecret}
                onChange={e => setTrackSecret(e.target.value)}
                className="px-3 py-2 text-sm border border-slate-300 rounded-md font-mono"
              />
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
              >
                <Search className="w-4 h-4" /> Check Status
              </button>
            </form>

            {trackResult && (
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-2 text-sm">
                <div className="font-semibold text-slate-900">{trackResult.vacancyTitle}</div>
                <div>Reference: <span className="font-mono">{trackResult.referenceNumber}</span></div>
                <div>Current Stage: <span className="font-medium">{trackResult.stage}</span></div>
                <div>Submitted: {trackResult.submittedAt}</div>
                {trackResult.stage !== 'withdrawn' && trackResult.stage !== 'onboarded' && (
                  <button
                    type="button"
                    onClick={() => void handleWithdraw()}
                    disabled={submitting}
                    className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded hover:bg-rose-100"
                  >
                    <XCircle className="w-3.5 h-3.5" /> Withdraw Application
                  </button>
                )}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
};

export default PublicRecruitmentPortal;
