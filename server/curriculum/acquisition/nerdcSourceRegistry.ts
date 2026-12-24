import type {
  CurriculumSourceRegistryRecord,
  NigerianEducationLevelCode,
} from './curriculumAcquisitionTypes';

export const OFFICIAL_NERDC_ALLOWED_DOMAINS: readonly string[] = [
  'nerdc.org.ng',
  'www.nerdc.org.ng',
  'nerdc.gov.ng',
  'www.nerdc.gov.ng',
  'e-curriculum.nerdc.org.ng',
  'ppec.nerdcportals.com.ng',
  'nerdc-bdcmis.com.ng',
] as const;

export interface OfficialUrlValidationOptions {
  /**
   * Strictly for automated local fixture HTTP server tests.
   * Never populated in production code paths.
   */
  additionalAllowedHosts?: string[];
  allowHttpForAllowedHosts?: boolean;
}

export interface ValidatedOfficialUrl {
  normalizedUrl: string;
  hostname: string;
  protocol: string;
  isOfficialNerdcDomain: boolean;
}

function isBlockedPrivateOrInternalHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata' ||
    lower.endsWith('.internal') ||
    lower.endsWith('.local') ||
    lower.endsWith('.localhost')
  ) {
    return true;
  }

  // IPv6 loopback / unique-local / link-local / IPv4-mapped
  if (lower.includes(':')) {
    if (
      lower === '::1' ||
      lower === '::' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('::ffff:')
    ) {
      return true;
    }
    return true; // Reject raw IPv6 literals for official NERDC retrieval
  }

  // IPv4 literal check
  const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    return true; // Reject all raw IPv4 literals (private, loopback, link-local, or unverified IPs)
  }

  // Decimal/hex/octal obfuscated IP check (e.g. http://2130706433 or http://0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(lower)) {
    return true;
  }

  return false;
}

export function isOfficialNerdcHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return OFFICIAL_NERDC_ALLOWED_DOMAINS.some(
    (allowed) => lower === allowed || lower.endsWith(`.${allowed}`),
  );
}

