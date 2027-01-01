import React, { useEffect, useState } from 'react';
import { BookOpen, CheckCircle2, MessageSquare, RefreshCw, ShieldCheck } from 'lucide-react';
import type { F18StudentPublicationRecord } from '../../packages/shared-types/src/teachersSuite';
import { teachersSuiteClient } from '../services/teachersSuiteClient';

interface StudentF18LectureNotesLibraryProps {
  studentId: string;
  tenantId: string;
  schoolId: string;
  classGrade: string;
  academicSession?: string;
  schoolStudentSessionToken?: string;
}

export const StudentF18LectureNotesLibrary: React.FC<StudentF18LectureNotesLibraryProps> = ({
  studentId,
  tenantId,
  schoolId,
  classGrade,
  academicSession = '2025/2026',
  schoolStudentSessionToken
}) => {
  const [publications, setPublications] = useState<F18StudentPublicationRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // WhatsApp Destination & NDPA Consent state (student vs authorized guardian)
  const [showConsentPanel, setShowConsentPanel] = useState(false);
  const [ownerType, setOwnerType] = useState<'student' | 'guardian'>('guardian');
  const [guardianId, setGuardianId] = useState('');
  const [guardianName, setGuardianName] = useState('');
  const [guardianRelationship, setGuardianRelationship] = useState<'mother' | 'father' | 'legal_guardian' | 'self'>('mother');
  const [phoneE164, setPhoneE164] = useState('');
  const [pendingDestId, setPendingDestId] = useState<string | null>(null);
  const [verificationCode, setVerificationCode] = useState('');
  const [consentNotice, setConsentNotice] = useState('');
  const [consentError, setConsentError] = useState('');
  const [submittingConsent, setSubmittingConsent] = useState(false);

  const loadLibrary = async () => {
    setLoading(true);
    try {
      const items = await teachersSuiteClient.listStudentLibraryF18({
        schoolStudentSessionToken
      });
      setPublications(items);
      if (items.length > 0 && !selectedId) {
        setSelectedId(items[0].publicationId);
      }
    } catch {
      setPublications([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadLibrary();
  }, [studentId, tenantId, schoolId, classGrade, academicSession, schoolStudentSessionToken]);

  const handleRegisterDestination = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmittingConsent(true);
    setConsentError('');
    setConsentNotice('');
    try {
      const res = await teachersSuiteClient.registerEcdDestination({
        tenantId,
        schoolId,
        studentId,
        destinationOwnerType: ownerType,
        guardianId: ownerType === 'guardian' ? guardianId.trim() : null,
        guardianRelationship: ownerType === 'guardian' ? guardianRelationship : null,
        phoneE164: phoneE164.trim()
      });
      setPendingDestId(res.destination.id);
      setConsentNotice(`Verification code requested for ${res.destination.phoneMasked}. Enter the OTP code to confirm ownership.`);
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : 'Could not register WhatsApp destination.');
    } finally {
      setSubmittingConsent(false);
    }
  };

  const handleVerifyAndConsent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingDestId) return;
    setSubmittingConsent(true);
    setConsentError('');
    setConsentNotice('');
    try {
      await teachersSuiteClient.verifyEcdDestination({
        tenantId,
        destinationId: pendingDestId,
        verificationCode: verificationCode.trim()
      });
      await teachersSuiteClient.recordEcdConsent({
        tenantId,
        schoolId,
        studentId,
        consentingPersonId: ownerType === 'guardian' ? guardianId.trim() : studentId,
        consentingPersonName: ownerType === 'guardian' ? (guardianName.trim() || 'Authorized Guardian') : `Student ${studentId}`,
        relationshipToStudent: ownerType === 'guardian' ? (guardianRelationship === 'self' ? 'legal_guardian' : guardianRelationship) : 'self',
        destinationId: pendingDestId,
        channel: 'whatsapp',
        consentSource: ownerType === 'guardian' ? 'guardian_portal' : 'student_portal'
      });
      setConsentNotice('WhatsApp destination verified and explicit NDPA educational consent recorded.');
      setPendingDestId(null);
      setVerificationCode('');
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : 'Verification or consent update failed.');
    } finally {
      setSubmittingConsent(false);
    }
  };

  const activePub = publications.find(p => p.publicationId === selectedId) || publications[0] || null;

  return (
    <section className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-teal-700" />
            F18 Student Lecture Notes Library
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Approved lecture notes published for {classGrade} ({academicSession}) &middot; Strictly scoped to your school
            and class.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowConsentPanel(v => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-teal-200 bg-teal-50/70 text-xs font-semibold text-teal-800 hover:bg-teal-100/60"
          >
            <MessageSquare className="w-3.5 h-3.5" />
            WhatsApp Delivery &amp; Consent
          </button>
          <button
            type="button"
            onClick={() => void loadLibrary()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {showConsentPanel && (
        <div className="rounded-xl border border-teal-200 bg-teal-50/40 p-4 space-y-3 text-xs">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h4 className="font-semibold text-slate-900">Verified WhatsApp Learning Delivery &amp; NDPA Consent</h4>
              <p className="text-slate-600 mt-0.5">
                Lesson notes are delivered strictly via private 1-to-1 WhatsApp messages to a verified student or authorized parent/guardian number with explicit opt-in consent.
              </p>
            </div>
          </div>

          {consentError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">{consentError}</div>
          )}
          {consentNotice && (
            <div className="rounded-lg border border-teal-200 bg-white px-3 py-2 text-teal-800 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>{consentNotice}</span>
            </div>
          )}

          {!pendingDestId ? (
            <form onSubmit={e => void handleRegisterDestination(e)} className="grid grid-cols-1 md:grid-cols-4 gap-2.5">
              <select
                value={ownerType}
                onChange={e => setOwnerType(e.target.value as 'student' | 'guardian')}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-slate-800"
              >
                <option value="guardian">Authorized Parent / Guardian</option>
                <option value="student">Student Own WhatsApp (Adult)</option>
              </select>
              {ownerType === 'guardian' && (
                <>
                  <input
                    type="text"
                    required
                    value={guardianId}
                    onChange={e => setGuardianId(e.target.value)}
                    placeholder="Authorized Guardian ID"
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-slate-800"
                  />
                  <input
                    type="text"
                    required
                    value={guardianName}
                    onChange={e => setGuardianName(e.target.value)}
                    placeholder="Guardian Full Name"
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-slate-800"
                  />
                  <select
                    value={guardianRelationship}
                    onChange={e => setGuardianRelationship(e.target.value as 'mother' | 'father' | 'legal_guardian' | 'self')}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-slate-800"
                  >
                    <option value="mother">Mother</option>
                    <option value="father">Father</option>
                    <option value="legal_guardian">Legal Guardian</option>
                  </select>
                </>
              )}
              <input
                type="tel"
                required
                value={phoneE164}
                onChange={e => setPhoneE164(e.target.value)}
                placeholder="WhatsApp (+2348012345678)"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-slate-800"
              />
              <button
                type="submit"
                disabled={submittingConsent}
                className="rounded-lg bg-teal-700 px-3 py-2 font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
              >
                {submittingConsent ? 'Registering...' : 'Register & Send OTP'}
              </button>
            </form>
          ) : (
            <form onSubmit={e => void handleVerifyAndConsent(e)} className="flex flex-wrap items-center gap-2.5">
              <input
                type="text"
                required
                value={verificationCode}
                onChange={e => setVerificationCode(e.target.value)}
                placeholder="6-digit WhatsApp Verification Code"
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-800"
              />
              <button
                type="submit"
                disabled={submittingConsent}
                className="rounded-lg bg-slate-900 px-3.5 py-2 font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {submittingConsent ? 'Verifying...' : 'Verify Number & Grant NDPA Opt-In'}
              </button>
            </form>
          )}
        </div>
      )}

      {publications.length === 0 ? (
        <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600 flex items-center gap-2.5">
          <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0" />
          <span>
            No F18 Student Lecture Notes have been published for {classGrade} ({academicSession}) yet. Once your subject
            teacher approves and publishes from Teacher&apos;s Suite, they appear here automatically.
          </span>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
          <div className="md:col-span-5 space-y-2">
            {publications.map(pub => (
              <button
                key={pub.publicationId}
                type="button"
                onClick={() => setSelectedId(pub.publicationId)}
                className={`w-full text-left p-3 rounded-xl border transition-colors ${
                  activePub?.publicationId === pub.publicationId
                    ? 'border-teal-700 bg-teal-50/50'
                    : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div className="text-xs font-bold text-slate-900">{pub.title}</div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  {pub.subject} &middot; {pub.term} &middot; v{pub.publicationVersion}
                </div>
              </button>
            ))}
          </div>

          {activePub && (
            <div className="md:col-span-7 p-4 rounded-xl bg-stone-50 border border-slate-200 space-y-3 text-xs">
              <div>
                <h4 className="text-sm font-bold text-slate-900">{activePub.title}</h4>
                <p className="text-slate-600 mt-1">{activePub.approvedSnapshot.overview}</p>
              </div>
              <div>
                <div className="font-semibold text-slate-900 mb-1">Key Explanations</div>
                <div className="space-y-1.5">
                  {activePub.approvedSnapshot.keyConceptsAndExplanations.map((c, idx) => (
                    <div key={idx} className="p-2.5 rounded-lg bg-white border border-slate-200">
                      <div className="font-semibold text-slate-800">{c.heading}</div>
                      <p className="text-slate-600 mt-0.5">{c.explanation}</p>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <div className="font-semibold text-slate-900 mb-1">Summary Takeaways</div>
                <ul className="list-disc pl-4 space-y-0.5 text-slate-700">
                  {activePub.approvedSnapshot.summaryTakeaways.map((t, idx) => (
                    <li key={idx}>{t}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
