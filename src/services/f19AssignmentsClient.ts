import type {
  F19AnalyticsSummary,
  F19AssignmentRecord,
  F19AssignmentType,
  F19AssessmentRecord,
  F19DeliveryOutboxRecord,
  F19DifficultyLevel,
  F19InstructionalCoverageStatus,
  F19ParentAssignmentView,
  F19PedagogicalMode,
  F19QuestionType,
  F19RecipientRecord,
  F19SchoolProvisioningRecord,
  F19StudentEnrollmentRecord,
  F19StudentSafeAssignment,
  F19SubmissionFormat,
  F19SubmissionRecord
} from '../../packages/shared-types/src/f19Assignments';

export interface F19ClientContext {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  actorId: string;
  actorName: string;
  actorRole: 'teacher' | 'student' | 'parent' | 'school_admin';
}

export const DEFAULT_GREENFIELD_TEACHER_CTX: F19ClientContext = {
  tenantId: 'tenant-greenfield',
  schoolId: 'school-greenfield',
  applicationInstanceId: 'inst-greenfield-01',
  actorId: 'usr-teacher-01',
  actorName: 'Mr. Daniel Adeyemi',
  actorRole: 'teacher'
};

export const DEFAULT_GREENFIELD_STUDENT_CTX: F19ClientContext = {
  tenantId: 'tenant-greenfield',
  schoolId: 'school-greenfield',
  applicationInstanceId: 'inst-greenfield-01',
  actorId: 'usr-student-01',
  actorName: 'David K. Eze',
  actorRole: 'student'
};

export const DEFAULT_GREENFIELD_PARENT_CTX: F19ClientContext = {
  tenantId: 'tenant-greenfield',
  schoolId: 'school-greenfield',
  applicationInstanceId: 'inst-greenfield-01',
  actorId: 'usr-parent-01',
  actorName: 'Chief O. Eze',
  actorRole: 'parent'
};

export class F19ClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'F19ClientError';
  }
}

