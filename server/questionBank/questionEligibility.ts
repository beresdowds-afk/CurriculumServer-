/**
 * Authoritative, non-bypassable question eligibility & approval gate shared across
 * all examination construction, blueprint execution, AI generation reuse, publication,
 * and CBT creation workflows.
 */

export type CanonicalQuestionReviewStatus =
  | 'draft'
  | 'pending_review'
  | 'changes_requested'
  | 'approved'
  | 'rejected'
  | 'withdrawn';

export interface QuestionEligibilityCandidate {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId?: string | null;
  topicReferenceId?: string | null;
  questionType: string;
  stem: string;
  options?: unknown;
  correctAnswer?: string | null;
  marks: number;
  sourceType?: string | null;
  reviewStatus: string;
  archivedAt?: string | Date | null;
  copyrightStatus?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ExamEligibilityCriteria {
  tenantId: string;
  applicationInstanceId: string;
  subjectReferenceId?: string;
  classGradeName?: string;
  allowAiPracticeQuestions?: boolean;
  allowVerifiedPastQuestions?: boolean;
}

export type QuestionIneligibilityReasonCode =
  | 'QUESTION_NOT_FOUND_OR_FOREIGN_TENANT'
  | 'QUESTION_NOT_APPROVED'
  | 'QUESTION_DRAFT_BLOCKED'
  | 'QUESTION_PENDING_REVIEW_BLOCKED'
  | 'QUESTION_CHANGES_REQUESTED_BLOCKED'
  | 'QUESTION_REJECTED_BLOCKED'
  | 'QUESTION_WITHDRAWN_BLOCKED'
  | 'QUESTION_ARCHIVED_BLOCKED'
  | 'SUBJECT_MISMATCH'
  | 'CLASS_GRADE_MISMATCH'
  | 'RIGHTS_REVIEW_REQUIRED'
  | 'COPYRIGHT_RESTRICTED'
  | 'PROVENANCE_POLICY_DISALLOWED'
  | 'CONTENT_VALIDATION_FAILED';

export interface QuestionIneligibilityDetail {
  questionId: string;
  reasonCode: QuestionIneligibilityReasonCode;
  reviewStatus?: string;
  message: string;
}

export interface QuestionEligibilityEvaluation {
  eligible: boolean;
  errorCode: 'UNAPPROVED_QUESTIONS_BLOCKED' | 'INELIGIBLE_QUESTIONS_BLOCKED' | null;
  message: string | null;
  ineligibleQuestions: QuestionIneligibilityDetail[];
}

function normalizeComparable(value: string | null | undefined): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function subjectsCompatible(examSubject: string | undefined, questionSubject: string): boolean {
  if (!examSubject) return true;
  const a = normalizeComparable(examSubject);
  const b = normalizeComparable(questionSubject);
  if (a === b) return true;
  // Support canonical NERDC aliases (e.g. "nerdc-mathematics" <-> "general mathematics" <-> "mathematics")
  const canonicalize = (s: string) =>
    s
      .replace(/^nerdc[-_\s]+/, '')
      .replace(/^sub[-_\s]+/, '')
      .replace(/^general\s+/, '')
      .replace(/\bmath\b/, 'mathematics')
      .trim();
  return canonicalize(a) === canonicalize(b);
}

export function evaluateQuestionsEligibilityForExam(
  requestedQuestionIds: string[],
  loadedQuestions: QuestionEligibilityCandidate[],
  criteria: ExamEligibilityCriteria
): QuestionEligibilityEvaluation {
  const byId = new Map<string, QuestionEligibilityCandidate>();
  for (const q of loadedQuestions) {
    byId.set(q.id, q);
  }

  const ineligibleQuestions: QuestionIneligibilityDetail[] = [];
  let hasApprovalFailure = false;

  for (const questionId of requestedQuestionIds) {
    const q = byId.get(questionId);
    if (!q || q.tenantId !== criteria.tenantId || q.applicationInstanceId !== criteria.applicationInstanceId) {
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'QUESTION_NOT_FOUND_OR_FOREIGN_TENANT',
        message: 'Question does not exist in this school instance.'
      });
      continue;
    }

