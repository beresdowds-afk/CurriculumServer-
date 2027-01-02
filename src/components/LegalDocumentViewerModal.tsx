/**
 * Accessible, Domain-Aware Legal Document Viewer Modal & Auth Page Legal Links Bar
 *
 * Security & Design Invariants:
 *  - Renders structured legal sections strictly via safe React JSX (zero dangerouslySetInnerHTML).
 *  - Displays clear document title, version, effective date, jurisdiction, publication status,
 *    controller/processor disclosure, legal basis, downloadable PDF link, and data-rights contact.
 *  - Responsive across desktop, Android tablets, and mobile devices.
 */

import React from 'react';
import { Download, FileText, Mail, ShieldCheck, X } from 'lucide-react';
import type { LegalDocumentRecord, LegalDomain } from '../../packages/shared-types/src/legalPrivacyConsent';
import { legalPrivacyClient } from '../services/legalPrivacyClient';

const DOMAIN_LABELS: Record<LegalDomain, string> = {
  platform: 'Curriculum Server Platform',
  school_instance: 'Provisioned School Instance',
  teachers_suite: 'Independent Teachers Suite'
};

export interface LegalDocumentViewerModalProps {
  document: LegalDocumentRecord | null;
  onClose: () => void;
  schoolId?: string;
}

export const LegalDocumentViewerModal: React.FC<LegalDocumentViewerModalProps> = ({
  document,
  onClose,
  schoolId
}) => {
  if (!document) return null;

  const pdfUrl = legalPrivacyClient.getDocumentPdfUrl(
    document.domain,
    document.documentId,
    schoolId ?? document.schoolId ?? undefined
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="legal-doc-modal-title"
    >
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white text-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-4 sm:px-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-slate-500">
              <span>{DOMAIN_LABELS[document.domain]}</span>
              <span aria-hidden="true">&middot;</span>
              <span className="tabular-nums">Version {document.versionNumber}</span>
              <span aria-hidden="true">&middot;</span>
              <span>Jurisdiction {document.jurisdictionCode}</span>
              <span aria-hidden="true">&middot;</span>
              <span className="capitalize">{document.status.replace(/_/g, ' ')}</span>
            </div>
            <h2
              id="legal-doc-modal-title"
              className="mt-1 text-lg font-semibold tracking-tight text-slate-900"
            >
              {document.title}
            </h2>
            <p className="mt-1 text-xs text-slate-500 tabular-nums">
              Owner: {document.ownerEntityName} &middot; Effective {document.effectiveDate.slice(0, 10)}{' '}
              &middot; Review Due {document.reviewDate.slice(0, 10)}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href={pdfUrl}
              download
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" />
              <span>PDF</span>
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close legal document viewer"
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5 sm:px-6">
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs leading-relaxed text-slate-700 space-y-2">
            <div className="flex items-center gap-2 font-semibold text-slate-900">
              <ShieldCheck className="h-4 w-4 text-teal-700 shrink-0" />
              <span>Governance, Legal Basis &amp; Data Responsibility</span>
            </div>
            <p>{document.controllerRoleDescription}</p>
            <p className="text-slate-600 tabular-nums">
              Legal basis: <strong className="text-slate-900 capitalize">{document.legalBasis.replace(/_/g, ' ')}</strong>{' '}
              &middot; Classification:{' '}
              <strong className="text-slate-900 capitalize">{document.consentClassification.replace(/_/g, ' ')}</strong>{' '}
              &middot; SHA-256: <span className="font-mono">{document.contentHash.slice(0, 16)}</span>
            </p>
            {document.missingRequiredFields.length > 0 && (
              <p className="font-medium text-amber-800">
                Pending institutional fields: {document.missingRequiredFields.join(', ')}
              </p>
            )}
          </div>

          <div className="space-y-5">
            {document.sections.map(section => (
              <section key={section.sectionId} className="space-y-2">
                <h3 className="text-sm font-semibold text-slate-900">{section.heading}</h3>
                {section.paragraphs.map((paragraph, idx) => (
                  <p key={idx} className="text-sm leading-relaxed text-slate-700">
                    {paragraph}
                  </p>
                ))}
                {section.bulletPoints && section.bulletPoints.length > 0 && (
                  <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-slate-700">
                    {section.bulletPoints.map((bullet, idx) => (
                      <li key={idx}>{bullet}</li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-600 space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-slate-900">
              <Mail className="h-3.5 w-3.5 text-slate-500" />
              <span>Privacy &amp; Data-Rights Contact</span>
            </div>
            <p>
              Email:{' '}
              <a
                href={`mailto:${document.dataRightsContactEmail}`}
                className="font-medium text-teal-700 underline-offset-2 hover:underline"
              >
                {document.dataRightsContactEmail}
              </a>
            </p>
            {document.dataRightsContactAddress && <p>Address: {document.dataRightsContactAddress}</p>}
            <p className="text-[11px] text-slate-500 pt-1">
              Template {document.templateId}@{document.templateVersion} &middot; Automated generation does not constitute
              independent legal compliance certification.
            </p>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-5 py-3 sm:px-6">
          <span className="flex items-center gap-1.5 text-xs text-slate-500">
            <FileText className="h-3.5 w-3.5" />
            <span>Immutable version record</span>
          </span>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] rounded-lg bg-slate-900 px-4 text-xs font-semibold text-white transition hover:bg-slate-800"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

export interface AuthPageLegalLinksBarProps {
  domain: LegalDomain;
  documents: readonly LegalDocumentRecord[];
  contextLabel?: string;
  tone?: 'light' | 'dark';
  schoolId?: string;
}

export const AuthPageLegalLinksBar: React.FC<AuthPageLegalLinksBarProps> = ({
  domain,
  documents,
  contextLabel,
  tone = 'light',
  schoolId
}) => {
  const [selectedDoc, setSelectedDoc] = React.useState<LegalDocumentRecord | null>(null);

  if (documents.length === 0) return null;

  const linkClass =
    tone === 'dark'
      ? 'text-slate-300 hover:text-white underline decoration-slate-600 underline-offset-4 transition'
      : 'text-slate-600 hover:text-slate-900 underline decoration-slate-300 underline-offset-4 transition';

  const labelClass = tone === 'dark' ? 'text-slate-400' : 'text-slate-500';

  return (
    <>
      <nav
        aria-label={`${DOMAIN_LABELS[domain]} legal documentation`}
        data-legal-domain={domain}
        className="mt-4 border-t border-slate-200/20 pt-3 text-xs"
      >
        {contextLabel && <p className={`mb-1.5 font-medium ${labelClass}`}>{contextLabel}</p>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {documents.slice(0, 6).map(doc => (
            <button
              key={doc.documentId}
              type="button"
              onClick={() => setSelectedDoc(doc)}
              className={`min-h-[28px] text-left ${linkClass}`}
            >
              {doc.shortLabel}
            </button>
          ))}
        </div>
      </nav>
      <LegalDocumentViewerModal
        document={selectedDoc}
        onClose={() => setSelectedDoc(null)}
        schoolId={schoolId}
      />
    </>
  );
};
