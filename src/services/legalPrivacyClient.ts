/**
 * Typed Frontend Client for F0-LDPCM Unified Legal Documentation & Consent APIs
 *
 * Strictly communicates with `/api/v1/legal/*` across the three isolated domains:
 *  - Domain A: `/api/v1/legal/platform/*`
 *  - Domain B: `/api/v1/legal/schools/*`
 *  - Domain C: `/api/v1/legal/teachers-suite/*`
 *
 * Never stores legal acceptance evidence in localStorage; all acceptances and
 * consent withdrawals are persisted and verified server-side.
 */

import type {
  ConsentPreferenceSummary,
  JurisdictionComplianceProfile,
  LegalAcceptanceConsentRecord,
  LegalAcceptanceEventType,
  LegalDocumentRecord,
  LegalDomain,
  PendingReacceptanceItem
} from '../../packages/shared-types/src/legalPrivacyConsent';
import { getStoredSessionToken } from './teachersSuiteClient';

async function legalApiFetch<T>(
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    bearerToken?: string;
  }
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest'
  };
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options?.bearerToken) {
    headers.Authorization = `Bearer ${options.bearerToken}`;
  }
  const response = await fetch(path, {
    method: options?.method ?? 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store',
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || payload.success === false) {
    throw new Error(String(payload.error || `Legal service request failed (${response.status}).`));
  }
  return payload as T;
}

export interface LegalOverviewResponse {
  publishedDocuments: LegalDocumentRecord[];
  versionHistory?: LegalDocumentRecord[];
  preferences: ConsentPreferenceSummary[];
  history: LegalAcceptanceConsentRecord[];
  pendingReacceptances: PendingReacceptanceItem[];
  dataRightsContactEmail?: string;
}