async function f19Fetch<T>(
  ctx: F19ClientContext,
  path: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(`/api/v1/f19${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'x-f19-tenant-id': ctx.tenantId,
      'x-f19-school-id': ctx.schoolId,
      'x-f19-instance-id': ctx.applicationInstanceId,
      'x-f19-actor-id': ctx.actorId,
      'x-f19-actor-name': ctx.actorName,
      'x-f19-actor-role': ctx.actorRole,
      'x-source-application': 'curriculum_flow',
      ...(init?.headers || {})
    }
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new F19ClientError(
      res.status,
      String(data?.code || 'F19_REQUEST_FAILED'),
      String(data?.error || `Request failed with status ${res.status}`)
    );
  }
  return data as T;
}

export interface StudentInboxItem {
  assignment: F19StudentSafeAssignment;
  recipient: F19RecipientRecord;
  submission: F19SubmissionRecord | null;
  releasedAssessment: {
    totalScore: number;
    maxMarks: number;
    percentage: number;
    teacherComments: string;
    corrections: string[];
    resubmissionRequested: boolean;
    resubmissionInstructions: string | null;
    releasedAt: string | null;
  } | null;
  isOverdue: boolean;
}

export const f19AssignmentsClient = {
  getProvisioningStatus: (ctx: F19ClientContext) =>
    f19Fetch<{ provisioned: boolean; record: F19SchoolProvisioningRecord | null }>(ctx, '/provisioning/status'),

  listStudents: (ctx: F19ClientContext) =>
    f19Fetch<{ students: F19StudentEnrollmentRecord[] }>(ctx, '/students'),

  listTeacherAssignments: (ctx: F19ClientContext) =>
    f19Fetch<{ assignments: F19AssignmentRecord[] }>(ctx, '/assignments'),

  createManualAssignment: (
    ctx: F19ClientContext,
    payload: {
      classGrade: string;
      subject: string;
      topic: string;
      subtopic?: string;
      assignmentType: F19AssignmentType;
      pedagogicalMode: F19PedagogicalMode;
      instructionalCoverage: F19InstructionalCoverageStatus;
      instructionalContextSummary?: string;
      remediationTargetGaps?: string[];
      title: string;
      instructions: string;
      difficulty?: F19DifficultyLevel;
      expectedDurationMinutes?: number;
      submissionFormat?: F19SubmissionFormat;
      submissionDeadline: string;
      questions: Array<{
        questionType: F19QuestionType;
        prompt: string;
        marks: number;
        suggestedAnswer: string;
        markingRubric: string;
        objectiveAutoGradable?: boolean;
      }>;
    }
  ) =>
    f19Fetch<{ assignment: F19AssignmentRecord }>(ctx, '/assignments', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  generateWithVertexAi: (
    ctx: F19ClientContext,
    payload: {
      classGrade: string;
      subject: string;
      topic: string;
      subtopic?: string;
      assignmentType: F19AssignmentType;
      pedagogicalMode: F19PedagogicalMode;
      instructionalCoverage: F19InstructionalCoverageStatus;
      instructionalContextSummary?: string;
      remediationTargetGaps?: string[];
      difficulty?: F19DifficultyLevel;
      questionCount?: number;
      questionTypes?: F19QuestionType[];
      totalMarks?: number;
      expectedDurationMinutes?: number;
      submissionFormat?: F19SubmissionFormat;
      submissionDeadline: string;
    }
  ) =>
    f19Fetch<{ assignment: F19AssignmentRecord }>(ctx, '/assignments/generate-ai', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  approveAssignment: (ctx: F19ClientContext, assignmentId: string) =>
    f19Fetch<{ assignment: F19AssignmentRecord }>(ctx, `/assignments/${assignmentId}/approve`, {
      method: 'POST'
    }),

  publishAssignment: (
    ctx: F19ClientContext,
    assignmentId: string,
    payload: {
      targetingMode: 'entire_class' | 'selected_students' | 'student_group' | 'individual_student';
      selectedStudentIds?: string[];
      studentGroupId?: string;
      dispatchWhatsApp?: boolean;
    }
  ) =>
    f19Fetch<{
      assignment: F19AssignmentRecord;
      recipients: F19RecipientRecord[];
      outboxRecords: F19DeliveryOutboxRecord[];
    }>(ctx, `/assignments/${assignmentId}/publish`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  withdrawAssignment: (ctx: F19ClientContext, assignmentId: string, reason: string) =>
    f19Fetch<{ assignment: F19AssignmentRecord }>(ctx, `/assignments/${assignmentId}/withdraw`, {
      method: 'POST',
      body: JSON.stringify({ reason })
    }),

  duplicateAssignment: (ctx: F19ClientContext, assignmentId: string) =>
    f19Fetch<{ assignment: F19AssignmentRecord }>(ctx, `/assignments/${assignmentId}/duplicate`, {
      method: 'POST'
    }),

  listAssignmentSubmissions: (ctx: F19ClientContext, assignmentId: string) =>
    f19Fetch<{
      submissions: Array<{ submission: F19SubmissionRecord; assessment: F19AssessmentRecord | null }>;
    }>(ctx, `/assignments/${assignmentId}/submissions`),

  requestAiDraftGrade: (ctx: F19ClientContext, submissionId: string) =>
    f19Fetch<{ assessment: F19AssessmentRecord }>(ctx, `/submissions/${submissionId}/ai-draft-grade`, {
      method: 'POST'
    }),

  gradeAndApproveSubmission: (
    ctx: F19ClientContext,
    submissionId: string,
    payload: {
      subjectiveScore: number;
      teacherComments: string;
      corrections?: string[];
      resubmissionRequested?: boolean;
      resubmissionInstructions?: string | null;
      releaseImmediately?: boolean;
    }
  ) =>
    f19Fetch<{ assessment: F19AssessmentRecord }>(ctx, `/submissions/${submissionId}/grade`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  releaseAssessment: (ctx: F19ClientContext, submissionId: string) =>
    f19Fetch<{ assessment: F19AssessmentRecord }>(ctx, `/submissions/${submissionId}/release`, {
      method: 'POST'
    }),

  listDeliveryOutbox: (ctx: F19ClientContext, assignmentId?: string) =>
    f19Fetch<{ outbox: F19DeliveryOutboxRecord[] }>(
      ctx,
      assignmentId ? `/delivery-outbox?assignmentId=${encodeURIComponent(assignmentId)}` : '/delivery-outbox'
    ),

  retryDelivery: (ctx: F19ClientContext, outboxId: string) =>
    f19Fetch<{ outbox: F19DeliveryOutboxRecord }>(ctx, `/delivery-outbox/${outboxId}/retry`, {
      method: 'POST'
    }),

  getAnalytics: (ctx: F19ClientContext) =>
    f19Fetch<{ analytics: F19AnalyticsSummary }>(ctx, '/analytics'),

  listStudentAssignments: (ctx: F19ClientContext) =>
    f19Fetch<{ items: StudentInboxItem[] }>(ctx, '/student/assignments'),

  submitStudentAssignment: (
    ctx: F19ClientContext,
    assignmentId: string,
    payload: {
      textResponse?: string;
      questionAnswers?: Array<{ questionId: string; answerText: string }>;
      attachments?: Array<{ fileName: string; mimeType: string; byteLength: number }>;
    }
  ) =>
    f19Fetch<{ submission: F19SubmissionRecord; submitted: boolean }>(
      ctx,
      `/student/assignments/${assignmentId}/submit`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    ),

  listParentWardAssignments: (ctx: F19ClientContext, studentId: string) =>
    f19Fetch<{ assignments: F19ParentAssignmentView[] }>(
      ctx,
      `/parent/wards/${encodeURIComponent(studentId)}/assignments`
    )
};
