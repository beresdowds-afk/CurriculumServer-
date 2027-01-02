/**
 * F0-LDPCM Deterministic Document Generation, Safe Web/PDF Rendering,
 * Content Hashing & Continuous Legal Maintenance Impact Engine
 *
 * Governance Guarantees:
 *  - Deterministic template rendering using verified variables only.
 *  - NEVER fabricates missing school institutional fields — marks missing
 *    required fields explicitly and prevents premature "approved/published" claims.
 *  - Produces SHA-256 content hashes over canonical rendered structure.
 *  - Generates clean escaped HTML (for archival export) AND valid downloadable
 *    multi-page PDF 1.4 documents without external binary dependencies.
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  DocumentChangeImpactAnalysis,
  DocumentChangeImpactLevel,
  JurisdictionComplianceProfile,
  LegalDocumentRecord,
  LegalDocumentStatus,
  LegalDocumentTemplate,
  StructuredLegalSection
} from '../../packages/shared-types/src/legalPrivacyConsent';

export interface DocumentRenderContext {
  readonly ownerEntityName: string;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string | null;
  readonly jurisdiction: JurisdictionComplianceProfile;
  readonly variables: Readonly<Record<string, string | null | undefined>>;
  readonly dataRightsContactEmail: string;
  readonly dataRightsContactAddress: string | null;
  readonly versionNumber?: string;
  readonly versionSequence?: number;
  readonly effectiveDate?: string;
  readonly changeImpactLevel?: DocumentChangeImpactLevel;
  readonly changeSummary?: string | null;
  readonly initialStatus?: LegalDocumentStatus;
}

const VARIABLE_TOKEN_REGEX = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

function substituteVariables(
  rawText: string,
  variables: Readonly<Record<string, string>>,
  missingSet: Set<string>,
  requiredVars: ReadonlySet<string>
): string {
  return rawText.replace(VARIABLE_TOKEN_REGEX, (_match, key: string) => {
    const val = variables[key];
    if (val && val.trim().length > 0) {
      return val.trim();
    }
    if (requiredVars.has(key)) {
      missingSet.add(key);
      return `[PENDING INSTITUTIONAL COMPLETION: ${key}]`;
    }
    return '[Not Configured / Optional]';
  });
}

export function computeLegalDocumentHash(input: {
  domain: string;
  documentType: string;
  versionNumber: string;
  jurisdictionCode: string;
  title: string;
  ownerEntityName: string;
  sections: readonly StructuredLegalSection[];
}): string {
  const canonicalPayload = JSON.stringify({
    domain: input.domain,
    documentType: input.documentType,
    versionNumber: input.versionNumber,
    jurisdictionCode: input.jurisdictionCode,
    title: input.title,
    ownerEntityName: input.ownerEntityName,
    sections: input.sections.map(s => ({
      sectionId: s.sectionId,
      heading: s.heading,
      paragraphs: s.paragraphs,
      bulletPoints: s.bulletPoints ?? []
    }))
  });
  return createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

export function generateLegalDocumentFromTemplate(
  template: LegalDocumentTemplate,
  context: DocumentRenderContext
): LegalDocumentRecord {
  const nowIso = new Date().toISOString();
  const effectiveDate = context.effectiveDate ?? nowIso;
  const reviewDate = new Date(
    new Date(effectiveDate).getTime() + template.reviewCycleDays * 24 * 60 * 60 * 1000
  ).toISOString();

  const mergedVariables: Record<string, string> = {
    jurisdictionCode: context.jurisdiction.jurisdictionCode,
    jurisdictionName: context.jurisdiction.subnationalRegion
      ? `${context.jurisdiction.subnationalRegion}, ${context.jurisdiction.countryName}`
      : context.jurisdiction.countryName,
    primaryDataProtectionLaw: context.jurisdiction.primaryDataProtectionLaw,
    regulatoryAuthority: context.jurisdiction.regulatoryAuthority,
    regulatoryAuthorityWebsite: context.jurisdiction.regulatoryAuthorityWebsite,
    childConsentAgeThreshold: String(context.jurisdiction.childConsentAgeThreshold),
    breachNotificationWindowHours: String(context.jurisdiction.breachNotificationWindowHours),
    electronicCommunicationsStatute: context.jurisdiction.electronicCommunicationsStatute,
    educationAndChildProtectionFramework: context.jurisdiction.educationAndChildProtectionFramework,
    crossBorderTransferRequirement: context.jurisdiction.crossBorderTransferRequirement,
    dataRightsContactEmail: context.dataRightsContactEmail,
    platformOperatorName: 'Curriculum Server Platform Operator',
    platformOperatorAddress: 'Curriculum Server Legal & Data Governance Office',
    tenantId: context.tenantId ?? 'N/A',
    schoolId: context.schoolId ?? 'N/A',
    applicationInstanceId: context.applicationInstanceId ?? 'N/A'
  };

  for (const [k, v] of Object.entries(context.variables)) {
    if (typeof v === 'string' && v.trim().length > 0) {
      mergedVariables[k] = v.trim();
    }
  }

  const requiredSet = new Set(template.requiredInstitutionalVariables);
  const missingRequiredSet = new Set<string>();

  // Explicitly validate every required institutional variable up front so nothing is silently dropped
  for (const reqKey of requiredSet) {
    if (!mergedVariables[reqKey] || mergedVariables[reqKey].trim().length === 0) {
      missingRequiredSet.add(reqKey);
    }
  }

  const title = substituteVariables(template.title, mergedVariables, missingRequiredSet, requiredSet);
  const summary = substituteVariables(template.summary, mergedVariables, missingRequiredSet, requiredSet);
  const controllerRoleDescription = substituteVariables(
    template.controllerRoleDescription,
    mergedVariables,
    missingRequiredSet,
    requiredSet
  );

  const sections: StructuredLegalSection[] = template.sections.map(sec => ({
    ...sec,
    heading: substituteVariables(sec.heading, mergedVariables, missingRequiredSet, requiredSet),
    paragraphs: sec.paragraphs.map(p =>
      substituteVariables(p, mergedVariables, missingRequiredSet, requiredSet)
    ),
    bulletPoints: sec.bulletPoints
      ? sec.bulletPoints.map(b =>
          substituteVariables(b, mergedVariables, missingRequiredSet, requiredSet)
        )
      : undefined
  }));

  const missingRequiredFields = Array.from(missingRequiredSet).sort();
  const versionNumber = context.versionNumber ?? template.templateVersion;
  const versionSequence = context.versionSequence ?? 1;

  // Determine safe initial lifecycle status:
  // NEVER auto-mark as approved or published if template is unapproved or required fields are missing
  let status: LegalDocumentStatus = context.initialStatus ?? 'pending_legal_review';
  if (
    template.status === 'draft' ||
    template.status === 'pending_legal_review' ||
    missingRequiredFields.length > 0
  ) {
    status = missingRequiredFields.length > 0 ? 'draft' : 'pending_legal_review';
  }

  const contentHash = computeLegalDocumentHash({
    domain: template.domain,
    documentType: template.documentType,
    versionNumber,
    jurisdictionCode: context.jurisdiction.jurisdictionCode,
    title,
    ownerEntityName: context.ownerEntityName,
    sections
  });

  const counselReviewFlags = [
    ...context.jurisdiction.uncertainLegalMatters,
    ...(missingRequiredFields.length > 0
      ? [`Missing required institutional fields: ${missingRequiredFields.join(', ')}`]
      : [])
  ];

  return {
    documentId: `ldoc_${template.domain}_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    domain: template.domain,
    tenantId: context.tenantId,
    schoolId: context.schoolId,
    applicationInstanceId: context.applicationInstanceId,
    ownerEntityName: context.ownerEntityName,
    documentType: template.documentType,
    title,
    shortLabel: template.shortLabel,
    summary,
    versionNumber,
    versionSequence,
    jurisdictionCode: context.jurisdiction.jurisdictionCode,
    language: template.language,
    effectiveDate,
    publicationDate: status === 'published' ? nowIso : null,
    reviewDate,
    contentHash,
    templateId: template.templateId,
    templateVersion: template.templateVersion,
    templateStatusAtGeneration: template.status,
    status,
    changeImpactLevel: context.changeImpactLevel ?? 'no_user_action',
    changeSummary: context.changeSummary ?? null,
    applicableRoles: template.applicableRoles,
    showOnAuthPages: template.showOnAuthPages,
    requiredOnRegistration: template.requiredOnRegistration,
    isOptionalConsent: template.isOptionalConsent,
    consentClassification: template.consentClassification,
    purposeCode: template.purposeCode,
    legalBasis: template.legalBasis,
    defaultEventType: template.defaultEventType,
    dataRole: template.dataRole,
    controllerRoleDescription,
    dataRightsContactEmail: context.dataRightsContactEmail,
    dataRightsContactAddress: context.dataRightsContactAddress,
    missingRequiredFields,
    sections,
    approvalMetadata: {
      legalComplianceCertified: false,
      templateReviewStatus: template.status,
      reviewedByActorId: null,
      reviewedByRole: null,
      reviewedAt: null,
      reviewNotes: null,
      approvedByActorId: null,
      approvedAt: null,
      publishedByActorId: null,
      publishedAt: null,
      requiresExternalCounselReview: true,
      counselReviewFlags
    },
    supersededByDocumentId: null,
    createdAt: nowIso,
    updatedAt: nowIso
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Produces strictly escaped archival HTML (for download/export only; UI renders safe React JSX).
 */