export const legalPrivacyClient = {
  // Shared jurisdiction metadata
  async listJurisdictions(): Promise<JurisdictionComplianceProfile[]> {
    const res = await legalApiFetch<{ jurisdictions: JurisdictionComplianceProfile[] }>(
      '/api/v1/legal/jurisdictions'
    );
    return res.jurisdictions;
  },

  // -------------------------------------------------------------------------
  // DOMAIN A — CURRICULUM SERVER PLATFORM
  // -------------------------------------------------------------------------
  async listPlatformDocuments(options?: {
    authPageOnly?: boolean;
    role?: string;
    jurisdictionCode?: string;
  }): Promise<LegalDocumentRecord[]> {
    const params = new URLSearchParams();
    if (options?.authPageOnly) params.set('authPageOnly', 'true');
    if (options?.role) params.set('role', options.role);
    if (options?.jurisdictionCode) params.set('jurisdictionCode', options.jurisdictionCode);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await legalApiFetch<{ documents: LegalDocumentRecord[] }>(
      `/api/v1/legal/platform/documents${qs}`
    );
    return res.documents;
  },

  async getPlatformConsentHistory(): Promise<{
    history: LegalAcceptanceConsentRecord[];
    pendingReacceptances: PendingReacceptanceItem[];
  }> {
    return legalApiFetch('/api/v1/legal/platform/consents/me');
  },

  async recordPlatformAcceptance(input: {
    documentId: string;
    eventType: LegalAcceptanceEventType;
    collectionMethod?: 'portal_legal_center' | 'auth_gate' | 'institutional_onboarding' | 'reacceptance_prompt';
  }): Promise<LegalAcceptanceConsentRecord> {
    const res = await legalApiFetch<{ event: LegalAcceptanceConsentRecord }>(
      '/api/v1/legal/platform/consents',
      { method: 'POST', body: input }
    );
    return res.event;
  },

  // -------------------------------------------------------------------------
  // DOMAIN B — PROVISIONED SCHOOL INSTANCES
  // -------------------------------------------------------------------------
  async listPublicSchoolAuthDocuments(input: {
    schoolId?: string;
    schoolSlug?: string;
  }): Promise<{
    school: { schoolId: string; schoolName: string; applicationInstanceId: string };
    documents: LegalDocumentRecord[];
  }> {
    const params = new URLSearchParams({ authPageOnly: 'true' });
    if (input.schoolId) params.set('schoolId', input.schoolId);
    if (input.schoolSlug) params.set('schoolSlug', input.schoolSlug);
    return legalApiFetch(`/api/v1/legal/schools/public-documents?${params.toString()}`);
  },

  async getSchoolUserOverview(schoolId: string): Promise<LegalOverviewResponse> {
    return legalApiFetch(`/api/v1/legal/schools/${encodeURIComponent(schoolId)}/consents/me`);
  },

  async recordSchoolConsent(
    schoolId: string,
    input: {
      documentId: string;
      eventType: LegalAcceptanceEventType;
      collectionMethod?: 'portal_legal_center' | 'auth_gate' | 'guardian_portal' | 'reacceptance_prompt';
      subjectStudentId?: string;
      subjectAgeYears?: number;
    }
  ): Promise<LegalAcceptanceConsentRecord> {
    const res = await legalApiFetch<{ event: LegalAcceptanceConsentRecord }>(
      `/api/v1/legal/schools/${encodeURIComponent(schoolId)}/consents`,
      { method: 'POST', body: input }
    );
    return res.event;
  },

  async withdrawSchoolConsent(
    schoolId: string,
    input: { documentId: string; subjectStudentId?: string; withdrawalReason?: string }
  ): Promise<LegalAcceptanceConsentRecord> {
    const res = await legalApiFetch<{ event: LegalAcceptanceConsentRecord }>(
      `/api/v1/legal/schools/${encodeURIComponent(schoolId)}/consents/withdraw`,
      { method: 'POST', body: input }
    );
    return res.event;
  },

  // -------------------------------------------------------------------------
  // DOMAIN C — INDEPENDENT TEACHERS SUITE
  // -------------------------------------------------------------------------
  async listTeachersSuiteDocuments(options?: {
    authPageOnly?: boolean;
  }): Promise<LegalDocumentRecord[]> {
    const qs = options?.authPageOnly ? '?authPageOnly=true' : '';
    const res = await legalApiFetch<{ documents: LegalDocumentRecord[] }>(
      `/api/v1/legal/teachers-suite/documents${qs}`
    );
    return res.documents;
  },

  async getTeachersSuiteOverview(): Promise<LegalOverviewResponse> {
    const token = getStoredSessionToken();
    return legalApiFetch('/api/v1/legal/teachers-suite/overview/me', {
      bearerToken: token || undefined
    });
  },

  async recordTeachersSuiteConsent(input: {
    documentId: string;
    eventType: LegalAcceptanceEventType;
    collectionMethod?: 'portal_legal_center' | 'registration_form' | 'reacceptance_prompt';
  }): Promise<LegalAcceptanceConsentRecord> {
    const token = getStoredSessionToken();
    const res = await legalApiFetch<{ event: LegalAcceptanceConsentRecord }>(
      '/api/v1/legal/teachers-suite/consents',
      { method: 'POST', body: input, bearerToken: token || undefined }
    );
    return res.event;
  },

  async withdrawTeachersSuiteConsent(input: {
    documentId: string;
    withdrawalReason?: string;
  }): Promise<LegalAcceptanceConsentRecord> {
    const token = getStoredSessionToken();
    const res = await legalApiFetch<{ event: LegalAcceptanceConsentRecord }>(
      '/api/v1/legal/teachers-suite/consents/withdraw',
      { method: 'POST', body: input, bearerToken: token || undefined }
    );
    return res.event;
  },

  getDocumentPdfUrl(domain: LegalDomain, documentId: string, schoolId?: string): string {
    const safeId = encodeURIComponent(documentId);
    if (domain === 'platform') {
      return `/api/v1/legal/platform/documents/${safeId}/pdf`;
    }
    if (domain === 'teachers_suite') {
      return `/api/v1/legal/teachers-suite/documents/${safeId}/pdf`;
    }
    return `/api/v1/legal/schools/${encodeURIComponent(schoolId || 'current')}/documents/${safeId}/pdf`;
  }
};