export function assertOfficialNerdcUrl(
  rawUrl: string,
  options: OfficialUrlValidationOptions = {},
): ValidatedOfficialUrl {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`NERDC_URL_INVALID: "${rawUrl}" is not a valid URL.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`NERDC_URL_CREDENTIALS_FORBIDDEN: Embedded URL credentials are not allowed.`);
  }

  const hostname = parsed.hostname.toLowerCase();
  const explicitTestHosts = (options.additionalAllowedHosts ?? []).map((h) => h.toLowerCase());
  const isExplicitTestHost = explicitTestHosts.includes(hostname);

  if (!isExplicitTestHost && isBlockedPrivateOrInternalHost(hostname)) {
    throw new Error(
      `NERDC_SSRF_BLOCKED: Host "${hostname}" is a private, loopback, link-local, metadata, or raw IP address.`,
    );
  }

  const officialDomain = isOfficialNerdcHostname(hostname);
  if (!officialDomain && !isExplicitTestHost) {
    throw new Error(
      `NERDC_DOMAIN_NOT_ALLOWLISTED: Host "${hostname}" is not an approved official NERDC domain.`,
    );
  }

  if (parsed.protocol === 'https:') {
    // Always allowed for allowlisted hosts
  } else if (
    parsed.protocol === 'http:' &&
    options.allowHttpForAllowedHosts === true &&
    isExplicitTestHost
  ) {
    // Allowed strictly for isolated local fixture HTTP tests
  } else {
    throw new Error(
      `NERDC_PROTOCOL_FORBIDDEN: Only HTTPS is permitted for official NERDC retrieval (received "${parsed.protocol}").`,
    );
  }

  return {
    normalizedUrl: parsed.toString(),
    hostname,
    protocol: parsed.protocol,
    isOfficialNerdcDomain: officialDomain,
  };
}

export function isNerdcLoginGateUrl(rawUrl: string): boolean {
  const lower = rawUrl.toLowerCase();
  return (
    lower.includes('/account/school/login') ||
    lower.includes('/login.aspx') ||
    lower.includes('returnurl=') ||
    lower.includes('/account/login')
  );
}

/**
 * Verified real public official NERDC seed sources.
 * Notice:
 * - Zero fabricated `.json` URLs
 * - Zero fabricated `OFFICIAL_VERIFIED` statuses (starts as `DOMAIN_VERIFIED`, requiring
 *   real retrieval, extraction, validation, and human editorial review before publication)
 */
export function buildOfficialNerdcSeedSources(
  nowIso: string = new Date().toISOString(),
): CurriculumSourceRegistryRecord[] {
  const base = (
    partial: Pick<
      CurriculumSourceRegistryRecord,
      | 'sourceId'
      | 'officialDomain'
      | 'sourcePageUrl'
      | 'discoveredDocumentUrl'
      | 'educationLevelCode'
      | 'documentType'
      | 'retrievalMethod'
      | 'sourceNotes'
    > & {
      subjectGroup?: string | null;
      publicationInfo?: Record<string, unknown>;
    },
  ): CurriculumSourceRegistryRecord => ({
    authorityId: 'auth-nerdc',
    classGradeName: null,
    subjectName: null,
    subjectGroup: partial.subjectGroup ?? null,
    publicationInfo: partial.publicationInfo ?? {
      authority: 'NERDC',
      country: 'Nigeria',
      publicAccess: true,
    },
    lastDiscoveryAt: null,
    lastSuccessfulRetrievalAt: null,
    lastAttemptAt: null,
    sourceAvailability: 'UNKNOWN',
    retrievalStatus: 'DISCOVERED',
    verificationStatus: 'DOMAIN_VERIFIED',
    isActive: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...partial,
  });

  return [
    base({
      sourceId: 'nerdc-ecurriculum-home',
      officialDomain: 'www.nerdc.org.ng',
      sourcePageUrl: 'https://www.nerdc.org.ng/',
      discoveredDocumentUrl: null,
      educationLevelCode: 'all',
      documentType: 'html_portal',
      retrievalMethod: 'http_html_get',
      sourceNotes:
        'Official NERDC e-Curriculum public portal entry page for Primary 1–6, JSS 1–3, and SSS 1–3.',
    }),
    base({
      sourceId: 'nerdc-ecurriculum-viewer',
      officialDomain: 'www.nerdc.org.ng',
      sourcePageUrl: 'https://www.nerdc.org.ng/CurriculumView.aspx',
      discoveredDocumentUrl: null,
      educationLevelCode: 'all',
      documentType: 'html_curriculum_viewer',
      retrievalMethod: 'http_html_get',
      sourceNotes:
        'Official NERDC Curriculum Viewer exposing public class selector (Primary 1–6, JSS 1–3, SSS 1–3) and national subject catalog.',
    }),
    base({
      sourceId: 'nerdc-ecurriculum-structure',
      officialDomain: 'www.nerdc.org.ng',
      sourcePageUrl: 'https://www.nerdc.org.ng/CurriculumSTructure.aspx',
      discoveredDocumentUrl: null,
      educationLevelCode: 'all',
      documentType: 'html_structure_table',
      retrievalMethod: 'http_html_get',
      sourceNotes:
        'Official NERDC Curriculum Structure covering Basic Education (Primary 1–3, Primary 4–6, JSS 1–3) and Senior Secondary Education (SSS 1–3).',
    }),
    base({
      sourceId: 'nerdc-ecurriculum-subject-groups',
      officialDomain: 'www.nerdc.org.ng',
      sourcePageUrl: 'https://www.nerdc.org.ng/SubjectGroups.aspx',
      discoveredDocumentUrl: null,
      educationLevelCode: 'all',
      documentType: 'html_structure_table',
      retrievalMethod: 'http_html_get',
      sourceNotes:
        'Official NERDC Subject Groups covering Primary 1–6, JSS 1–3, and SSS 1–3 subject groupings.',
    }),
    base({
      sourceId: 'nerdc-gov-home',
      officialDomain: 'nerdc.gov.ng',
      sourcePageUrl: 'https://nerdc.gov.ng/',
      discoveredDocumentUrl: null,
      educationLevelCode: 'all',
      documentType: 'html_portal',
      retrievalMethod: 'http_html_get',
      sourceNotes:
        'Official NERDC government portal hosting national curriculum announcements, briefs, and downloadable PDF documents.',
    }),
    base({
      sourceId: 'nerdc-gov-new-curriculum-home',
      officialDomain: 'nerdc.gov.ng',
      sourcePageUrl: 'https://nerdc.gov.ng/content_manager/new_curriculum_home.html',
      discoveredDocumentUrl: null,
      educationLevelCode: 'primary',
      documentType: 'html_portal',
      retrievalMethod: 'http_html_get',
      sourceNotes:
        'Official NERDC 9-Year Basic Education Curriculum (Primary 1–6 and JSS 1–3) public overview page.',
    }),
    base({
      sourceId: 'nerdc-gov-new-senior-curriculum-home',
      officialDomain: 'nerdc.gov.ng',
      sourcePageUrl: 'https://nerdc.gov.ng/content_manager/new_senior_curriculum_home.html',
      discoveredDocumentUrl: null,
      educationLevelCode: 'sss',
      documentType: 'html_portal',
      retrievalMethod: 'http_html_get',
      sourceNotes:
        'Official NERDC Senior Secondary Education Curriculum (SSS 1–3) public overview page.',
    }),
    base({
      sourceId: 'nerdc-gov-pdf-offerings',
      officialDomain: 'nerdc.gov.ng',
      sourcePageUrl: 'https://nerdc.gov.ng/',
      discoveredDocumentUrl:
        'https://nerdc.gov.ng/content_manager/Basic%20and%20Senior%20Secondary%20Education%20Curriculum%20Offerings.pdf',
      educationLevelCode: 'all',
      documentType: 'pdf_document',
      retrievalMethod: 'http_document_download',
      sourceNotes:
        'Official NERDC Basic (Primary 1–6, JSS 1–3) and Senior Secondary (SSS 1–3) Education Curriculum Offerings PDF.',
    }),
    base({
      sourceId: 'nerdc-gov-pdf-bec-strategy',
      officialDomain: 'nerdc.gov.ng',
      sourcePageUrl: 'https://nerdc.gov.ng/',
      discoveredDocumentUrl:
        'https://nerdc.gov.ng/content_manager/Revised%209%20Year%20BEC%20Implementation%20Strategy%203.pdf',
      educationLevelCode: 'primary',
      documentType: 'pdf_document',
      retrievalMethod: 'http_document_download',
      sourceNotes:
        'Official NERDC Revised 9-Year Basic Education Curriculum (Primary 1–6 & JSS 1–3) Implementation Strategy PDF.',
    }),
    base({
      sourceId: 'nerdc-gov-pdf-assessment-manual',
      officialDomain: 'nerdc.gov.ng',
      sourcePageUrl: 'https://nerdc.gov.ng/',
      discoveredDocumentUrl:
        'https://nerdc.gov.ng/content_manager/pdf_files/assessment_manual.pdf',
      educationLevelCode: 'all',
      documentType: 'pdf_document',
      retrievalMethod: 'http_document_download',
      sourceNotes:
        'Official NERDC Curriculum Assessment Manual PDF (~60 MB; requires elevated maxBytes limit for full download).',
    }),
  ];
}

export function inferLevelFromUrlOrTitle(
  text: string,
): NigerianEducationLevelCode {
  const lower = text.toLowerCase();
  const hasPrimary = /primary|lower\s*basic|middle\s*basic|basic\s*[1-6]/.test(lower);
  const hasJss = /\bjss\b|junior\s*secondary|upper\s*basic|basic\s*[7-9]/.test(lower);
  const hasSss = /\bsss\b|\bss\s*[1-3]\b|senior\s*secondary/.test(lower);

  const count = [hasPrimary, hasJss, hasSss].filter(Boolean).length;
  if (count > 1) return 'all';
  if (hasPrimary) return 'primary';
  if (hasJss) return 'jss';
  if (hasSss) return 'sss';
  return 'all';
}
