/**
 * Typed HTTP Client for the Unified Teacher's Suite Backend & F18 Curriculum Flow Bridge.
 *
 * Strictly communicates only with `/api/v1/teachers-suite/*` and `/api/v1/f18/*`.
 * Never accesses Vertex AI credentials, Cloud SQL, or privileged control plane secrets directly.
 */

import type {
  CsuidIdentityRecord,
  CurriculumGroundedContext,
  CurriculumRetrievalFilter,
  F16LectureNoteRecord,
  F16LectureNoteSections,
  F17TeachingGuideRecord,
  F17TeachingGuideSections,
  F18StudentPublicationRecord,
  F18WhatsAppDistributionRecord,
  TeacherPersonalLessonNoteRecord,
  TeacherSchoolAffiliationRecord,
  TeacherSuiteBillingCycle,
  TeacherSuiteDocumentRecord,
  TeacherSuiteEntitlementSnapshot,
  TeacherSuitePriceBookPlan,
  TeacherSuiteSecurityAuditEvent,
  TeacherSuiteSessionRecord,
  TeacherSuiteSubscriptionRecord,
  TeacherSuiteWorkspaceRecord,
  TeacherTrcnVerificationRecord
} from '../../packages/shared-types/src/teachersSuite';
import type { LanguageCapabilityRecord } from '../../packages/shared-types/src/multilingualCurriculum';
import type { RegistrationLegalAcceptanceSubmission } from '../../packages/shared-types/src/legalPrivacyConsent';

const LEGACY_SESSION_STORAGE_KEY = 'cs_teachers_suite_f0_session_v1';

// Held strictly in JS memory (never written to localStorage or sessionStorage);
// server-issued HttpOnly cookie handles persistence across page reloads.
let inMemorySessionToken = '';

export interface TeachersSuiteWorkspaceBootstrap {
  csuid: string;
  email: string;
  fullName: string;
  workspace: TeacherSuiteWorkspaceRecord;
  session: TeacherSuiteSessionRecord;
  subscription: TeacherSuiteSubscriptionRecord | null;
  entitlement: TeacherSuiteEntitlementSnapshot;
  trcnVerification: TeacherTrcnVerificationRecord | null;
  schoolAffiliations: TeacherSchoolAffiliationRecord[];
}

export class TeachersSuiteApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'TeachersSuiteApiError';
  }
}

export function getStoredSessionToken(): string {
  return inMemorySessionToken;
}

export function storeSessionToken(token: string): void {
  inMemorySessionToken = token ? String(token) : '';
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(LEGACY_SESSION_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_SESSION_STORAGE_KEY);
    } catch {
      // Ignore restricted storage environments
    }
  }
}

/**
 * Clears all local Teacher's Suite session tokens, legacy storage keys, and dynamic API caches on logout
 * to prevent cross-user exposure on shared school or personal devices.
 */
