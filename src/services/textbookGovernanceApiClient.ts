import type {
  GovernedIllustrationMetadata,
  IndependentTextbookQaReport,
  ResolvedEffectiveTextbookPolicy,
  TextbookGenerationPolicyRecord,
  TextbookGovernanceDashboardMetrics,
  TextbookGovernanceMatrixRow,
  TextbookPolicyActivationHistoryRecord,
  TextbookPolicyRulesPayload,
  TextbookPolicyScopeLevel,
  TextbookPolicyVersionRecord,
  UpsertTextbookPolicyRequest
} from '../../packages/shared-types/src/textbookGovernance';
import { unifiedApiClient } from './unifiedApiClient';

interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  error?: string;
  code?: string;
}

export interface GovernanceAuditEntry {
  id: string;
  eventType: string;
  entityType: string;
  entityId: string;
  actor: string;
  actorRole: string;
  summary: string;
  payload: Record<string, unknown>;
  correlationId: string | null;
  recordedAt: string;
}

export interface PolicyPreviewResult {
  resolvedPolicy: ResolvedEffectiveTextbookPolicy;
  compiledSystemInstruction: string;
  curriculumSummary: {
    subjectId: string;
    subjectName: string;
    classGradeId: string;
    classGradeName: string;
    curriculumVersionId: string;
    topicCount: number;
    objectiveCount: number;
    topics: Array<{ id: string; title: string; term: string; objectiveCount: number }>;
    curriculumSnapshotChecksum: string;
  };
}

export interface ControlledTestGenerationResult {
  textbook: { id: string; title: string } & Record<string, unknown>;
  resolvedPolicy: ResolvedEffectiveTextbookPolicy;
  compiledSystemInstruction: string;
  qaReport: IndependentTextbookQaReport;
  jobs: unknown[];
}

async function callControlPlane<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await unifiedApiClient.requestAuthenticatedControlPlane<ApiEnvelope<T>>(url, {
    cache: 'no-store',
    ...init
  });
  if (!res || !res.success) {
    throw new Error(res?.error || 'Control-plane request failed.');
  }
  return res.data;
}