export function renderLegalDocumentSafeHtml(doc: LegalDocumentRecord): string {
  const sectionsHtml = doc.sections
    .map(sec => {
      const paras = sec.paragraphs.map(p => `<p>${escapeHtml(p)}</p>`).join('\n');
      const bullets =
        sec.bulletPoints && sec.bulletPoints.length > 0
          ? `<ul>${sec.bulletPoints.map(b => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`
          : '';
      return `<section><h2>${escapeHtml(sec.heading)}</h2>${paras}${bullets}</section>`;
    })
    .join('\n');

  return [
    '<!DOCTYPE html>',
    `<html lang="${escapeHtml(doc.language)}">`,
    '<head><meta charset="utf-8"><title>' + escapeHtml(doc.title) + '</title></head>',
    '<body>',
    `<header><h1>${escapeHtml(doc.title)}</h1>`,
    `<p>Domain: ${escapeHtml(doc.domain)} | Version: ${escapeHtml(doc.versionNumber)} | Status: ${escapeHtml(doc.status)} | Jurisdiction: ${escapeHtml(doc.jurisdictionCode)}</p>`,
    `<p>Effective Date: ${escapeHtml(doc.effectiveDate)} | Content Hash (SHA-256): ${escapeHtml(doc.contentHash)}</p>`,
    `<p>Controller / Processor Role: ${escapeHtml(doc.controllerRoleDescription)}</p>`,
    `<p>Data Rights Contact: ${escapeHtml(doc.dataRightsContactEmail)}</p>`,
    '</header>',
    '<main>',
    sectionsHtml,
    '</main>',
    '</body></html>'
  ].join('\n');
}