export async function wipeLocalTeachersSuiteState(): Promise<void> {
  inMemorySessionToken = '';
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(LEGACY_SESSION_STORAGE_KEY);
    window.localStorage.removeItem(LEGACY_SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
  if ('caches' in window) {
    try {
      const names = await window.caches.keys();
      await Promise.all(
        names
          .filter(n => n.toLowerCase().includes('teachers') || n.toLowerCase().includes('api'))
          .map(n => window.caches.delete(n))
      );
    } catch {
      // ignore
    }
  }
}

async function apiRequest<T>(
  path: string,
  options?: { method?: string; body?: unknown; token?: string }
): Promise<T> {
  const token = options?.token ?? getStoredSessionToken();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest'
  };
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(path, {
    method: options?.method || 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store',
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || payload.success === false) {
    throw new TeachersSuiteApiError(
      response.status,
      String(payload.code || 'REQUEST_FAILED'),
      String(payload.error || `Request failed with status ${response.status}`)
    );
  }
  return payload as T;
}

export const teachersSuiteClient = {
  async getPriceBook(): Promise<TeacherSuitePriceBookPlan[]> {
    const res = await apiRequest<{ plans: TeacherSuitePriceBookPlan[] }>('/api/v1/teachers-suite/price-book', {
      token: ''
    });
    return res.plans;
  },

  async listLanguages(): Promise<LanguageCapabilityRecord[]> {
    const res = await apiRequest<{ languages: LanguageCapabilityRecord[] }>('/api/v1/teachers-suite/languages', {
      token: ''
    });
    return res.languages;
  },

  async register(input: {
    email: string;
    fullName: string;
    password: string;
    phoneNumber?: string;
    displayName?: string;
    legalAcceptances?: RegistrationLegalAcceptanceSubmission;
    enforceLegalAcceptance?: boolean;
  }): Promise<{
    identity: CsuidIdentityRecord;
    workspace: TeacherSuiteWorkspaceRecord;
    sessionToken: string;
    entitlement: TeacherSuiteEntitlementSnapshot;
  }> {
    const res = await apiRequest<{
      identity: CsuidIdentityRecord;
      workspace: TeacherSuiteWorkspaceRecord;
      sessionToken: string;
      entitlement: TeacherSuiteEntitlementSnapshot;
    }>('/api/v1/teachers-suite/auth/register', { method: 'POST', body: input, token: '' });
    storeSessionToken(res.sessionToken);
    return res;
  },

  async login(input: {
    email?: string;
    password?: string;
    trcnOnlyAttempt?: string;
    deviceLabel?: string;
  }): Promise<{
    identity: CsuidIdentityRecord;
    sessionToken: string;
    session: TeacherSuiteSessionRecord;
    hasPersonalWorkspace: boolean;
    workspaceId: string | null;
    entitlement: TeacherSuiteEntitlementSnapshot;
    subscription: TeacherSuiteSubscriptionRecord | null;
  }> {
    const res = await apiRequest<{
      identity: CsuidIdentityRecord;
      sessionToken: string;
      session: TeacherSuiteSessionRecord;
      hasPersonalWorkspace: boolean;
      workspaceId: string | null;
      entitlement: TeacherSuiteEntitlementSnapshot;
      subscription: TeacherSuiteSubscriptionRecord | null;
    }>('/api/v1/teachers-suite/auth/login', { method: 'POST', body: input, token: '' });
    storeSessionToken(res.sessionToken);
    return res;
  },

  async logout(): Promise<void> {
    try {
      await apiRequest('/api/v1/teachers-suite/auth/logout', { method: 'POST' });
    } catch {
      // Proceed with local state wipe even if network is offline
    }
    await wipeLocalTeachersSuiteState();
  },

  async initiateRecovery(email: string): Promise<{ recoveryToken: string; expiresAt: string }> {
    return apiRequest('/api/v1/teachers-suite/auth/recovery/initiate', {
      method: 'POST',
      body: { email },
      token: ''
    });
  },

  async completeRecovery(
    recoveryToken: string,
    newPassword: string
  ): Promise<{ allExistingSessionsRevoked: boolean }> {
    const res = await apiRequest<{ allExistingSessionsRevoked: boolean }>(
      '/api/v1/teachers-suite/auth/recovery/complete',
      {
        method: 'POST',
        body: { recoveryToken, newPassword },
        token: ''
      }
    );
    await wipeLocalTeachersSuiteState();
    return res;
  },

  async activateSubscription(input: {
    billingCycle: TeacherSuiteBillingCycle;
    paymentReference: string;
    provider?: 'paystack' | 'flutterwave' | 'monnify';
  }): Promise<{
    workspace: TeacherSuiteWorkspaceRecord;
    subscription: TeacherSuiteSubscriptionRecord;
    entitlement: TeacherSuiteEntitlementSnapshot;
  }> {
    return apiRequest('/api/v1/teachers-suite/subscriptions/activate', {
      method: 'POST',
      body: {
        billingCycle: input.billingCycle,
        paymentReference: input.paymentReference,
        ...(input.provider ? { provider: input.provider } : {})
      }
    });
  },

  async getWorkspaceMe(): Promise<TeachersSuiteWorkspaceBootstrap> {
    const res = await apiRequest<{ data: TeachersSuiteWorkspaceBootstrap }>('/api/v1/teachers-suite/workspace/me');
    return res.data;
  },

  async listSessions(): Promise<TeacherSuiteSessionRecord[]> {
    const res = await apiRequest<{ sessions: TeacherSuiteSessionRecord[] }>('/api/v1/teachers-suite/auth/sessions');
    return res.sessions;
  },

  async revokeSession(sessionId: string): Promise<{ revokedSessionId: string }> {
    return apiRequest<{ revokedSessionId: string }>(
      `/api/v1/teachers-suite/auth/sessions/${encodeURIComponent(sessionId)}/revoke`,
      { method: 'POST' }
    );
  },

  async revokeAllSessions(): Promise<{ revokedCount: number }> {
    const res = await apiRequest<{ revokedCount: number }>('/api/v1/teachers-suite/auth/sessions/revoke-all', {
      method: 'POST'
    });
    await wipeLocalTeachersSuiteState();
    return res;
  },

  async verifyTrcn(input: {
    trcnRegistrationNumber: string;
    qualification: string;
    issuingState?: string;
    idempotencyKey?: string;
  }): Promise<TeacherTrcnVerificationRecord> {
    const res = await apiRequest<{ trcn: TeacherTrcnVerificationRecord }>('/api/v1/teachers-suite/trcn/verify', {
      method: 'POST',
      body: {
        trcnRegistrationNumber: input.trcnRegistrationNumber,
        qualification: input.qualification,
        ...(input.issuingState ? { issuingState: input.issuingState } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {})
      }
    });
    return res.trcn;
  },

  async getTrcnStatus(): Promise<{
    trcn: TeacherTrcnVerificationRecord | null;
    routeHealth?: {
      activeRoute: string;
      partnerApiOperational: boolean;
      publicApiOperational: boolean;
    };
  }> {
    return apiRequest('/api/v1/teachers-suite/trcn/status');
  },

  async linkSchoolAffiliation(input: {
    schoolLookupCode?: string;
    applicationInstanceId?: string;
    domain?: string;
    invitationCode?: string;
    teacherConsented: boolean;
  }): Promise<TeacherSchoolAffiliationRecord> {
    const res = await apiRequest<{ affiliation: TeacherSchoolAffiliationRecord }>(
      '/api/v1/teachers-suite/affiliations/link',
      {
        method: 'POST',
        body: {
          schoolLookupCode: input.schoolLookupCode,
          applicationInstanceId: input.applicationInstanceId,
          domain: input.domain,
          invitationCode: input.invitationCode,
          teacherConsented: input.teacherConsented
        }
      }
    );
    return res.affiliation;
  },

  async revokeSchoolAffiliation(
    tenantId: string,
    applicationInstanceId: string,
    schoolId?: string
  ): Promise<TeacherSchoolAffiliationRecord> {
    const res = await apiRequest<{ affiliation: TeacherSchoolAffiliationRecord }>(
      '/api/v1/teachers-suite/affiliations/revoke',
      { method: 'POST', body: { tenantId, applicationInstanceId, ...(schoolId ? { schoolId } : {}) } }
    );
    return res.affiliation;
  },

  async listCurriculumSubjects(): Promise<
    Array<{ id: string; name: string; level: string; classes: string[]; topicsCount: number }>
  > {
    const res = await apiRequest<{
      subjects: Array<{ id: string; name: string; level: string; classes: string[]; topicsCount: number }>;
    }>('/api/v1/teachers-suite/curriculum/subjects');
    return res.subjects;
  },

  async groundCurriculum(filter: CurriculumRetrievalFilter, teacherPreferences?: string): Promise<CurriculumGroundedContext> {
    const res = await apiRequest<{ grounded: CurriculumGroundedContext }>('/api/v1/teachers-suite/curriculum/ground', {
      method: 'POST',
      body: { filter, teacherPreferences }
    });
    return res.grounded;
  },

  async listLessonNotes(): Promise<TeacherPersonalLessonNoteRecord[]> {
    const res = await apiRequest<{ lessonNotes: TeacherPersonalLessonNoteRecord[] }>(
      '/api/v1/teachers-suite/lesson-notes'
    );
    return res.lessonNotes;
  },

  async createLessonNote(input: {
    subject: string;
    classGrade: string;
    topic: string;
    title: string;
    learningObjectives: string[];
    contentMarkdown: string;
    languageCode?: string;
  }): Promise<TeacherPersonalLessonNoteRecord> {
    const res = await apiRequest<{ lessonNote: TeacherPersonalLessonNoteRecord }>(
      '/api/v1/teachers-suite/lesson-notes',
      { method: 'POST', body: input }
    );
    return res.lessonNote;
  },

  async approveLessonNote(id: string): Promise<TeacherPersonalLessonNoteRecord> {
    const res = await apiRequest<{ lessonNote: TeacherPersonalLessonNoteRecord }>(
      `/api/v1/teachers-suite/lesson-notes/${encodeURIComponent(id)}/approve`,
      { method: 'POST' }
    );
    return res.lessonNote;
  },

  async listF16LectureNotes(): Promise<F16LectureNoteRecord[]> {
    const res = await apiRequest<{ lectureNotes: F16LectureNoteRecord[] }>('/api/v1/teachers-suite/f16');
    return res.lectureNotes;
  },

  async generateF16LectureNote(input: {
    filter: CurriculumRetrievalFilter;
    sourceLessonNoteId?: string | null;
    teacherPreferences?: string;
    title?: string;
  }): Promise<{ lectureNote: F16LectureNoteRecord; curriculumContext: CurriculumGroundedContext }> {
    return apiRequest('/api/v1/teachers-suite/f16/generate', { method: 'POST', body: input });
  },

  async editF16LectureNote(
    id: string,
    patch: { title?: string; sections?: Partial<F16LectureNoteSections>; changeSummary?: string }
  ): Promise<F16LectureNoteRecord> {
    const res = await apiRequest<{ lectureNote: F16LectureNoteRecord }>(
      `/api/v1/teachers-suite/f16/${encodeURIComponent(id)}`,
      { method: 'PUT', body: patch }
    );
    return res.lectureNote;
  },

  async approveF16LectureNote(id: string): Promise<F16LectureNoteRecord> {
    const res = await apiRequest<{ lectureNote: F16LectureNoteRecord }>(
      `/api/v1/teachers-suite/f16/${encodeURIComponent(id)}/approve`,
      { method: 'POST' }
    );
    return res.lectureNote;
  },

  async listF17TeachingGuides(): Promise<F17TeachingGuideRecord[]> {
    const res = await apiRequest<{ teachingGuides: F17TeachingGuideRecord[] }>('/api/v1/teachers-suite/f17');
    return res.teachingGuides;
  },

  async generateF17TeachingGuide(input: {
    filter: CurriculumRetrievalFilter;
    sourceLessonNoteId?: string | null;
    sourceLectureNoteId?: string | null;
    durationMinutes?: number;
    teacherPreferences?: string;
  }): Promise<{ teachingGuide: F17TeachingGuideRecord; curriculumContext: CurriculumGroundedContext }> {
    return apiRequest('/api/v1/teachers-suite/f17/generate', { method: 'POST', body: input });
  },

  async editF17TeachingGuide(
    id: string,
    patch: { title?: string; sections?: Partial<F17TeachingGuideSections>; changeSummary?: string }
  ): Promise<F17TeachingGuideRecord> {
    const res = await apiRequest<{ teachingGuide: F17TeachingGuideRecord }>(
      `/api/v1/teachers-suite/f17/${encodeURIComponent(id)}`,
      { method: 'PUT', body: patch }
    );
    return res.teachingGuide;
  },

  async approveF17TeachingGuide(id: string): Promise<F17TeachingGuideRecord> {
    const res = await apiRequest<{ teachingGuide: F17TeachingGuideRecord }>(
      `/api/v1/teachers-suite/f17/${encodeURIComponent(id)}/approve`,
      { method: 'POST' }
    );
    return res.teachingGuide;
  },

  async listDocuments(): Promise<TeacherSuiteDocumentRecord[]> {
    const res = await apiRequest<{ documents: TeacherSuiteDocumentRecord[] }>('/api/v1/teachers-suite/documents');
    return res.documents;
  },

  async exportDocumentPdf(
    documentType: 'lesson_note' | 'f16_lecture_note' | 'f17_teaching_guide',
    sourceEntityId: string,
    format: 'pdf' | 'html' | 'markdown' = 'pdf'
  ): Promise<TeacherSuiteDocumentRecord> {
    const res = await apiRequest<{ document: TeacherSuiteDocumentRecord }>('/api/v1/teachers-suite/documents/export', {
      method: 'POST',
      body: { documentType, sourceEntityId, format }
    });
    return res.document;
  },

  async downloadDocumentBlob(documentId: string): Promise<Blob> {
    const token = getStoredSessionToken();
    const response = await fetch(`/api/v1/teachers-suite/documents/${encodeURIComponent(documentId)}/download`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'include',
      cache: 'no-store'
    });
    if (!response.ok) {
      throw new TeachersSuiteApiError(response.status, 'DOWNLOAD_FAILED', 'Unable to download document.');
    }
    return response.blob();
  },

  async listF18Publications(): Promise<F18StudentPublicationRecord[]> {
    const res = await apiRequest<{ publications: F18StudentPublicationRecord[] }>(
      '/api/v1/teachers-suite/f18/publications'
    );
    return res.publications;
  },

  async publishF16ToF18(input: {
    lectureNoteId: string;
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    academicSession: string;
    term: string;
    classGrade?: string;
    schoolAuthorizationReference: string;
  }): Promise<F18StudentPublicationRecord> {
    const res = await apiRequest<{ publication: F18StudentPublicationRecord }>(
      '/api/v1/teachers-suite/f18/publications',
      { method: 'POST', body: input }
    );
    return res.publication;
  },

  async withdrawF18Publication(publicationId: string, reason: string): Promise<F18StudentPublicationRecord> {
    const res = await apiRequest<{ publication: F18StudentPublicationRecord }>(
      `/api/v1/teachers-suite/f18/publications/${encodeURIComponent(publicationId)}/withdraw`,
      { method: 'POST', body: { reason } }
    );
    return res.publication;
  },

  async distributeF18WhatsApp(
    publicationId: string,
    recipients: Array<{ studentId: string; displayName: string; phoneE164: string }>
  ): Promise<F18WhatsAppDistributionRecord> {
    const res = await apiRequest<{ distribution: F18WhatsAppDistributionRecord }>(
      `/api/v1/teachers-suite/f18/publications/${encodeURIComponent(publicationId)}/whatsapp`,
      { method: 'POST', body: { recipients } }
    );
    return res.distribution;
  },

  async listAuditEvents(): Promise<TeacherSuiteSecurityAuditEvent[]> {
    const res = await apiRequest<{ events: TeacherSuiteSecurityAuditEvent[] }>('/api/v1/teachers-suite/audit');
    return res.events;
  },

  // Student-facing Curriculum Flow F18 Library (strictly requires school-mediated student bearer token)
  async listStudentLibraryF18(params: {
    schoolStudentSessionToken?: string;
  }): Promise<F18StudentPublicationRecord[]> {
    const bearer = (params.schoolStudentSessionToken || '').trim();
    if (!bearer) {
      return [];
    }
    const res = await apiRequest<{ publications: F18StudentPublicationRecord[] }>('/api/v1/f18/student/library', {
      token: bearer
    });
    return res.publications;
  },

  // CMAG Educational Content Distribution (ECD)
  async previewEcdDistribution(
    payload: import('../../packages/shared-types/src/apiContracts').CmagEcdPreviewRequest & { tenantId?: string }
  ): Promise<import('../../packages/shared-types/src/apiContracts').CmagEcdPreviewResponse> {
    const res = await apiRequest<{
      data: import('../../packages/shared-types/src/apiContracts').CmagEcdPreviewResponse;
    }>('/api/v1/messaging/ecd/preview', { method: 'POST', body: payload });
    return res.data;
  },

  async createEcdDistribution(
    payload: import('../../packages/shared-types/src/apiContracts').CmagEcdCreateDistributionRequest & { tenantId?: string }
  ): Promise<import('../../packages/shared-types/src/apiContracts').CmagEcdDistributionRecord> {
    const res = await apiRequest<{
      data: import('../../packages/shared-types/src/apiContracts').CmagEcdDistributionRecord;
    }>('/api/v1/messaging/ecd/distributions', { method: 'POST', body: payload });
    return res.data;
  },

  async listEcdDistributions(
    params?: { publicationId?: string; tenantId?: string }
  ): Promise<import('../../packages/shared-types/src/apiContracts').CmagEcdDistributionRecord[]> {
    const qs = new URLSearchParams(
      Object.entries(params || {}).filter(([, v]) => Boolean(v)) as Array<[string, string]>
    ).toString();
    const res = await apiRequest<{
      data: import('../../packages/shared-types/src/apiContracts').CmagEcdDistributionRecord[];
    }>(`/api/v1/messaging/ecd/distributions${qs ? `?${qs}` : ''}`);
    return res.data;
  },

  async revokeEcdDistribution(distributionId: string, reason: string): Promise<Record<string, unknown>> {
    const res = await apiRequest<{ data: Record<string, unknown> }>(
      `/api/v1/messaging/ecd/distributions/${encodeURIComponent(distributionId)}/revoke`,
      { method: 'POST', body: { reason } }
    );
    return res.data;
  },

  async retryEcdRecipientJob(
    jobId: string
  ): Promise<import('../../packages/shared-types/src/apiContracts').CmagEcdRecipientJobRecord> {
    const res = await apiRequest<{
      data: import('../../packages/shared-types/src/apiContracts').CmagEcdRecipientJobRecord;
    }>(`/api/v1/messaging/ecd/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST', body: {} });
    return res.data;
  },

  async registerEcdDestination(payload: {
    tenantId: string;
    schoolId: string;
    studentId: string;
    destinationOwnerType: 'student' | 'guardian';
    guardianId?: string | null;
    guardianRelationship?: string | null;
    phoneE164: string;
  }): Promise<{
    destination: import('../../packages/shared-types/src/apiContracts').CmagEcdDestinationRecord;
    verificationChallengeId: string;
  }> {
    const res = await apiRequest<{
      data: {
        destination: import('../../packages/shared-types/src/apiContracts').CmagEcdDestinationRecord;
        verificationChallengeId: string;
      };
    }>('/api/v1/messaging/ecd/destinations/register', { method: 'POST', body: payload });
    return res.data;
  },

  async verifyEcdDestination(payload: {
    tenantId: string;
    destinationId: string;
    verificationCode: string;
  }): Promise<import('../../packages/shared-types/src/apiContracts').CmagEcdDestinationRecord> {
    const res = await apiRequest<{
      data: import('../../packages/shared-types/src/apiContracts').CmagEcdDestinationRecord;
    }>('/api/v1/messaging/ecd/destinations/verify', { method: 'POST', body: payload });
    return res.data;
  },

  async recordEcdConsent(payload: {
    tenantId: string;
    schoolId: string;
    studentId: string;
    consentingPersonId: string;
    consentingPersonName: string;
    relationshipToStudent: 'self' | 'mother' | 'father' | 'legal_guardian' | 'sponsor' | 'authorized_guardian';
    destinationId?: string | null;
    channel?: 'whatsapp' | 'sms' | 'email';
    consentSource: 'student_portal' | 'guardian_portal' | 'school_admin_verified_form' | 'whatsapp_opt_in';
  }): Promise<import('../../packages/shared-types/src/apiContracts').CmagEcdConsentRecord> {
    const res = await apiRequest<{
      data: import('../../packages/shared-types/src/apiContracts').CmagEcdConsentRecord;
    }>('/api/v1/messaging/ecd/consents', { method: 'POST', body: payload });
    return res.data;
  }
};