export const textbookGovernanceApiClient = {
  getDashboard: () =>
    callControlPlane<TextbookGovernanceDashboardMetrics>('/api/v1/platform/textbook-governance/dashboard'),

  getMatrix: (filters?: {
    educationLevelId?: string;
    classGradeId?: string;
    subjectId?: string;
    curriculumVersionId?: string;
    search?: string;
  }) => {
    const params = new URLSearchParams();
    if (filters?.educationLevelId) params.set('educationLevelId', filters.educationLevelId);
    if (filters?.classGradeId) params.set('classGradeId', filters.classGradeId);
    if (filters?.subjectId) params.set('subjectId', filters.subjectId);
    if (filters?.curriculumVersionId) params.set('curriculumVersionId', filters.curriculumVersionId);
    if (filters?.search) params.set('search', filters.search);
    const qs = params.toString();
    return callControlPlane<TextbookGovernanceMatrixRow[]>(
      `/api/v1/platform/textbook-governance/matrix${qs ? `?${qs}` : ''}`
    );
  },

  listPolicies: (filters?: { scopeLevel?: TextbookPolicyScopeLevel; enabled?: boolean }) => {
    const params = new URLSearchParams();
    if (filters?.scopeLevel) params.set('scopeLevel', filters.scopeLevel);
    if (typeof filters?.enabled === 'boolean') params.set('enabled', String(filters.enabled));
    const qs = params.toString();
    return callControlPlane<TextbookGenerationPolicyRecord[]>(
      `/api/v1/platform/textbook-governance/policies${qs ? `?${qs}` : ''}`
    );
  },

  getPolicyDetail: (policyId: string) =>
    callControlPlane<{
      policy: TextbookGenerationPolicyRecord;
      versions: TextbookPolicyVersionRecord[];
      activationHistory: TextbookPolicyActivationHistoryRecord[];
    }>(`/api/v1/platform/textbook-governance/policies/${encodeURIComponent(policyId)}`),

  upsertPolicy: (payload: UpsertTextbookPolicyRequest) =>
    callControlPlane<{ policy: TextbookGenerationPolicyRecord; version: TextbookPolicyVersionRecord }>(
      '/api/v1/platform/textbook-governance/policies',
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    ),

  activatePolicyVersion: (policyId: string, versionId: string, reason: string) =>
    callControlPlane<TextbookGenerationPolicyRecord>(
      `/api/v1/platform/textbook-governance/policies/${encodeURIComponent(policyId)}/activate`,
      {
        method: 'POST',
        body: JSON.stringify({ versionId, reason })
      }
    ),

  rollbackPolicy: (policyId: string, targetVersionId: string, reason: string) =>
    callControlPlane<TextbookGenerationPolicyRecord>(
      `/api/v1/platform/textbook-governance/policies/${encodeURIComponent(policyId)}/rollback`,
      {
        method: 'POST',
        body: JSON.stringify({ targetVersionId, reason })
      }
    ),

  togglePolicyEnabled: (policyId: string, enabled: boolean, reason: string) =>
    callControlPlane<TextbookGenerationPolicyRecord>(
      `/api/v1/platform/textbook-governance/policies/${encodeURIComponent(policyId)}/toggle`,
      {
        method: 'POST',
        body: JSON.stringify({ enabled, reason })
      }
    ),

  previewInstructions: (payload: {
    subjectIdOrCode: string;
    classGrade: string;
    curriculumVersionId?: string;
    academicSession?: string;
    stage?: 'outline' | 'chapter_sections' | 'section_correction' | 'test_generation';
    candidateRules?: TextbookPolicyRulesPayload;
  }) =>
    callControlPlane<PolicyPreviewResult>('/api/v1/platform/textbook-governance/preview-instructions', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  runTestGeneration: (payload: {
    subjectIdOrCode: string;
    classGrade: string;
    curriculumVersionId?: string;
    academicSession?: string;
    topicIdsFilter?: string[];
    candidateRules?: TextbookPolicyRulesPayload;
  }) =>
    callControlPlane<ControlledTestGenerationResult>('/api/v1/platform/textbook-governance/test-generation', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  listTextbooks: (params?: { status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return callControlPlane<{ items: unknown[]; pagination: unknown }>(
      `/api/v1/platform/shared/textbooks${q ? `?${q}` : ''}`
    );
  },

  generateFullTextbook: (payload: {
    subjectIdOrCode: string;
    classGrade: string;
    curriculumVersionId?: string;
    academicYear?: string;
    resumeTextbookId?: string;
  }) =>
    callControlPlane<{ textbook?: { id?: string; title?: string } } & Record<string, unknown>>('/api/v1/platform/shared/textbooks/generate-full', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  enqueueFullTextbookGeneration: (payload: {
    subjectIdOrCode: string;
    classGrade: string;
    curriculumVersionId?: string;
    academicYear?: string;
    idempotencyKey?: string;
    resumeTextbookId?: string;
  }) =>
    callControlPlane<{
      job: {
        id: string;
        status: string;
        progressPercent: number;
        currentStep?: string | null;
        textbookId?: string | null;
        lastError?: string | null;
        failureClass?: string | null;
        checkpointData?: Record<string, unknown>;
      };
      accepted: boolean;
      deduplicated: boolean;
    }>('/api/v1/platform/shared/textbooks/generate-async', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  getGenerationJob: (jobId: string) =>
    callControlPlane<Record<string, unknown>>(
      `/api/v1/platform/shared/textbooks/generation-jobs/${encodeURIComponent(jobId)}`
    ),

  cancelGenerationJob: (jobId: string, reason?: string) =>
    callControlPlane<Record<string, unknown>>(
      `/api/v1/platform/shared/textbooks/generation-jobs/${encodeURIComponent(jobId)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ reason })
      }
    ),

  submitTextbookForReview: (textbookId: string, notes?: string) =>
    callControlPlane<Record<string, unknown>>(
      `/api/v1/platform/shared/textbooks/${encodeURIComponent(textbookId)}/submit-review`,
      {
        method: 'POST',
        body: JSON.stringify({ notes })
      }
    ),

  validateTextbook: (
    textbookId: string,
    options?: { evaluationMode?: 'chapter' | 'whole_textbook'; targetChapterId?: string }
  ) =>
    callControlPlane<Record<string, unknown>>(`/api/v1/platform/shared/textbooks/${encodeURIComponent(textbookId)}/validate`, {
      method: 'POST',
      body: JSON.stringify(options || {})
    }),

  approveTextbook: (textbookId: string, notes: string) =>
    callControlPlane<Record<string, unknown>>(`/api/v1/platform/shared/textbooks/${encodeURIComponent(textbookId)}/approve`, {
      method: 'POST',
      body: JSON.stringify({ notes })
    }),

  rejectTextbook: (textbookId: string, reason: string, requestChangesOnly = true) =>
    callControlPlane<Record<string, unknown>>(`/api/v1/platform/shared/textbooks/${encodeURIComponent(textbookId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason, requestChangesOnly })
    }),

  publishTextbook: (textbookId: string, changelog: string, versionNumber?: string) =>
    callControlPlane<Record<string, unknown>>(`/api/v1/platform/shared/textbooks/${encodeURIComponent(textbookId)}/publish`, {
      method: 'POST',
      body: JSON.stringify({ changelog, versionNumber })
    }),

  remediateChapter: (textbookId: string, chapterId: string, remediationGuidance: string) =>
    callControlPlane<Record<string, unknown>>(
      `/api/v1/platform/textbook-governance/textbooks/${encodeURIComponent(textbookId)}/chapters/${encodeURIComponent(chapterId)}/remediate`,
      {
        method: 'POST',
        body: JSON.stringify({ remediationGuidance })
      }
    ),

  listIllustrations: (textbookId: string) =>
    callControlPlane<GovernedIllustrationMetadata[]>(
      `/api/v1/platform/textbook-governance/textbooks/${encodeURIComponent(textbookId)}/illustrations`
    ),

  renderAndVerifyIllustration: (textbookId: string, illustrationId: string) =>
    callControlPlane<{ illustration: GovernedIllustrationMetadata; mediaAsset: unknown }>(
      `/api/v1/platform/textbook-governance/textbooks/${encodeURIComponent(textbookId)}/illustrations/${encodeURIComponent(illustrationId)}/render-and-verify`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    ),

  listJobs: () => callControlPlane<unknown[]>('/api/v1/platform/shared/textbooks/generation-jobs'),

  recoverInterruptedJobs: () =>
    callControlPlane<unknown[]>('/api/v1/platform/shared/textbooks/generation-jobs/recover', {
      method: 'POST',
      body: JSON.stringify({})
    }),

  retryJob: (jobId: string) =>
    callControlPlane<Record<string, unknown>>(`/api/v1/platform/shared/textbooks/generation-jobs/${encodeURIComponent(jobId)}/retry`, {
      method: 'POST',
      body: JSON.stringify({})
    }),

  getObservabilitySummary: () =>
    callControlPlane<{
      queue: {
        queued: number;
        running: number;
        pausedForRecovery: number;
        completed: number;
        failed: number;
        deadLettered: number;
        cancelled: number;
        expiredRunningLeases: number;
      };
      metrics: Record<string, unknown>;
      worker: { workerId: string; running: boolean; activeJobCount: number };
      storageProvider: string;
    }>('/api/v1/platform/textbook-governance/observability'),

  listAuditLogs: (limit = 100) =>
    callControlPlane<GovernanceAuditEntry[]>(`/api/v1/platform/textbook-governance/audit-logs?limit=${limit}`)
};
