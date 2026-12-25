import { unifiedApiClient } from './unifiedApiClient';
import type {
  FeatureLifecycleState,
  FeatureReadinessReport,
  InstanceFeatureRecord,
  InstanceFeatureTransitionEvent,
  ReusableFeatureId
} from '../../packages/shared-types/src/reusableFeatures';

export interface ReusableFeatureCatalogItem {
  featureId: ReusableFeatureId;
  templateId: string;
  templateVersion: string;
  title: string;
  summary: string;
  independentFrom: ReusableFeatureId[];
  defaultSettings: Record<string, unknown>;
  requiredMigrations: readonly number[];
  requiredPermissions: readonly string[];
  honestLimitations: readonly string[];
  readiness: FeatureReadinessReport;
}

export const reusableFeaturesClient = {
  // Feature Lifecycle & Catalog
  getCatalog: (scope: 'control_plane' | 'school_flow' = 'school_flow', instanceId?: string) =>
    scope === 'control_plane'
      ? unifiedApiClient.requestAuthenticatedControlPlane<{ success: boolean; features: ReusableFeatureCatalogItem[] }>(
          '/api/v1/features/catalog',
          { method: 'GET', cache: 'no-store' }
        )
      : unifiedApiClient.requestSchoolFlow<{ success: boolean; features: ReusableFeatureCatalogItem[] }>(
          '/api/v1/features/catalog',
          { method: 'GET', cache: 'no-store' },
          instanceId
        ),

  listInstanceFeatures: (instanceId: string) =>
    unifiedApiClient.requestSchoolFlow<{ success: boolean; features: InstanceFeatureRecord[] }>(
      `/api/v1/features/instances/${encodeURIComponent(instanceId)}`,
      { method: 'GET', cache: 'no-store' },
      instanceId
    ),

  listFeatureEvents: (instanceId: string, featureId?: ReusableFeatureId) => {
    const qs = featureId ? `?featureId=${encodeURIComponent(featureId)}` : '';
    return unifiedApiClient.requestSchoolFlow<{ success: boolean; events: InstanceFeatureTransitionEvent[] }>(
      `/api/v1/features/instances/${encodeURIComponent(instanceId)}/events${qs}`,
      { method: 'GET', cache: 'no-store' },
      instanceId
    );
  },

  provisionFeatureBundle: (
    instanceId: string,
    body: {
      schoolId?: string | null;
      selectedFeatures: ReusableFeatureId[];
      featureSettings?: Partial<Record<ReusableFeatureId, unknown>>;
    }
  ) =>
    unifiedApiClient.requestSchoolFlow<{ success: boolean; features: InstanceFeatureRecord[] }>(
      `/api/v1/features/instances/${encodeURIComponent(instanceId)}/provision`,
      { method: 'POST', body: JSON.stringify(body) },
      instanceId
    ),

  transitionFeature: (
    instanceId: string,
    featureId: ReusableFeatureId,
    action:
      | 'install'
      | 'configure'
      | 'entitle'
      | 'enable'
      | 'mark_operational'
      | 'mark_degraded'
      | 'suspend'
      | 'disable'
      | 'upgrade'
      | 'deprovision',
    body: {
      schoolId?: string | null;
      settings?: unknown;
      templateVersion?: string;
      reason?: string;
      entitled?: boolean;
    } = {}
  ) =>
    unifiedApiClient.requestSchoolFlow<{ success: boolean; feature: InstanceFeatureRecord }>(
      `/api/v1/features/instances/${encodeURIComponent(instanceId)}/${encodeURIComponent(featureId)}/${action}`,
      { method: 'POST', body: JSON.stringify(body) },
      instanceId
    ),

  // 1. Adaptive Remedial Engine
  remedial: {
    getPolicy: (instanceId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; policy: Record<string, unknown> }>(
        '/api/v1/remedial/policy',
        { method: 'GET', cache: 'no-store' },
        instanceId
      ),
    updatePolicy: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; policy: Record<string, unknown> }>(
        '/api/v1/remedial/policy',
        { method: 'PUT', body: JSON.stringify(body) },
        instanceId
      ),
    listGaps: (instanceId: string, filters?: { studentId?: string; masteryStatus?: string }) => {
      const qs = new URLSearchParams();
      if (filters?.studentId) qs.set('studentId', filters.studentId);
      if (filters?.masteryStatus) qs.set('masteryStatus', filters.masteryStatus);
      const q = qs.toString() ? `?${qs.toString()}` : '';
      return unifiedApiClient.requestSchoolFlow<{ success: boolean; gaps: Record<string, unknown>[] }>(
        `/api/v1/remedial/gaps${q}`,
        { method: 'GET', cache: 'no-store' },
        instanceId
      );
    },
    recordEvidence: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; evidenceId: string; percentageScore: number; gapId: string | null; gapStatus: string }>(
        '/api/v1/remedial/evidence',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    draftIntervention: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; intervention: Record<string, unknown> }>(
        '/api/v1/remedial/interventions',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    reviewIntervention: (instanceId: string, interventionId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; intervention: Record<string, unknown> }>(
        `/api/v1/remedial/interventions/${encodeURIComponent(interventionId)}/review`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    assignIntervention: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; assignment: Record<string, unknown> }>(
        '/api/v1/remedial/assignments',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    completeAssignment: (instanceId: string, assignmentId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; assignment: Record<string, unknown> }>(
        `/api/v1/remedial/assignments/${encodeURIComponent(assignmentId)}/complete`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    recordReassessment: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; reassessmentId: string; masteryStatus: string; escalationTriggered: boolean }>(
        '/api/v1/remedial/reassessments',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    overrideMastery: (instanceId: string, gapId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; gap: Record<string, unknown> }>(
        `/api/v1/remedial/gaps/${encodeURIComponent(gapId)}/override`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    getAnalytics: (instanceId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; analytics: Record<string, unknown> }>(
        '/api/v1/remedial/analytics',
        { method: 'GET', cache: 'no-store' },
        instanceId
      )
  },

  // 2. AI Curriculum Advisor & Platform AI Admin
  aiAdvisor: {
    getConfig: (instanceId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; config: Record<string, unknown> }>(
        '/api/v1/ai-advisor/config',
        { method: 'GET', cache: 'no-store' },
        instanceId
      ),
    updateConfig: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; config: Record<string, unknown> }>(
        '/api/v1/ai-advisor/config',
        { method: 'PUT', body: JSON.stringify(body) },
        instanceId
      ),
    assistCurriculum: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; data: Record<string, unknown>; quotaNotice?: string | null }>(
        '/api/v1/ai-advisor/curriculum-assist',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    askTutor: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; data: Record<string, unknown> }>(
        '/api/v1/ai-advisor/student-tutor',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    getUsage: (instanceId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; usage: Record<string, unknown> }>(
        '/api/v1/ai-advisor/usage',
        { method: 'GET', cache: 'no-store' },
        instanceId
      ),
    platformGetProviders: () =>
      unifiedApiClient.requestAuthenticatedControlPlane<{ success: boolean; provider: Record<string, unknown> }>(
        '/api/v1/platform/ai/providers',
        { method: 'GET', cache: 'no-store' }
      ),
    platformUpdateProviders: (body: Record<string, unknown>) =>
      unifiedApiClient.requestAuthenticatedControlPlane<{ success: boolean; provider: Record<string, unknown> }>(
        '/api/v1/platform/ai/providers',
        { method: 'PUT', body: JSON.stringify(body) }
      ),
    platformGetUsage: () =>
      unifiedApiClient.requestAuthenticatedControlPlane<{ success: boolean; summary: Record<string, unknown>; recentRequests: Record<string, unknown>[] }>(
        '/api/v1/platform/ai/usage',
        { method: 'GET', cache: 'no-store' }
      )
  },

  // 3. Secure CBT Lockdown
  cbt: {
    listExams: (instanceId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; exams: Record<string, unknown>[] }>(
        '/api/v1/cbt/exams',
        { method: 'GET', cache: 'no-store' },
        instanceId
      ),
    createExam: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; exam: Record<string, unknown> }>(
        '/api/v1/cbt/exams',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    createExamFromSnapshot: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; exam: Record<string, unknown> }>(
        '/api/v1/cbt/exams/from-snapshot',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    approveExam: (instanceId: string, examId: string, body: { decision: 'approved' | 'rejected'; notes?: string }) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; examId: string; status: string }>(
        `/api/v1/cbt/exams/${encodeURIComponent(examId)}/approve`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    startSession: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/cbt/sessions/start',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    autosaveAnswer: (instanceId: string, sessionId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/cbt/sessions/${encodeURIComponent(sessionId)}/answers`,
        { method: 'PUT', body: JSON.stringify(body) },
        instanceId
      ),
    recordIncident: (instanceId: string, sessionId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/cbt/sessions/${encodeURIComponent(sessionId)}/incidents`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    submitSession: (instanceId: string, sessionId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/cbt/sessions/${encodeURIComponent(sessionId)}/submit`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    listInvigilatorSessions: (instanceId: string, examId?: string) => {
      const qs = examId ? `?examId=${encodeURIComponent(examId)}` : '';
      return unifiedApiClient.requestSchoolFlow<{ success: boolean; sessions: Record<string, unknown>[] }>(
        `/api/v1/cbt/invigilator/sessions${qs}`,
        { method: 'GET', cache: 'no-store' },
        instanceId
      );
    },
    invigilatorAction: (instanceId: string, sessionId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/cbt/invigilator/sessions/${encodeURIComponent(sessionId)}/actions`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    publishResults: (instanceId: string, examId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/cbt/marking/${encodeURIComponent(examId)}/publish`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    listExamResults: (instanceId: string, examId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; results: Record<string, unknown>[] }>(
        `/api/v1/cbt/exams/${encodeURIComponent(examId)}/results`,
        { method: 'GET', cache: 'no-store' },
        instanceId
      ),
    getMyPublishedResult: (instanceId: string, examId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; result: Record<string, unknown> }>(
        `/api/v1/cbt/exams/${encodeURIComponent(examId)}/my-result`,
        { method: 'GET', cache: 'no-store' },
        instanceId
      ),
    markSubmission: (instanceId: string, examId: string, submissionId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; result: Record<string, unknown> }>(
        `/api/v1/cbt/exams/${encodeURIComponent(examId)}/submissions/${encodeURIComponent(submissionId)}/mark`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    moderateResult: (instanceId: string, resultId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; result: Record<string, unknown> }>(
        `/api/v1/cbt/results/${encodeURIComponent(resultId)}/moderate`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    approveResults: (instanceId: string, examId: string, body: { approvalNotes?: string } = {}) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; examId: string; approvedCount: number; results: Record<string, unknown>[] }>(
        `/api/v1/cbt/exams/${encodeURIComponent(examId)}/results/approve`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    publishApprovedResults: (instanceId: string, examId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; published: boolean; examId: string; candidateCount: number; publicationChecksum: string; results: Record<string, unknown>[] }>(
        `/api/v1/cbt/exams/${encodeURIComponent(examId)}/results/publish-approved`,
        { method: 'POST', body: JSON.stringify({}) },
        instanceId
      ),
    submitAppeal: (instanceId: string, resultId: string, body: { reason: string }) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; appeal: Record<string, unknown> }>(
        `/api/v1/cbt/results/${encodeURIComponent(resultId)}/appeals`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    resolveAppeal: (
      instanceId: string,
      appealId: string,
      body: { decision: 'upheld_score_changed' | 'dismissed'; revisedScore?: number; resolutionNotes: string }
    ) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; appeal: Record<string, unknown>; result: Record<string, unknown> }>(
        `/api/v1/cbt/appeals/${encodeURIComponent(appealId)}/resolve`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    listResultAuditLogs: (instanceId: string, examId: string) =>
      unifiedApiClient.requestSchoolFlow<{ success: boolean; logs: Record<string, unknown>[] }>(
        `/api/v1/cbt/exams/${encodeURIComponent(examId)}/results/audit`,
        { method: 'GET', cache: 'no-store' },
        instanceId
      )
  },

  // 4. Bursary PSP Multi-Split
  bursary: {
    getOverview: (instanceId: string, schoolId?: string) => {
      const qs = schoolId ? `?schoolId=${encodeURIComponent(schoolId)}` : '';
      return unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/bursary/overview${qs}`,
        { method: 'GET', cache: 'no-store' },
        instanceId
      );
    },
    createFeeSchedule: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/bursary/fee-schedules',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    issueInvoice: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/bursary/invoices',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    createAllocationRule: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/bursary/allocation-rules',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    approveAllocationRule: (instanceId: string, ruleId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/bursary/allocation-rules/${encodeURIComponent(ruleId)}/approve`,
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    initializePayment: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/bursary/payments/initialize',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    runReconciliation: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/bursary/reconciliation',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    issueRefund: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/bursary/refunds',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    retryDeadLetter: (instanceId: string, deadLetterId: string) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/bursary/webhooks/dead-letters/${encodeURIComponent(deadLetterId)}/retry`,
        { method: 'POST', body: JSON.stringify({}) },
        instanceId
      )
  },

  // 5. Parent-Ward Security Hub
  parentWard: {
    getMyWards: (instanceId: string, studentId?: string) => {
      const qs = studentId ? `?studentId=${encodeURIComponent(studentId)}` : '';
      return unifiedApiClient.requestSchoolFlow<{ success: boolean; wards: Record<string, unknown>[] }>(
        `/api/v1/parent-ward/my-wards${qs}`,
        { method: 'GET', cache: 'no-store' },
        instanceId
      );
    },
    bindGuardian: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/parent-ward/bindings',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    revokeBinding: (instanceId: string, bindingId: string) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/parent-ward/bindings/${encodeURIComponent(bindingId)}/revoke`,
        { method: 'POST', body: JSON.stringify({}) },
        instanceId
      ),
    upsertPermissions: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/parent-ward/permissions',
        { method: 'PUT', body: JSON.stringify(body) },
        instanceId
      ),
    registerDelegate: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/parent-ward/delegates',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    issuePickupPass: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/parent-ward/pickup-passes',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    revokePickupPass: (instanceId: string, passId: string) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        `/api/v1/parent-ward/pickup-passes/${encodeURIComponent(passId)}/revoke`,
        { method: 'POST', body: JSON.stringify({}) },
        instanceId
      ),
    redeemPickupPass: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/parent-ward/gate/redeem',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      ),
    executeEmergencyRelease: (instanceId: string, body: Record<string, unknown>) =>
      unifiedApiClient.requestSchoolFlow<Record<string, unknown>>(
        '/api/v1/parent-ward/gate/emergency-release',
        { method: 'POST', body: JSON.stringify(body) },
        instanceId
      )
  }
};

export type { FeatureLifecycleState, InstanceFeatureRecord, ReusableFeatureId };