    if (q.archivedAt) {
      hasApprovalFailure = true;
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'QUESTION_ARCHIVED_BLOCKED',
        reviewStatus: q.reviewStatus,
        message: 'Archived questions cannot be included in an examination.'
      });
      continue;
    }

    const status = String(q.reviewStatus || '').trim().toLowerCase();
    if (status !== 'approved') {
      hasApprovalFailure = true;
      const reasonCode: QuestionIneligibilityReasonCode =
        status === 'draft'
          ? 'QUESTION_DRAFT_BLOCKED'
          : status === 'pending_review'
          ? 'QUESTION_PENDING_REVIEW_BLOCKED'
          : status === 'changes_requested'
          ? 'QUESTION_CHANGES_REQUESTED_BLOCKED'
          : status === 'rejected'
          ? 'QUESTION_REJECTED_BLOCKED'
          : status === 'withdrawn'
          ? 'QUESTION_WITHDRAWN_BLOCKED'
          : 'QUESTION_NOT_APPROVED';
      ineligibleQuestions.push({
        questionId,
        reasonCode,
        reviewStatus: status || 'unknown',
        message: `Question has status "${status || 'unknown'}" and must be formally approved before examination inclusion.`
      });
      continue;
    }

    if (!subjectsCompatible(criteria.subjectReferenceId, q.subjectReferenceId)) {
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'SUBJECT_MISMATCH',
        reviewStatus: status,
        message: `Question subject "${q.subjectReferenceId}" does not match examination subject "${criteria.subjectReferenceId}".`
      });
      continue;
    }

    if (
      criteria.classGradeName &&
      normalizeComparable(criteria.classGradeName) !== normalizeComparable(q.classGradeName)
    ) {
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'CLASS_GRADE_MISMATCH',
        reviewStatus: status,
        message: `Question class "${q.classGradeName}" does not match examination class "${criteria.classGradeName}".`
      });
      continue;
    }

    const copyrightStatus = String(
      q.copyrightStatus || (q.metadata && typeof q.metadata.copyrightStatus === 'string' ? q.metadata.copyrightStatus : '') || 'school_owned'
    )
      .trim()
      .toLowerCase();
    if (copyrightStatus === 'restricted') {
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'COPYRIGHT_RESTRICTED',
        reviewStatus: status,
        message: 'Question has restricted copyright status and cannot be included in an examination.'
      });
      continue;
    }
    if (copyrightStatus === 'rights_review_required') {
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'RIGHTS_REVIEW_REQUIRED',
        reviewStatus: status,
        message: 'Question requires copyright/rights clearance before examination inclusion.'
      });
      continue;
    }

    if (criteria.allowAiPracticeQuestions === false && q.sourceType === 'ai_practice') {
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'PROVENANCE_POLICY_DISALLOWED',
        reviewStatus: status,
        message: 'Examination blueprint policy disallows AI-generated practice questions.'
      });
      continue;
    }

    if (criteria.allowVerifiedPastQuestions === false && q.sourceType === 'verified_past_question') {
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'PROVENANCE_POLICY_DISALLOWED',
        reviewStatus: status,
        message: 'Examination blueprint policy disallows past examination questions.'
      });
      continue;
    }

    if (!String(q.stem || '').trim() || !Number.isFinite(q.marks) || q.marks <= 0) {
      ineligibleQuestions.push({
        questionId,
        reasonCode: 'CONTENT_VALIDATION_FAILED',
        reviewStatus: status,
        message: 'Question failed minimum content validation (stem and positive marks required).'
      });
    }
  }

  if (ineligibleQuestions.length === 0) {
    return {
      eligible: true,
      errorCode: null,
      message: null,
      ineligibleQuestions: []
    };
  }

  return {
    eligible: false,
    errorCode: hasApprovalFailure ? 'UNAPPROVED_QUESTIONS_BLOCKED' : 'INELIGIBLE_QUESTIONS_BLOCKED',
    message: hasApprovalFailure
      ? `${ineligibleQuestions.length} selected question(s) are not approved or are archived/withdrawn and cannot be included in an examination.`
      : `${ineligibleQuestions.length} selected question(s) failed examination eligibility checks.`,
    ineligibleQuestions
  };
}