function escapePdfString(input: string): string {
  return input
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapTextLines(text: string, maxChars: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!word) continue;
    if (current.length + word.length + 1 <= maxChars) {
      current = current ? `${current} ${word}` : word;
    } else {
      if (current) lines.push(current);
      current = word.length > maxChars ? word.slice(0, maxChars) : word;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

/**
 * Generates a valid, self-contained, multi-page PDF 1.4 binary buffer for any
 * LegalDocumentRecord so users across all three domains can download official PDF copies.
 */
export function renderLegalDocumentPdf(doc: LegalDocumentRecord): Buffer {
  const rawLines: string[] = [];
  rawLines.push(doc.title);
  rawLines.push('='.repeat(Math.min(78, Math.max(24, doc.title.length))));
  rawLines.push(`Owner Entity: ${doc.ownerEntityName}`);
  rawLines.push(
    `Legal Domain: ${doc.domain} | Document Type: ${doc.documentType} | Version: ${doc.versionNumber}`
  );
  rawLines.push(
    `Status: ${doc.status} | Jurisdiction: ${doc.jurisdictionCode} | Effective: ${doc.effectiveDate.slice(0, 10)}`
  );
  rawLines.push(`Legal Basis: ${doc.legalBasis} | Classification: ${doc.consentClassification}`);
  rawLines.push(`Data Rights Contact: ${doc.dataRightsContactEmail}`);
  rawLines.push(`SHA-256 Hash: ${doc.contentHash}`);
  rawLines.push('');
  rawLines.push(...wrapTextLines(`Role & Responsibility: ${doc.controllerRoleDescription}`, 86));
  rawLines.push('');

  for (const section of doc.sections) {
    rawLines.push(...wrapTextLines(section.heading.toUpperCase(), 84));
    for (const p of section.paragraphs) {
      rawLines.push(...wrapTextLines(p, 86));
      rawLines.push('');
    }
    if (section.bulletPoints) {
      for (const b of section.bulletPoints) {
        rawLines.push(...wrapTextLines(`- ${b}`, 84));
      }
      rawLines.push('');
    }
  }

  rawLines.push('---');
  rawLines.push(
    `Template Reference: ${doc.templateId}@${doc.templateVersion} | Review Date: ${doc.reviewDate.slice(0, 10)}`
  );
  rawLines.push(
    'Notice: Document generation does not constitute automatic legal compliance certification.'
  );

  // Paginate lines (48 lines per US Letter page)
  const LINES_PER_PAGE = 48;
  const pages: string[][] = [];
  for (let i = 0; i < rawLines.length; i += LINES_PER_PAGE) {
    pages.push(rawLines.slice(i, i + LINES_PER_PAGE));
  }

  // Construct minimal valid PDF 1.4 objects
  const objects: string[] = [];
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Font (Helvetica)
  const pageObjNumbers: number[] = [];
  const firstPageObj = 4;
  for (let p = 0; p < pages.length; p += 1) {
    pageObjNumbers.push(firstPageObj + p * 2);
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNumbers.map(n => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`
  );
  objects.push(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  );

  for (let p = 0; p < pages.length; p += 1) {
    const pageObjNum = firstPageObj + p * 2;
    const contentObjNum = pageObjNum + 1;
    const pageLines = pages[p];
    const streamCommands: string[] = ['BT', '/F1 10 Tf', '50 750 Td', '14 TL'];
    for (let idx = 0; idx < pageLines.length; idx += 1) {
      const escaped = escapePdfString(pageLines[idx]);
      if (idx === 0) {
        streamCommands.push(`(${escaped}) Tj`);
      } else {
        streamCommands.push(`T* (${escaped}) Tj`);
      }
    }
    streamCommands.push(`T* (Page ${p + 1} of ${pages.length}) Tj`);
    streamCommands.push('ET');
    const streamBody = streamCommands.join('\n');
    const streamLen = Buffer.byteLength(streamBody, 'utf8');

    objects.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentObjNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamBody}\nendstream\nendobj\n`
    );
  }

  const header = '%PDF-1.4\n';
  const offsets: number[] = [];
  let cursor = Buffer.byteLength(header, 'utf8');
  const bodyChunks: string[] = [header];

  for (const obj of objects) {
    offsets.push(cursor);
    bodyChunks.push(obj);
    cursor += Buffer.byteLength(obj, 'utf8');
  }

  const xrefOffset = cursor;
  const xrefLines: string[] = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (const offset of offsets) {
    xrefLines.push(`${String(offset).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from([...bodyChunks, ...xrefLines, trailer].join(''), 'utf8');
}

/**
 * Controlled Continuous Legal Maintenance Impact Analyzer.
 * Evaluates a master template revision and determines exact downstream impact,
 * affected documents/schools, and required user re-acceptance workflow.
 */
export function analyzeTemplateChangeImpact(input: {
  template: LegalDocumentTemplate;
  fromTemplateVersion: string;
  toTemplateVersion: string;
  changeImpactLevel: DocumentChangeImpactLevel;
  changeSummary: string;
  existingDocuments: readonly LegalDocumentRecord[];
}): DocumentChangeImpactAnalysis {
  const affectedDocs = input.existingDocuments.filter(
    d => d.templateId === input.template.templateId && d.status === 'published'
  );
  const affectedSchoolIds = Array.from(
    new Set(affectedDocs.map(d => d.schoolId).filter((s): s is string => Boolean(s)))
  );
  const requiresUserNotification = input.changeImpactLevel !== 'no_user_action';
  const requiresRenewedUserAction =
    input.changeImpactLevel === 'new_acknowledgement' ||
    input.changeImpactLevel === 'renewed_contractual_acceptance' ||
    input.changeImpactLevel === 'new_explicit_consent';

  return {
    templateId: input.template.templateId,
    fromTemplateVersion: input.fromTemplateVersion,
    toTemplateVersion: input.toTemplateVersion,
    affectedDomains: [input.template.domain],
    affectedDocumentTypes: [input.template.documentType],
    changeImpactLevel: input.changeImpactLevel,
    requiresLegalApprovalBeforePublication: true,
    requiresUserNotification,
    requiresRenewedUserAction,
    summary: input.changeSummary,
    affectedSchoolIds,
    affectedDocumentIds: affectedDocs.map(d => d.documentId)
  };
}
