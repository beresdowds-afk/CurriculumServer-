/**
 * Domain-Aware Legal & Privacy Portal Panel (F0-LDPCM)
 *
 * Reusable across all three strictly separated legal domains:
 *  - Domain A: Curriculum Server Platform (`domain="platform"`)
 *  - Domain B: Provisioned School Instances (`domain="school_instance"`, role-filtered)
 *  - Domain C: Independent Teachers Suite (`domain="teachers_suite"`, personal owner-scoped)
 *
 * Provides:
 *  - Current applicable published documents (with web viewer & downloadable PDF)
 *  - Pending re-acceptances / material legal update acknowledgements
 *  - Independently managed optional consent preferences & one-click withdrawal controls
 *  - Immutable append-only consent & acceptance history
 *  - Document version history
 *  - Privacy and data-rights contact details
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileText,
  History,
  Mail,
  RefreshCw,
  Search,
  ShieldCheck
} from 'lucide-react';
import type {
  ConsentPreferenceSummary,
  LegalAcceptanceConsentRecord,
  LegalDocumentRecord,
  LegalDomain,
  PendingReacceptanceItem
} from '../../packages/shared-types/src/legalPrivacyConsent';
import { legalPrivacyClient } from '../services/legalPrivacyClient';
import { LegalDocumentViewerModal } from './LegalDocumentViewerModal';

export interface LegalAndPrivacyPortalPanelProps {
  domain: LegalDomain;
  schoolId?: string;
  schoolName?: string;
  userRoleLabel?: string;
}

type PanelSubTab = 'documents' | 'consents' | 'history' | 'versions';

const DOMAIN_HEADINGS: Record<LegalDomain, { title: string; subtitle: string; defaultEmail: string }> = {
  platform: {
    title: 'Platform Legal & Data Privacy',
    subtitle:
      'Central Curriculum Server platform agreements, privacy disclosures, institutional DPA schedules, and data-rights procedures.',
    defaultEmail: 'privacy@curriculumserver.com'
  },
  school_instance: {
    title: 'School Legal & Privacy Center',
    subtitle:
      'Institution-specific terms, privacy notices, safeguarding policies, and granular consent preferences governed by your school as Data Controller.',
    defaultEmail: 'privacy@school.edu.ng'
  },
  teachers_suite: {
    title: 'Teachers Suite Legal & Privacy',
    subtitle:
      'Your independent personal-educator agreements, privacy notices, optional consent controls, and immutable acceptance history — strictly isolated from any school.',
    defaultEmail: 'teachers-privacy@curriculumserver.com'
  }
};

export const LegalAndPrivacyPortalPanel: React.FC<LegalAndPrivacyPortalPanelProps> = ({
  domain,
  schoolId,
  schoolName,
  userRoleLabel
}) => {
  const [subTab, setSubTab] = useState<PanelSubTab>('documents');
  const [documents, setDocuments] = useState<LegalDocumentRecord[]>([]);
  const [versionHistory, setVersionHistory] = useState<LegalDocumentRecord[]>([]);
  const [preferences, setPreferences] = useState<ConsentPreferenceSummary[]>([]);
  const [history, setHistory] = useState<LegalAcceptanceConsentRecord[]>([]);
  const [pendingReacceptances, setPendingReacceptances] = useState<PendingReacceptanceItem[]>([]);
  const [contactEmail, setContactEmail] = useState(DOMAIN_HEADINGS[domain].defaultEmail);

  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [activeDocument, setActiveDocument] = useState<LegalDocumentRecord | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      if (domain === 'teachers_suite') {
        const overview = await legalPrivacyClient.getTeachersSuiteOverview();
        setDocuments(overview.publishedDocuments);
        setVersionHistory(overview.versionHistory ?? overview.publishedDocuments);
        setPreferences(overview.preferences);
        setHistory(overview.history);
        setPendingReacceptances(overview.pendingReacceptances);
        if (overview.dataRightsContactEmail) setContactEmail(overview.dataRightsContactEmail);
      } else if (domain === 'school_instance') {
        if (schoolId) {
          try {
            const overview = await legalPrivacyClient.getSchoolUserOverview(schoolId);
            setDocuments(overview.publishedDocuments);
            setVersionHistory(overview.publishedDocuments);
            setPreferences(overview.preferences);
            setHistory(overview.history);
            setPendingReacceptances(overview.pendingReacceptances);
            if (overview.publishedDocuments[0]?.dataRightsContactEmail) {
              setContactEmail(overview.publishedDocuments[0].dataRightsContactEmail);
            }
          } catch {
            // Fallback to verified public school documents if user is browsing without active school bearer token
            const pub = await legalPrivacyClient.listPublicSchoolAuthDocuments({ schoolId });
            setDocuments(pub.documents);
            setVersionHistory(pub.documents);
            if (pub.documents[0]?.dataRightsContactEmail) {
              setContactEmail(pub.documents[0].dataRightsContactEmail);
            }
          }
        }
      } else {
        const docs = await legalPrivacyClient.listPlatformDocuments();
        setDocuments(docs);
        setVersionHistory(docs);
        if (docs[0]?.dataRightsContactEmail) {
          setContactEmail(docs[0].dataRightsContactEmail);
        }
        try {
          const personal = await legalPrivacyClient.getPlatformConsentHistory();
          setHistory(personal.history);
          setPendingReacceptances(personal.pendingReacceptances);
        } catch {
          // Unauthenticated public viewer sees published platform docs without personal history
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load legal documentation.');
    } finally {
      setLoading(false);
    }
  }, [domain, schoolId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const filteredDocuments = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return documents;
    return documents.filter(
      d =>
        d.title.toLowerCase().includes(q) ||
        d.shortLabel.toLowerCase().includes(q) ||
        d.summary.toLowerCase().includes(q) ||
        d.documentType.toLowerCase().includes(q)
    );
  }, [documents, search]);

  const handleToggleOptionalConsent = async (pref: ConsentPreferenceSummary) => {
    setMutatingId(pref.documentId);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      if (pref.currentlyGranted) {
        if (domain === 'teachers_suite') {
          await legalPrivacyClient.withdrawTeachersSuiteConsent({
            documentId: pref.documentId,
            withdrawalReason: 'Withdrawn by educator in Teachers Suite Legal & Privacy center.'
          });
        } else if (domain === 'school_instance' && schoolId) {
          await legalPrivacyClient.withdrawSchoolConsent(schoolId, {
            documentId: pref.documentId,
            withdrawalReason: 'Withdrawn by user in School Legal & Privacy center.'
          });
        }
        setNoticeMsg(`Optional consent withdrawn for "${pref.documentTitle}" and recorded in audit history.`);
      } else {
        if (domain === 'teachers_suite') {
          await legalPrivacyClient.recordTeachersSuiteConsent({
            documentId: pref.documentId,
            eventType: 'explicit_optional_consent',
            collectionMethod: 'portal_legal_center'
          });
        } else if (domain === 'school_instance' && schoolId) {
          await legalPrivacyClient.recordSchoolConsent(schoolId, {
            documentId: pref.documentId,
            eventType: 'explicit_optional_consent',
            collectionMethod: 'portal_legal_center'
          });
        }
        setNoticeMsg(`Optional consent granted for "${pref.documentTitle}" and recorded server-side.`);
      }
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update consent preference.');
    } finally {
      setMutatingId(null);
    }
  };

  const handleCompleteReacceptance = async (item: PendingReacceptanceItem) => {
    setMutatingId(item.documentId);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      if (domain === 'teachers_suite') {
        await legalPrivacyClient.recordTeachersSuiteConsent({
          documentId: item.documentId,
          eventType: item.requiredEventType,
          collectionMethod: 'reacceptance_prompt'
        });
      } else if (domain === 'school_instance' && schoolId) {
        await legalPrivacyClient.recordSchoolConsent(schoolId, {
          documentId: item.documentId,
          eventType: item.requiredEventType,
          collectionMethod: 'reacceptance_prompt'
        });
      } else {
        await legalPrivacyClient.recordPlatformAcceptance({
          documentId: item.documentId,
          eventType: item.requiredEventType,
          collectionMethod: 'reacceptance_prompt'
        });
      }
      setNoticeMsg(`Recorded acceptance for "${item.documentTitle}" (v${item.newVersionNumber}).`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to record acceptance.');
    } finally {
      setMutatingId(null);
    }
  };

  const meta = DOMAIN_HEADINGS[domain];

  return (
    <div className="space-y-6" data-legal-portal-domain={domain}>
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            {schoolName ? `${schoolName} — ${meta.title}` : meta.title}
          </h2>
          <p className="mt-1 text-sm text-slate-600">{meta.subtitle}</p>
          {userRoleLabel && (
            <p className="mt-1 text-xs text-slate-500">
              Showing documents applicable to your verified role: <strong className="text-slate-800">{userRoleLabel}</strong>
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => void loadData()}
          disabled={loading}
          className="inline-flex min-h-[40px] items-center gap-1.5 self-start rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Pending Re-acceptance Alert */}
      {pendingReacceptances.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 text-amber-700 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-amber-950">
                Action Required: Updated Legal Documentation ({pendingReacceptances.length})
              </h3>
              <p className="text-xs text-amber-900 mt-0.5">
                Please review and record your acceptance for the updated version(s) below. Previous accepted versions remain archived in your history.
              </p>
            </div>
          </div>
          <div className="space-y-2">
            {pendingReacceptances.map(item => (
              <div
                key={item.documentId}
                className="flex flex-col gap-2 rounded-lg border border-amber-200/80 bg-white p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="text-sm font-medium text-slate-900">{item.documentTitle}</div>
                  <div className="text-xs text-slate-600 tabular-nums">
                    New version {item.newVersionNumber}
                    {item.previousAcceptedVersion ? ` (previously accepted ${item.previousAcceptedVersion})` : ''}
                    {item.changeSummary ? ` · ${item.changeSummary}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={mutatingId === item.documentId}
                  onClick={() => void handleCompleteReacceptance(item)}
                  className="min-h-[38px] shrink-0 rounded-lg bg-slate-900 px-3.5 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
                >
                  {mutatingId === item.documentId ? 'Recording...' : 'Accept Updated Version'}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {errorMsg}
        </div>
      )}
      {noticeMsg && (
        <div className="rounded-lg border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-900">
          {noticeMsg}
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-slate-200">
        {(
          [
            { id: 'documents', label: `Current Documents (${documents.length})` },
            { id: 'consents', label: `Optional Consents (${preferences.length})` },
            { id: 'history', label: `Consent History (${history.length})` },
            { id: 'versions', label: `Version History (${versionHistory.length})` }
          ] as Array<{ id: PanelSubTab; label: string }>
        ).map(tab => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setSubTab(tab.id)}
            className={`min-h-[42px] border-b-2 px-4 text-sm font-medium transition ${
              subTab === tab.id
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: CURRENT PUBLISHED DOCUMENTS */}
      {subTab === 'documents' && (
        <div className="space-y-4">
          <div className="relative max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Filter documents by title or policy..."
              className="w-full min-h-[42px] rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
            />
          </div>

          {filteredDocuments.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
              {loading ? 'Loading legal documents...' : 'No published legal documents available for this domain.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {filteredDocuments.map(doc => {
                const pdfUrl = legalPrivacyClient.getDocumentPdfUrl(
                  domain,
                  doc.documentId,
                  schoolId ?? doc.schoolId ?? undefined
                );
                return (
                  <article
                    key={doc.documentId}
                    className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2 text-xs text-slate-500 tabular-nums">
                        <span className="capitalize">{doc.consentClassification.replace(/_/g, ' ')}</span>
                        <span>
                          v{doc.versionNumber} &middot; {doc.jurisdictionCode}
                        </span>
                      </div>
                      <h3 className="mt-1.5 text-sm font-semibold text-slate-900">{doc.title}</h3>
                      <p className="mt-1 text-xs leading-relaxed text-slate-600">{doc.summary}</p>
                      <p className="mt-2 text-[11px] text-slate-500 tabular-nums">
                        Effective {doc.effectiveDate.slice(0, 10)} &middot; Legal basis:{' '}
                        <span className="capitalize">{doc.legalBasis.replace(/_/g, ' ')}</span>
                      </p>
                    </div>
                    <div className="mt-4 flex items-center gap-2 border-t border-slate-100 pt-3">
                      <button
                        type="button"
                        onClick={() => setActiveDocument(doc)}
                        className="inline-flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white transition hover:bg-slate-800"
                      >
                        <FileText className="h-3.5 w-3.5" />
                        <span>Read Document</span>
                      </button>
                      <a
                        href={pdfUrl}
                        download
                        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>PDF</span>
                      </a>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: INDEPENDENT OPTIONAL CONSENT PREFERENCES */}
      {subTab === 'consents' && (
        <div className="space-y-3">
          <p className="text-xs text-slate-600">
            Optional consents are strictly separate from mandatory terms of use and default to off. Granting or withdrawing an optional consent is recorded append-only on the server and never degrades core service access.
          </p>
          {preferences.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
              No optional consent forms are configured for this role or domain.
            </div>
          ) : (
            <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
              {preferences.map(pref => (
                <div
                  key={pref.documentId}
                  className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">{pref.documentTitle}</h3>
                      <span className="text-xs text-slate-500 tabular-nums">v{pref.documentVersion}</span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-600">
                      Status:{' '}
                      <strong className={pref.currentlyGranted ? 'text-teal-700' : 'text-slate-700'}>
                        {pref.currentlyGranted ? 'Granted (Opted In)' : 'Not Granted / Withdrawn'}
                      </strong>
                      {pref.lastOccurredAt && (
                        <span className="tabular-nums"> &middot; Updated {pref.lastOccurredAt.slice(0, 10)}</span>
                      )}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={mutatingId === pref.documentId}
                    onClick={() => void handleToggleOptionalConsent(pref)}
                    className={`min-h-[40px] shrink-0 rounded-lg px-4 text-xs font-semibold transition disabled:opacity-50 ${
                      pref.currentlyGranted
                        ? 'border border-red-300 bg-white text-red-700 hover:bg-red-50'
                        : 'bg-teal-700 text-white hover:bg-teal-800'
                    }`}
                  >
                    {mutatingId === pref.documentId
                      ? 'Saving...'
                      : pref.currentlyGranted
                        ? 'Withdraw Consent'
                        : 'Grant Optional Consent'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: IMMUTABLE CONSENT & ACCEPTANCE HISTORY */}
      {subTab === 'history' && (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          {history.length === 0 ? (
            <div className="p-6 text-sm text-slate-500">
              No recorded acceptance or consent events yet for your authenticated identity in this domain.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Timestamp</th>
                    <th className="px-4 py-3 font-semibold">Document</th>
                    <th className="px-4 py-3 font-semibold">Event Type</th>
                    <th className="px-4 py-3 font-semibold">Version &amp; Hash</th>
                    <th className="px-4 py-3 font-semibold">Method</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700">
                  {history.map(ev => (
                    <tr key={ev.eventId}>
                      <td className="whitespace-nowrap px-4 py-3 tabular-nums">
                        {ev.occurredAt.replace('T', ' ').slice(0, 19)} UTC
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-900">{ev.documentType}</td>
                      <td className="px-4 py-3 capitalize">
                        <span className={ev.granted ? 'text-teal-800' : 'text-red-700'}>
                          {ev.eventType.replace(/_/g, ' ')}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono tabular-nums text-[11px]">
                        v{ev.documentVersion} &middot; {ev.documentHash.slice(0, 12)}
                      </td>
                      <td className="px-4 py-3 capitalize">{ev.collectionMethod.replace(/_/g, ' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: DOCUMENT VERSION HISTORY */}
      {subTab === 'versions' && (
        <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
          {versionHistory.map(doc => (
            <div
              key={doc.documentId}
              className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                  <History className="h-3.5 w-3.5 text-slate-400" />
                  <span>{doc.title}</span>
                </div>
                <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                  Version {doc.versionNumber} &middot; Status:{' '}
                  <span className="capitalize">{doc.status.replace(/_/g, ' ')}</span> &middot; Effective{' '}
                  {doc.effectiveDate.slice(0, 10)} &middot; Hash {doc.contentHash.slice(0, 12)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActiveDocument(doc)}
                className="min-h-[36px] shrink-0 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Inspect Version
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Data Rights & Privacy Contact Card */}
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 font-semibold text-slate-900">
            <ShieldCheck className="h-4 w-4 text-teal-700" />
            <span>Data Protection &amp; Data-Subject Rights Contact</span>
          </div>
          <p>
            To submit an access, rectification, erasure, portability, or privacy complaint request, contact{' '}
            <a href={`mailto:${contactEmail}`} className="font-semibold text-teal-700 underline-offset-2 hover:underline">
              {contactEmail}
            </a>
            .
          </p>
        </div>
        <div className="flex items-center gap-1.5 text-slate-500 shrink-0">
          <CheckCircle2 className="h-3.5 w-3.5 text-teal-700" />
          <Mail className="h-3.5 w-3.5" />
          <span>Server-verified records</span>
        </div>
      </div>

      <LegalDocumentViewerModal
        document={activeDocument}
        onClose={() => setActiveDocument(null)}
        schoolId={schoolId}
      />
    </div>
  );
};
