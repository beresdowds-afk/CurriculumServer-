import crypto from 'node:crypto';
import type {
  AssessmentExamBodyStandard,
  AssessmentGenerationJobDto,
  AssessmentGenerationJobStatus,
  AssessmentPublicationStatus,
  AssessmentUniquenessTier,
  ConfidentialAnswerKeyDto,
  ConfidentialMarkingSchemeEntryDto,
  GeneratedAssessmentQuestionDto,
  PublishedExamSnapshotDto,
  SchoolAiQuotaDto,
  SchoolAiUsageSummaryDto,
  SchoolAssessmentCategory,
  SchoolExamConfigurationDto,
  StudentSafeSnapshotQuestionDto,
  TextbookGroundingReference
} from '../../packages/shared-types/src/assessmentGeneration';
import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
type TenantPrincipal = VerifiedTenantPrincipal;
import {
  SchoolAssessmentError,
  type QuestionFingerprint,
  type StoredAnonymizedAssessmentFingerprint,
  type StoredAnonymizedQuestionFingerprint,
  type ValidatedQuestionCandidate
} from './assessmentTypes';
import { computeCentroidVector, sha256Hex } from './uniquenessEngine';
import {
  evaluateQuestionsEligibilityForExam,
  type QuestionEligibilityCandidate
} from '../questionBank/questionEligibility';

export interface SchoolAssessmentRepositoryContract {
  resolveSchoolIdForInstance(principal: TenantPrincipal, applicationInstanceId: string): Promise<string>;
  findJobByIdempotencyKey(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    idempotencyKey: string
  ): Promise<AssessmentGenerationJobDto | null>;
  createGenerationJob(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      idempotencyKey?: string;
      correlationId: string;
      jobKind: string;
      subjectReferenceId: string;
      classGradeName: string;
      curriculumVersionId: string;
      topicReferenceIds: string[];
      requestPayload: Record<string, unknown>;
      maxAttempts: number;
      requestedBy: string;
      requestedByRole: string;
    }
  ): Promise<AssessmentGenerationJobDto>;
  updateGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    patch: Partial<{
      status: AssessmentGenerationJobStatus;
      textbookSourceIds: string[];
      resultSummary: Record<string, unknown>;
      checkpointState: Record<string, unknown>;
      geminiModel: string;
      attemptCount: number;
      duplicateRejectionsCount: number;
      validationRejectionsCount: number;
      promptTokens: number;
      candidatesTokens: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
      errorCode: string | null;
      errorMessage: string | null;
      startedAt: string;
      completedAt: string;
      lastCheckpointAt: string;
      preservedQuestionIds: string[];
      resumedCount: number;
    }>
  ): Promise<AssessmentGenerationJobDto>;
  recordGenerationHistory(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      jobId: string;
      attemptNumber: number;
      stage:
        | 'textbook_retrieval'
        | 'gemini_invocation'
        | 'schema_validation'
        | 'uniqueness_verification'
        | 'persistence'
        | 'recovery'
        | 'cancellation';
      outcome: 'succeeded' | 'retrying' | 'rejected_duplicate' | 'rejected_validation' | 'failed';
      geminiModel?: string;
      promptNonce?: string;
      acceptedCount?: number;
      rejectedDuplicateCount?: number;
      rejectedValidationCount?: number;
      promptTokens?: number;
      candidatesTokens?: number;
      latencyMs?: number;
      details?: Record<string, unknown>;
    }
  ): Promise<void>;
  getGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string
  ): Promise<AssessmentGenerationJobDto | null>;
  listGenerationJobs(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    limit?: number
  ): Promise<AssessmentGenerationJobDto[]>;
  cancelGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    actorUserId: string
  ): Promise<AssessmentGenerationJobDto>;
  recoverInterruptedJobs(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    staleBeforeIso: string
  ): Promise<AssessmentGenerationJobDto[]>;
  fetchAnonymizedQuestionFingerprints(
    principal: TenantPrincipal,
    subjectReferenceId: string,
    classGradeName: string,
    topicReferenceId?: string
  ): Promise<StoredAnonymizedQuestionFingerprint[]>;
  fetchAnonymizedAssessmentFingerprints(
    principal: TenantPrincipal,
    subjectReferenceId: string,
    classGradeName: string,
    assessmentCategory?: SchoolAssessmentCategory
  ): Promise<StoredAnonymizedAssessmentFingerprint[]>;
  persistGeneratedQuestions(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      jobId: string;
      subjectReferenceId: string;
      classGradeName: string;
      curriculumVersionId: string;
      assessmentTier: AssessmentUniquenessTier;
      geminiModel: string;
      promptNonce: string;
      createdBy: string;
      candidates: ValidatedQuestionCandidate[];
    }
  ): Promise<GeneratedAssessmentQuestionDto[]>;
  getQuestionsByIds(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    questionIds: string[]
  ): Promise<GeneratedAssessmentQuestionDto[]>;
  updateQuestionContent(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    patch: {
      stem?: string;
      correctAnswer?: string;
      explanation?: string;
      marks?: number;
      changeReason: string;
      authoredBy: string;
    }
  ): Promise<GeneratedAssessmentQuestionDto>;
  createSchoolExamConfiguration(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      jobId: string;
      title: string;
      assessmentCategory: SchoolAssessmentCategory;
      examBodyStandard?: AssessmentExamBodyStandard | null;
      subjectReferenceId: string;
      classGradeName: string;
      term: string;
      academicSession: string;
      curriculumVersionId: string;
      durationMinutes: number;
      totalMarks: number;
      instructions: string[];
      selectedQuestions: GeneratedAssessmentQuestionDto[];
      questionFingerprints: QuestionFingerprint[];
      textbookReferences: TextbookGroundingReference[];
      markingScheme: ConfidentialMarkingSchemeEntryDto[];
      createdBy: string;
      authorizedReuseQuestionIds?: string[];
      authorizedReuseReason?: string;
      parentExamId?: string | null;
      revisionNumber?: number;
    }
  ): Promise<SchoolExamConfigurationDto>;
  getSchoolExamConfiguration(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    examId: string
  ): Promise<SchoolExamConfigurationDto | null>;
  listSchoolExamConfigurations(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    filters?: { subjectReferenceId?: string; classGradeName?: string; assessmentCategory?: SchoolAssessmentCategory }
  ): Promise<SchoolExamConfigurationDto[]>;
  reviewSchoolExam(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      examId: string;
      decision: 'submitted' | 'approved' | 'rejected' | 'changes_requested';
      reviewerId: string;
      reviewerRole: string;
      notes: string;
    }
  ): Promise<SchoolExamConfigurationDto>;
  publishImmutableExamSnapshot(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      examId: string;
      publishedBy: string;
      publishedByRole: string;
      notes?: string;
    }
  ): Promise<PublishedExamSnapshotDto>;
  getPublishedExamSnapshot(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    examId: string,
    options: { includeConfidentialKeys: boolean }
  ): Promise<PublishedExamSnapshotDto | null>;
  recordExamPrintAudit?(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      examConfigurationId: string;
      snapshotId: string;
      snapshotVersion: number;
      snapshotSha256: string;
      paperVariant: string;
      includeOmrSheet: boolean;
      printedBy: string;
      printedByRole: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<{ id: string; printedAt: string }>;
  recordMarkingSchemeAccessAudit?(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      examConfigurationId: string;
      snapshotId: string;
      actorUserId: string;
      actorRole: string;
    }
  ): Promise<void>;
  recordAiUsage(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      jobId: string;
      operationKind: string;
      geminiModel: string;
      promptTokens: number;
      candidatesTokens: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
      actorUserId: string;
    }
  ): Promise<void>;
  getSchoolAiUsageSummary(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    schoolId: string
  ): Promise<SchoolAiUsageSummaryDto>;
  getSchoolAiQuota?(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<SchoolAiQuotaDto | null>;
  getDailyAndMonthlyUsage?(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<{
    dailyTokens: number;
    monthlyTokens: number;
    monthlyCostUsd: number;
    activeJobs: number;
  }>;
  createExamRevision?(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      parentExamId: string;
      createdBy: string;
      title?: string;
      durationMinutes?: number;
      instructions?: string[];
      selectedQuestionIds?: string[];
    }
  ): Promise<SchoolExamConfigurationDto>;
}

function asArray<T>(val: unknown): T[] {
  return Array.isArray(val) ? (val as T[]) : [];
}

function mapJobRow(row: Record<string, unknown>): AssessmentGenerationJobDto {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    correlationId: String(row.correlation_id),
    jobKind: String(row.job_kind),
    status: String(row.status) as AssessmentGenerationJobStatus,
    subjectReferenceId: String(row.subject_reference_id),
    classGradeName: String(row.class_grade_name),
    curriculumVersionId: String(row.curriculum_version_id),
    topicReferenceIds: asArray<string>(row.topic_reference_ids),
    textbookSourceIds: asArray<string>(row.textbook_source_ids),
    geminiModel: row.gemini_model ? String(row.gemini_model) : null,
    attemptCount: Number(row.attempt_count || 0),
    maxAttempts: Number(row.max_attempts || 3),
    duplicateRejectionsCount: Number(row.duplicate_rejections_count || 0),
    validationRejectionsCount: Number(row.validation_rejections_count || 0),
    promptTokens: Number(row.prompt_tokens || 0),
    candidatesTokens: Number(row.candidates_tokens || 0),
    totalTokens: Number(row.total_tokens || 0),
    estimatedCostUsd: row.estimated_cost_usd !== null && row.estimated_cost_usd !== undefined
      ? Number(row.estimated_cost_usd)
      : null,
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    resultSummary: (row.result_summary && typeof row.result_summary === 'object'
      ? row.result_summary
      : {}) as Record<string, unknown>,
    requestedBy: String(row.requested_by),
    requestedByRole: String(row.requested_by_role),
    startedAt: row.started_at ? new Date(String(row.started_at)).toISOString() : null,
    completedAt: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null,
    lastCheckpointAt: row.last_checkpoint_at ? new Date(String(row.last_checkpoint_at)).toISOString() : null,
    preservedQuestionIds: asArray<string>(row.preserved_question_ids),
    resumedCount: Number(row.resumed_count || 0),
    checkpointState:
      row.checkpoint_state && typeof row.checkpoint_state === 'object'
        ? (row.checkpoint_state as Record<string, unknown>)
        : {},
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapQuestionRow(row: Record<string, unknown>): GeneratedAssessmentQuestionDto {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: row.school_id ? String(row.school_id) : '',
    applicationInstanceId: String(row.application_instance_id),
    subjectReferenceId: String(row.subject_reference_id),
    classGradeName: String(row.class_grade_name),
    curriculumVersionId: String(row.curriculum_version_id),
    topicReferenceId: String(row.topic_reference_id),
    learningObjectiveIds: asArray<string>(row.learning_objective_ids),
    questionType: String(row.question_type) as GeneratedAssessmentQuestionDto['questionType'],
    stem: String(row.stem),
    options: row.options ? asArray(row.options) : null,
    correctAnswer: String(row.correct_answer),
    explanation: String(row.explanation || ''),
    markingRubric: row.marking_rubric ? asArray(row.marking_rubric) : null,
    marks: Number(row.marks || 2),
    difficulty: String(row.difficulty) as 'Easy' | 'Medium' | 'Hard',
    cognitiveDemand: String(row.cognitive_demand || 'Application'),
    sourceType: String(row.source_type) as GeneratedAssessmentQuestionDto['sourceType'],
    sourceReference: row.source_reference ? String(row.source_reference) : null,
    provenanceOrigin: String(row.provenance_origin || 'school_authored') as GeneratedAssessmentQuestionDto['provenanceOrigin'],
    textbookId: row.textbook_id ? String(row.textbook_id) : null,
    textbookTitle: row.textbook_title ? String(row.textbook_title) : null,
    textbookVersion: row.textbook_version ? String(row.textbook_version) : null,
    chapterId: row.chapter_id ? String(row.chapter_id) : null,
    chapterTitle: row.chapter_title ? String(row.chapter_title) : null,
    sectionId: row.section_id ? String(row.section_id) : null,
    sectionTitle: row.section_title ? String(row.section_title) : null,
    canonicalStemHash: row.canonical_stem_hash ? String(row.canonical_stem_hash) : null,
    skeletonHash: row.skeleton_hash ? String(row.skeleton_hash) : null,
    geminiModel: row.gemini_model ? String(row.gemini_model) : null,
    generationJobId: row.generation_job_id ? String(row.generation_job_id) : null,
    version: Number(row.version || 1),
    reviewStatus: String(row.review_status) as GeneratedAssessmentQuestionDto['reviewStatus'],
    reviewerId: row.reviewer_id ? String(row.reviewer_id) : null,
    approvalTimestamp: row.approval_timestamp ? new Date(String(row.approval_timestamp)).toISOString() : null,
    exposureCount: Number(row.exposure_count || 0),
    createdBy: String(row.created_by),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapExamRow(row: Record<string, unknown>): SchoolExamConfigurationDto {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: row.school_id ? String(row.school_id) : '',
    applicationInstanceId: String(row.application_instance_id),
    blueprintId: row.blueprint_id ? String(row.blueprint_id) : null,
    examCode: String(row.exam_code),
    title: String(row.title),
    assessmentCategory: String(row.assessment_category || 'end_of_term_exam') as SchoolAssessmentCategory,
    examBodyStandard: row.exam_body_standard ? (String(row.exam_body_standard) as AssessmentExamBodyStandard) : null,
    subjectReferenceId: String(row.subject_reference_id),
    classGradeName: String(row.class_grade_name),
    term: String(row.term),
    academicSession: String(row.academic_session),
    curriculumVersionId: String(row.curriculum_version_id || 'NERDC-9YEAR-BASIC-2024'),
    durationMinutes: Number(row.duration_minutes || 60),
    totalMarks: Number(row.total_marks || 100),
    instructions: asArray<string>(row.instructions),
    selectedQuestionIds: asArray<string>(row.selected_question_ids),
    generationHash: String(row.generation_hash),
    isLocked: Boolean(row.is_locked),
    authorizedByPrincipal: Boolean(row.authorized_by_principal),
    authorizedBy: row.authorized_by ? String(row.authorized_by) : null,
    authorizedAt: row.authorized_at ? new Date(String(row.authorized_at)).toISOString() : null,
    markingSchemeUnlocked: Boolean(row.marking_scheme_unlocked),
    publicationStatus: String(row.publication_status || 'draft') as AssessmentPublicationStatus,
    activeSnapshotId: row.active_snapshot_id ? String(row.active_snapshot_id) : null,
    generationJobId: row.generation_job_id ? String(row.generation_job_id) : null,
    revisionNumber: Number(row.revision_number || 1),
    parentExamId: row.parent_exam_id ? String(row.parent_exam_id) : null,
    textbookReferences: asArray<TextbookGroundingReference>(row.textbook_references),
    passMark: row.pass_mark !== null && row.pass_mark !== undefined ? Number(row.pass_mark) : null,
    examDate: row.exam_date ? String(row.exam_date) : null,
    scheduledStartAt: row.scheduled_start_at ? new Date(String(row.scheduled_start_at)).toISOString() : null,
    scheduledEndAt: row.scheduled_end_at ? new Date(String(row.scheduled_end_at)).toISOString() : null,
    deliveryMode: (row.delivery_mode ? String(row.delivery_mode) : 'hybrid') as 'printable' | 'cbt' | 'hybrid',
    venue: row.venue ? String(row.venue) : null,
    requiresSeparationOfDuties:
      row.requires_separation_of_duties !== undefined ? Boolean(row.requires_separation_of_duties) : true,
    createdBy: String(row.created_by),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapSnapshotRow(
  row: Record<string, unknown>,
  includeConfidentialKeys: boolean
): PublishedExamSnapshotDto {
  const base: PublishedExamSnapshotDto = {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    examConfigurationId: String(row.exam_configuration_id),
    snapshotVersion: Number(row.snapshot_version || 1),
    publicationStatus: String(row.publication_status) as 'published' | 'superseded',
    examCode: String(row.exam_code),
    title: String(row.title),
    assessmentCategory: String(row.assessment_category) as SchoolAssessmentCategory,
    examBodyStandard: row.exam_body_standard ? (String(row.exam_body_standard) as AssessmentExamBodyStandard) : null,
    subjectReferenceId: String(row.subject_reference_id),
    classGradeName: String(row.class_grade_name),
    term: String(row.term),
    academicSession: String(row.academic_session),
    curriculumVersionId: String(row.curriculum_version_id),
    durationMinutes: Number(row.duration_minutes),
    totalMarks: Number(row.total_marks),
    instructions: asArray<string>(row.instructions),
    studentQuestions: asArray<StudentSafeSnapshotQuestionDto>(row.student_questions_json),
    textbookReferences: asArray<TextbookGroundingReference>(row.textbook_references_json),
    modelProvenance: (row.model_provenance_json && typeof row.model_provenance_json === 'object'
      ? row.model_provenance_json
      : {}) as Record<string, unknown>,
    approvalHistory: asArray(row.approval_history_json),
    snapshotSha256: String(row.snapshot_sha256),
    publishedBy: String(row.published_by),
    publishedByRole: String(row.published_by_role),
    publishedAt: new Date(String(row.published_at)).toISOString()
  };

  if (includeConfidentialKeys) {
    base.answerKeys = asArray<ConfidentialAnswerKeyDto>(row.answer_keys_json);
    base.markingSchemes = asArray<ConfidentialMarkingSchemeEntryDto>(row.marking_schemes_json);
  }
  return base;
}

export class PostgresSchoolAssessmentRepository implements SchoolAssessmentRepositoryContract {
  constructor(private readonly pool: DatabasePool | null | undefined) {}

  private requirePool(): DatabasePool {
    if (!this.pool) {
      throw new SchoolAssessmentError(
        'ASSESSMENT_PERSISTENCE_UNAVAILABLE',
        'PostgreSQL persistence is unavailable for school assessment generation. File-based or in-memory fallbacks are disabled.',
        503
      );
    }
    return this.pool;
  }

  async resolveSchoolIdForInstance(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<string> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const instRes = await client.query<{ school_id: string | null }>(
        `SELECT school_id
         FROM production.application_instances
         WHERE tenant_id = $1 AND id = $2
         LIMIT 1`,
        [principal.tenantId, applicationInstanceId]
      );
      if (instRes.rows[0]?.school_id) {
        return instRes.rows[0].school_id;
      }
      const schoolRes = await client.query<{ id: string }>(
        `SELECT id FROM production.schools WHERE tenant_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [principal.tenantId]
      );
      if (schoolRes.rows[0]?.id) {
        return schoolRes.rows[0].id;
      }
      throw new SchoolAssessmentError(
        'NOT_FOUND',
        'Provisioned school record could not be resolved for the verified tenant and application instance.',
        404
      );
    });
  }

  async findJobByIdempotencyKey(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    idempotencyKey: string
  ): Promise<AssessmentGenerationJobDto | null> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM production.instance_assessment_generation_jobs
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND idempotency_key = $3
         LIMIT 1`,
        [principal.tenantId, applicationInstanceId, idempotencyKey]
      );
      return res.rows[0] ? mapJobRow(res.rows[0]) : null;
    });
  }

  async createGenerationJob(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      idempotencyKey?: string;
      correlationId: string;
      jobKind: string;
      subjectReferenceId: string;
      classGradeName: string;
      curriculumVersionId: string;
      topicReferenceIds: string[];
      requestPayload: Record<string, unknown>;
      maxAttempts: number;
      requestedBy: string;
      requestedByRole: string;
    }
  ): Promise<AssessmentGenerationJobDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.instance_assessment_generation_jobs (
           tenant_id, school_id, application_instance_id, idempotency_key,
           correlation_id, job_kind, status, subject_reference_id,
           class_grade_name, curriculum_version_id, topic_reference_ids,
           request_payload, max_attempts, requested_by, requested_by_role,
           heartbeat_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, 'queued', $7,
           $8, $9, $10::jsonb,
           $11::jsonb, $12, $13, $14,
           now()
         )
         RETURNING *`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          input.idempotencyKey || null,
          input.correlationId,
          input.jobKind,
          input.subjectReferenceId,
          input.classGradeName,
          input.curriculumVersionId,
          JSON.stringify(input.topicReferenceIds),
          JSON.stringify(input.requestPayload),
          input.maxAttempts,
          input.requestedBy,
          input.requestedByRole
        ]
      );
      return mapJobRow(res.rows[0]);
    });
  }

  async updateGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    patch: Partial<{
      status: AssessmentGenerationJobStatus;
      textbookSourceIds: string[];
      resultSummary: Record<string, unknown>;
      checkpointState: Record<string, unknown>;
      geminiModel: string;
      attemptCount: number;
      duplicateRejectionsCount: number;
      validationRejectionsCount: number;
      promptTokens: number;
      candidatesTokens: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
      errorCode: string | null;
      errorMessage: string | null;
      startedAt: string;
      completedAt: string;
      lastCheckpointAt: string;
      preservedQuestionIds: string[];
      resumedCount: number;
    }>
  ): Promise<AssessmentGenerationJobDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const sets: string[] = ['updated_at = now()', 'heartbeat_at = now()'];
      const values: unknown[] = [principal.tenantId, applicationInstanceId, jobId];
      let idx = 4;

      const push = (col: string, val: unknown, cast = '') => {
        sets.push(`${col} = $${idx}${cast}`);
        values.push(val);
        idx += 1;
      };

      if (patch.status !== undefined) push('status', patch.status);
      if (patch.textbookSourceIds !== undefined) push('textbook_source_ids', JSON.stringify(patch.textbookSourceIds), '::jsonb');
      if (patch.resultSummary !== undefined) push('result_summary', JSON.stringify(patch.resultSummary), '::jsonb');
      if (patch.checkpointState !== undefined) push('checkpoint_state', JSON.stringify(patch.checkpointState), '::jsonb');
      if (patch.geminiModel !== undefined) push('gemini_model', patch.geminiModel);
      if (patch.attemptCount !== undefined) push('attempt_count', patch.attemptCount);
      if (patch.duplicateRejectionsCount !== undefined) push('duplicate_rejections_count', patch.duplicateRejectionsCount);
      if (patch.validationRejectionsCount !== undefined) push('validation_rejections_count', patch.validationRejectionsCount);
      if (patch.promptTokens !== undefined) push('prompt_tokens', patch.promptTokens);
      if (patch.candidatesTokens !== undefined) push('candidates_tokens', patch.candidatesTokens);
      if (patch.totalTokens !== undefined) push('total_tokens', patch.totalTokens);
      if (patch.estimatedCostUsd !== undefined) push('estimated_cost_usd', patch.estimatedCostUsd);
      if (patch.errorCode !== undefined) push('error_code', patch.errorCode);
      if (patch.errorMessage !== undefined) push('error_message', patch.errorMessage);
      if (patch.startedAt !== undefined) push('started_at', patch.startedAt);
      if (patch.completedAt !== undefined) push('completed_at', patch.completedAt);
      if (patch.lastCheckpointAt !== undefined) push('last_checkpoint_at', patch.lastCheckpointAt);
      if (patch.preservedQuestionIds !== undefined) push('preserved_question_ids', JSON.stringify(patch.preservedQuestionIds), '::jsonb');
      if (patch.resumedCount !== undefined) push('resumed_count', patch.resumedCount);

      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.instance_assessment_generation_jobs
         SET ${sets.join(', ')}
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        values
      );
      if (!res.rows[0]) {
        throw new SchoolAssessmentError('NOT_FOUND', 'Assessment generation job not found.', 404);
      }
      return mapJobRow(res.rows[0]);
    });
  }

  async recordGenerationHistory(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      jobId: string;
      attemptNumber: number;
      stage:
        | 'textbook_retrieval'
        | 'gemini_invocation'
        | 'schema_validation'
        | 'uniqueness_verification'
        | 'persistence'
        | 'recovery'
        | 'cancellation';
      outcome: 'succeeded' | 'retrying' | 'rejected_duplicate' | 'rejected_validation' | 'failed';
      geminiModel?: string;
      promptNonce?: string;
      acceptedCount?: number;
      rejectedDuplicateCount?: number;
      rejectedValidationCount?: number;
      promptTokens?: number;
      candidatesTokens?: number;
      latencyMs?: number;
      details?: Record<string, unknown>;
    }
  ): Promise<void> {
    const pool = this.requirePool();
    await withTenantTransaction(pool, principal, async client => {
      await client.query(
        `INSERT INTO production.instance_assessment_generation_history (
           tenant_id, school_id, application_instance_id, job_id,
           attempt_number, stage, outcome, gemini_model, prompt_nonce,
           accepted_count, rejected_duplicate_count, rejected_validation_count,
           prompt_tokens, candidates_tokens, latency_ms, details
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8, $9,
           $10, $11, $12,
           $13, $14, $15, $16::jsonb
         )`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          input.jobId,
          input.attemptNumber,
          input.stage,
          input.outcome,
          input.geminiModel || null,
          input.promptNonce || null,
          input.acceptedCount ?? 0,
          input.rejectedDuplicateCount ?? 0,
          input.rejectedValidationCount ?? 0,
          input.promptTokens ?? 0,
          input.candidatesTokens ?? 0,
          input.latencyMs ?? 0,
          JSON.stringify(input.details || {})
        ]
      );
    });
  }

  async getGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string
  ): Promise<AssessmentGenerationJobDto | null> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_assessment_generation_jobs
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         LIMIT 1`,
        [principal.tenantId, applicationInstanceId, jobId]
      );
      return res.rows[0] ? mapJobRow(res.rows[0]) : null;
    });
  }

  async listGenerationJobs(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    limit = 40
  ): Promise<AssessmentGenerationJobDto[]> {
    const pool = this.requirePool();
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 40));
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_assessment_generation_jobs
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at DESC
         LIMIT $3`,
        [principal.tenantId, applicationInstanceId, safeLimit]
      );
      return res.rows.map(mapJobRow);
    });
  }

  async cancelGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    actorUserId: string
  ): Promise<AssessmentGenerationJobDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.instance_assessment_generation_jobs
         SET status = 'cancelled',
             error_code = 'JOB_CANCELLED',
             error_message = $4,
             completed_at = now(),
             updated_at = now()
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND id = $3
           AND status IN ('queued', 'running', 'validating', 'deduplicating')
         RETURNING *`,
        [principal.tenantId, applicationInstanceId, jobId, `Cancelled by ${actorUserId}`]
      );
      if (!res.rows[0]) {
        throw new SchoolAssessmentError(
          'CONFLICT',
          'Generation job cannot be cancelled because it does not exist or has already finished.',
          409
        );
      }
      return mapJobRow(res.rows[0]);
    });
  }

  async recoverInterruptedJobs(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    staleBeforeIso: string
  ): Promise<AssessmentGenerationJobDto[]> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      // Jobs with persisted checkpointed progress become 'recoverable' so committed questions
      // are preserved and resumed without duplicate generation or double billing.
      // Jobs with zero persisted progress transition to 'failed' with JOB_INTERRUPTED_ON_RESTART.
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.instance_assessment_generation_jobs
         SET status = CASE
               WHEN jsonb_array_length(COALESCE(preserved_question_ids, '[]'::jsonb)) > 0
                 THEN 'recoverable'
               ELSE 'failed'
             END,
             error_code = 'JOB_INTERRUPTED_ON_RESTART',
             error_message = CASE
               WHEN jsonb_array_length(COALESCE(preserved_question_ids, '[]'::jsonb)) > 0
                 THEN 'Generation job was interrupted after checkpointing partial progress and is ready for safe resume.'
               ELSE 'Generation job was interrupted during a server restart and safely marked for retry.'
             END,
             completed_at = CASE
               WHEN jsonb_array_length(COALESCE(preserved_question_ids, '[]'::jsonb)) > 0
                 THEN NULL
               ELSE now()
             END,
             updated_at = now()
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND status IN ('queued', 'running', 'validating', 'deduplicating', 'interrupted')
           AND COALESCE(heartbeat_at, updated_at) < $3::timestamptz
         RETURNING *`,
        [principal.tenantId, applicationInstanceId, staleBeforeIso]
      );
      return res.rows.map(mapJobRow);
    });
  }

  async fetchAnonymizedQuestionFingerprints(
    principal: TenantPrincipal,
    subjectReferenceId: string,
    classGradeName: string,
    topicReferenceId?: string
  ): Promise<StoredAnonymizedQuestionFingerprint[]> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<{
        is_same_tenant: boolean;
        assessment_tier: string;
        canonical_hash: string;
        skeleton_hash: string;
        shingle_hashes: unknown;
        semantic_vector: unknown;
        embedding_model: string;
      }>(
        `SELECT * FROM production.fetch_anonymized_question_fingerprints($1, $2, $3, 1000)`,
        [subjectReferenceId, classGradeName, topicReferenceId || null]
      );
      return res.rows.map(r => ({
        isSameTenant: Boolean(r.is_same_tenant),
        assessmentTier: r.assessment_tier as AssessmentUniquenessTier,
        canonicalHash: String(r.canonical_hash),
        skeletonHash: String(r.skeleton_hash),
        shingleHashes: asArray<string>(r.shingle_hashes),
        semanticVector: asArray<number>(r.semantic_vector).map(Number),
        embeddingModel: String(r.embedding_model || 'lexical_hash_v1')
      }));
    });
  }

  async fetchAnonymizedAssessmentFingerprints(
    principal: TenantPrincipal,
    subjectReferenceId: string,
    classGradeName: string,
    assessmentCategory?: SchoolAssessmentCategory
  ): Promise<StoredAnonymizedAssessmentFingerprint[]> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<{
        is_same_tenant: boolean;
        assessment_category: string;
        question_hashes: unknown;
        skeleton_hashes: unknown;
        topic_distribution: unknown;
        centroid_vector: unknown;
        composition_sha256: string;
      }>(
        `SELECT * FROM production.fetch_anonymized_assessment_fingerprints($1, $2, $3, 300)`,
        [subjectReferenceId, classGradeName, assessmentCategory || null]
      );
      return res.rows.map(r => ({
        isSameTenant: Boolean(r.is_same_tenant),
        assessmentCategory: r.assessment_category as SchoolAssessmentCategory,
        questionHashes: asArray<string>(r.question_hashes),
        skeletonHashes: asArray<string>(r.skeleton_hashes),
        topicDistribution: (r.topic_distribution && typeof r.topic_distribution === 'object'
          ? r.topic_distribution
          : {}) as Record<string, number>,
        centroidVector: asArray<number>(r.centroid_vector).map(Number),
        compositionSha256: String(r.composition_sha256)
      }));
    });
  }

  async persistGeneratedQuestions(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      jobId: string;
      subjectReferenceId: string;
      classGradeName: string;
      curriculumVersionId: string;
      assessmentTier: AssessmentUniquenessTier;
      geminiModel: string;
      promptNonce: string;
      createdBy: string;
      candidates: ValidatedQuestionCandidate[];
    }
  ): Promise<GeneratedAssessmentQuestionDto[]> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const persisted: GeneratedAssessmentQuestionDto[] = [];

      for (const c of input.candidates) {
        const qRes = await client.query<Record<string, unknown>>(
          `INSERT INTO production.instance_question_bank_items (
             tenant_id, school_id, application_instance_id,
             subject_reference_id, class_grade_name, curriculum_version_id,
             topic_reference_id, learning_objective_ids,
             question_type, stem, options, correct_answer, explanation,
             marking_rubric, marks, difficulty, cognitive_demand,
             source_type, source_reference, provenance_origin,
             textbook_id, textbook_title, textbook_version,
             chapter_id, chapter_title, section_id, section_title,
             canonical_stem_hash, skeleton_hash, gemini_model,
             generation_job_id, prompt_nonce,
             creation_method, review_status, metadata, created_by
           ) VALUES (
             $1, $2, $3,
             $4, $5, $6,
             $7, $8::jsonb,
             $9, $10, $11::jsonb, $12, $13,
             $14::jsonb, $15, $16, $17,
             'ai_practice', $18, 'gemini_textbook_grounded',
             $19, $20, $21,
             $22, $23, $24, $25,
             $26, $27, $28,
             $29, $30,
             'ai_assisted', 'pending_review', $31::jsonb, $32
           )
           RETURNING *`,
          [
            principal.tenantId,
            input.schoolId,
            input.applicationInstanceId,
            input.subjectReferenceId,
            input.classGradeName,
            input.curriculumVersionId,
            c.topicId,
            JSON.stringify(c.learningObjectiveIds),
            c.questionType,
            c.stem,
            c.normalizedOptions ? JSON.stringify(c.normalizedOptions) : null,
            c.normalizedCorrectAnswer,
            c.explanation,
            c.normalizedRubric ? JSON.stringify(c.normalizedRubric) : null,
            c.marks,
            c.difficulty,
            c.cognitiveDemand,
            `Textbook: ${c.groundingRef.textbookTitle} (${c.groundingRef.chapterTitle} / ${c.groundingRef.sectionTitle})`,
            c.groundingRef.textbookId,
            c.groundingRef.textbookTitle,
            c.groundingRef.textbookVersion,
            c.groundingRef.chapterId,
            c.groundingRef.chapterTitle,
            c.groundingRef.sectionId,
            c.groundingRef.sectionTitle,
            c.fingerprint.canonicalHash,
            c.fingerprint.skeletonHash,
            input.geminiModel,
            input.jobId,
            input.promptNonce,
            JSON.stringify({
              diagramDescription: c.diagramDescription || null,
              groundingRef: c.groundingRef
            }),
            input.createdBy
          ]
        );

        const saved = mapQuestionRow(qRes.rows[0]);
        persisted.push(saved);

        // Save initial immutable question version v1
        await client.query(
          `INSERT INTO production.instance_question_versions (
             tenant_id, school_id, application_instance_id, question_id, version_number,
             question_type, stem, options, correct_answer, explanation, marking_rubric,
             marks, difficulty, cognitive_demand, textbook_id, chapter_id, section_id,
             learning_objective_ids, canonical_stem_hash, skeleton_hash,
             change_reason, authored_by
           ) VALUES (
             $1, $2, $3, $4, 1,
             $5, $6, $7::jsonb, $8, $9, $10::jsonb,
             $11, $12, $13, $14, $15, $16,
             $17::jsonb, $18, $19,
             'gemini_textbook_grounded_initial', $20
           )`,
          [
            principal.tenantId,
            input.schoolId,
            input.applicationInstanceId,
            saved.id,
            saved.questionType,
            saved.stem,
            saved.options ? JSON.stringify(saved.options) : null,
            saved.correctAnswer,
            saved.explanation,
            saved.markingRubric ? JSON.stringify(saved.markingRubric) : null,
            saved.marks,
            saved.difficulty,
            saved.cognitiveDemand,
            saved.textbookId,
            saved.chapterId,
            saved.sectionId,
            JSON.stringify(saved.learningObjectiveIds),
            c.fingerprint.canonicalHash,
            c.fingerprint.skeletonHash,
            input.createdBy
          ]
        );

        // Register ONLY privacy-preserving fingerprint (ZERO raw stem/answer/school name)
        await client.query(
          `INSERT INTO production.platform_question_uniqueness_registry (
             tenant_id, school_id, application_instance_id, question_id,
             subject_reference_id, class_grade_name, curriculum_version_id,
             topic_reference_id, assessment_tier, canonical_hash, skeleton_hash,
             shingle_hashes, semantic_vector, embedding_model
           ) VALUES (
             $1, $2, $3, $4,
             $5, $6, $7,
             $8, $9, $10, $11,
             $12::jsonb, $13::jsonb, $14
           )
           ON CONFLICT (tenant_id, application_instance_id, question_id) DO NOTHING`,
          [
            principal.tenantId,
            input.schoolId,
            input.applicationInstanceId,
            saved.id,
            input.subjectReferenceId,
            input.classGradeName,
            input.curriculumVersionId,
            c.topicId,
            input.assessmentTier,
            c.fingerprint.canonicalHash,
            c.fingerprint.skeletonHash,
            JSON.stringify(c.fingerprint.shingleHashes),
            JSON.stringify(c.fingerprint.semanticVector),
            c.fingerprint.embeddingModel
          ]
        );
      }

      return persisted;
    });
  }

  async getQuestionsByIds(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    questionIds: string[]
  ): Promise<GeneratedAssessmentQuestionDto[]> {
    if (questionIds.length === 0) return [];
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = ANY($3::uuid[])`,
        [principal.tenantId, applicationInstanceId, questionIds]
      );
      return res.rows.map(mapQuestionRow);
    });
  }

  async updateQuestionContent(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    patch: {
      stem?: string;
      correctAnswer?: string;
      explanation?: string;
      marks?: number;
      changeReason: string;
      authoredBy: string;
    }
  ): Promise<GeneratedAssessmentQuestionDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const curRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         LIMIT 1`,
        [principal.tenantId, applicationInstanceId, questionId]
      );
      if (!curRes.rows[0]) {
        throw new SchoolAssessmentError('NOT_FOUND', 'Question bank item not found for this school.', 404);
      }
      const existing = mapQuestionRow(curRes.rows[0]);
      const nextStem = patch.stem !== undefined ? patch.stem.trim() : existing.stem;
      const nextAnswer = patch.correctAnswer !== undefined ? patch.correctAnswer.trim() : existing.correctAnswer;
      const nextExplanation = patch.explanation !== undefined ? patch.explanation.trim() : existing.explanation;
      const nextMarks = patch.marks !== undefined ? patch.marks : existing.marks;
      const nextVersion = existing.version + 1;
      const nextCanonicalHash = sha256Hex(nextStem.toLowerCase().replace(/\s+/g, ' ').trim());

      const updRes = await client.query<Record<string, unknown>>(
        `UPDATE production.instance_question_bank_items
         SET stem = $4,
             correct_answer = $5,
             explanation = $6,
             marks = $7,
             version = $8,
             canonical_stem_hash = $9,
             review_status = 'pending_review',
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          applicationInstanceId,
          questionId,
          nextStem,
          nextAnswer,
          nextExplanation,
          nextMarks,
          nextVersion,
          nextCanonicalHash
        ]
      );

      const updated = mapQuestionRow(updRes.rows[0]);
      if (updated.schoolId) {
        await client.query(
          `INSERT INTO production.instance_question_versions (
             tenant_id, school_id, application_instance_id, question_id, version_number,
             question_type, stem, options, correct_answer, explanation, marking_rubric,
             marks, difficulty, cognitive_demand, textbook_id, chapter_id, section_id,
             learning_objective_ids, canonical_stem_hash, skeleton_hash,
             change_reason, authored_by
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8::jsonb, $9, $10, $11::jsonb,
             $12, $13, $14, $15, $16, $17,
             $18::jsonb, $19, $20,
             $21, $22
           )`,
          [
            principal.tenantId,
            updated.schoolId,
            applicationInstanceId,
            updated.id,
            nextVersion,
            updated.questionType,
            updated.stem,
            updated.options ? JSON.stringify(updated.options) : null,
            updated.correctAnswer,
            updated.explanation,
            updated.markingRubric ? JSON.stringify(updated.markingRubric) : null,
            updated.marks,
            updated.difficulty,
            updated.cognitiveDemand,
            updated.textbookId,
            updated.chapterId,
            updated.sectionId,
            JSON.stringify(updated.learningObjectiveIds),
            nextCanonicalHash,
            updated.skeletonHash || nextCanonicalHash,
            patch.changeReason,
            patch.authoredBy
          ]
        );
      }

      return updated;
    });
  }

  async createSchoolExamConfiguration(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      jobId: string;
      title: string;
      assessmentCategory: SchoolAssessmentCategory;
      examBodyStandard?: AssessmentExamBodyStandard | null;
      subjectReferenceId: string;
      classGradeName: string;
      term: string;
      academicSession: string;
      curriculumVersionId: string;
      durationMinutes: number;
      totalMarks: number;
      instructions: string[];
      selectedQuestions: GeneratedAssessmentQuestionDto[];
      questionFingerprints: QuestionFingerprint[];
      textbookReferences: TextbookGroundingReference[];
      markingScheme: ConfidentialMarkingSchemeEntryDto[];
      createdBy: string;
      authorizedReuseQuestionIds?: string[];
      authorizedReuseReason?: string;
      parentExamId?: string | null;
      revisionNumber?: number;
    }
  ): Promise<SchoolExamConfigurationDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const selectedIds = input.selectedQuestions.map(q => q.id);
      const qHashes = input.questionFingerprints.map(f => f.canonicalHash).sort();
      const sHashes = input.questionFingerprints.map(f => f.skeletonHash).sort();
      const compositionSha = sha256Hex(qHashes.join('|'));
      const examCode = `EXM-${input.subjectReferenceId.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      const examRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.instance_exam_configurations (
           tenant_id, school_id, application_instance_id,
           exam_code, title, assessment_category, exam_body_standard,
           subject_reference_id, class_grade_name, term, academic_session,
           curriculum_version_id, duration_minutes, total_marks,
           instructions, selected_question_ids, generation_hash,
           publication_status, generation_job_id, revision_number, parent_exam_id,
           textbook_references, marking_scheme_json, created_by
         ) VALUES (
           $1, $2, $3,
           $4, $5, $6, $7,
           $8, $9, $10, $11,
           $12, $13, $14,
           $15::jsonb, $16::jsonb, $17,
           'pending_review', $18, $19, $20,
           $21::jsonb, $22::jsonb, $23
         )
         RETURNING *`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          examCode,
          input.title,
          input.assessmentCategory,
          input.examBodyStandard || null,
          input.subjectReferenceId,
          input.classGradeName,
          input.term,
          input.academicSession,
          input.curriculumVersionId,
          input.durationMinutes,
          input.totalMarks,
          JSON.stringify(input.instructions),
          JSON.stringify(selectedIds),
          compositionSha,
          input.jobId,
          input.revisionNumber || 1,
          input.parentExamId || null,
          JSON.stringify(input.textbookReferences),
          JSON.stringify(input.markingScheme),
          input.createdBy
        ]
      );

      const exam = mapExamRow(examRes.rows[0]);

      // Record question exposure / reservation and increment exposure_count
      const reuseSet = new Set(input.authorizedReuseQuestionIds || []);
      for (const q of input.selectedQuestions) {
        const isAuthorizedReuse = reuseSet.has(q.id);
        await client.query(
          `INSERT INTO production.instance_question_exposure_history (
             tenant_id, school_id, application_instance_id, question_id, question_version,
             exam_configuration_id, assessment_category, academic_session, term,
             class_grade_name, exposure_kind, authorized_reuse_by, authorized_reuse_reason
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9,
             $10, $11, $12, $13
           )`,
          [
            principal.tenantId,
            input.schoolId,
            input.applicationInstanceId,
            q.id,
            q.version,
            exam.id,
            input.assessmentCategory,
            input.academicSession,
            input.term,
            input.classGradeName,
            isAuthorizedReuse ? 'authorized_reuse' : 'reserved',
            isAuthorizedReuse ? input.createdBy : null,
            isAuthorizedReuse ? input.authorizedReuseReason || 'Explicit teacher-authorized reuse' : null
          ]
        );
        await client.query(
          `UPDATE production.instance_question_bank_items
           SET exposure_count = exposure_count + 1, updated_at = now()
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
          [principal.tenantId, input.applicationInstanceId, q.id]
        );
      }

      // Register anonymized whole-assessment composition signature for cross-school uniqueness
      const topicDist: Record<string, number> = {};
      for (const q of input.selectedQuestions) {
        topicDist[q.topicReferenceId] = (topicDist[q.topicReferenceId] || 0) + 1;
      }
      const centroid = computeCentroidVector(input.questionFingerprints.map(f => f.semanticVector));

      await client.query(
        `INSERT INTO production.platform_assessment_uniqueness_registry (
           tenant_id, school_id, application_instance_id, exam_configuration_id,
           subject_reference_id, class_grade_name, term, assessment_category,
           question_hashes, skeleton_hashes, topic_distribution, centroid_vector,
           composition_sha256
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb,
           $13
         )
         ON CONFLICT (tenant_id, application_instance_id, exam_configuration_id) DO NOTHING`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          exam.id,
          input.subjectReferenceId,
          input.classGradeName,
          input.term,
          input.assessmentCategory,
          JSON.stringify(qHashes),
          JSON.stringify(sHashes),
          JSON.stringify(topicDist),
          JSON.stringify(centroid),
          compositionSha
        ]
      );

      return exam;
    });
  }

  async getSchoolExamConfiguration(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    examId: string
  ): Promise<SchoolExamConfigurationDto | null> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_exam_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         LIMIT 1`,
        [principal.tenantId, applicationInstanceId, examId]
      );
      return res.rows[0] ? mapExamRow(res.rows[0]) : null;
    });
  }

  async listSchoolExamConfigurations(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    filters?: { subjectReferenceId?: string; classGradeName?: string; assessmentCategory?: SchoolAssessmentCategory }
  ): Promise<SchoolExamConfigurationDto[]> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const conditions = ['tenant_id = $1', 'application_instance_id = $2'];
      const params: unknown[] = [principal.tenantId, applicationInstanceId];
      let idx = 3;
      if (filters?.subjectReferenceId) {
        conditions.push(`lower(subject_reference_id) = lower($${idx++})`);
        params.push(filters.subjectReferenceId);
      }
      if (filters?.classGradeName) {
        conditions.push(`lower(class_grade_name) = lower($${idx++})`);
        params.push(filters.classGradeName);
      }
      if (filters?.assessmentCategory) {
        conditions.push(`assessment_category = $${idx++}`);
        params.push(filters.assessmentCategory);
      }
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_exam_configurations
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT 100`,
        params
      );
      return res.rows.map(mapExamRow);
    });
  }

  async reviewSchoolExam(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      examId: string;
      decision: 'submitted' | 'approved' | 'rejected' | 'changes_requested';
      reviewerId: string;
      reviewerRole: string;
      notes: string;
    }
  ): Promise<SchoolExamConfigurationDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const curRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_exam_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         LIMIT 1`,
        [principal.tenantId, input.applicationInstanceId, input.examId]
      );
      if (!curRes.rows[0]) {
        throw new SchoolAssessmentError('NOT_FOUND', 'Exam configuration not found.', 404);
      }
      const existing = mapExamRow(curRes.rows[0]);
      if (existing.publicationStatus === 'published') {
        throw new SchoolAssessmentError(
          'IMMUTABLE_SNAPSHOT_VIOLATION',
          'Published examinations are immutable. Create a new revision instead of modifying a published paper.',
          409
        );
      }

      const nextStatus: AssessmentPublicationStatus =
        input.decision === 'approved'
          ? 'approved'
          : input.decision === 'submitted'
          ? 'pending_review'
          : 'draft';

      if (input.decision === 'approved') {
        const qRows = await client.query<Record<string, unknown>>(
          `SELECT id, tenant_id, application_instance_id, subject_reference_id, class_grade_name,
                  review_status, archived_at, source_type, copyright_status, stem, question_type,
                  options, correct_answer, marks
           FROM production.instance_question_bank_items
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = ANY($3::uuid[])`,
          [principal.tenantId, input.applicationInstanceId, existing.selectedQuestionIds]
        );
        const eligibility = evaluateQuestionsEligibilityForExam(
          existing.selectedQuestionIds,
          qRows.rows.map(r => ({
            id: String(r.id),
            tenantId: String(r.tenant_id),
            applicationInstanceId: String(r.application_instance_id),
            subjectReferenceId: String(r.subject_reference_id),
            classGradeName: String(r.class_grade_name),
            reviewStatus: String(r.review_status),
            archivedAt: r.archived_at ? new Date(String(r.archived_at)).toISOString() : null,
            sourceType: String(r.source_type),
            copyrightStatus: r.copyright_status ? String(r.copyright_status) : null,
            stem: String(r.stem || ''),
            questionType: String(r.question_type || ''),
            options: Array.isArray(r.options) ? (r.options as Array<{ key?: string; text?: string }>) : null,
            correctAnswer: r.correct_answer ? String(r.correct_answer) : null,
            marks: Number(r.marks || 0)
          }) satisfies QuestionEligibilityCandidate),
          {
            tenantId: principal.tenantId,
            applicationInstanceId: input.applicationInstanceId,
            subjectReferenceId: existing.subjectReferenceId,
            classGradeName: existing.classGradeName
          }
        );
        if (!eligibility.eligible) {
          throw new SchoolAssessmentError(
            eligibility.errorCode || 'UNAPPROVED_QUESTIONS_BLOCKED',
            `Cannot approve examination: ${eligibility.message}`,
            422,
            { ineligibleQuestions: eligibility.ineligibleQuestions }
          );
        }
      }

      const updRes = await client.query<Record<string, unknown>>(
        `UPDATE production.instance_exam_configurations
         SET publication_status = $4,
             authorized_by_principal = CASE WHEN $5 = 'approved' THEN true ELSE authorized_by_principal END,
             authorized_by = CASE WHEN $5 = 'approved' THEN $6 ELSE authorized_by END,
             authorized_at = CASE WHEN $5 = 'approved' THEN now() ELSE authorized_at END,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [principal.tenantId, input.applicationInstanceId, input.examId, nextStatus, input.decision, input.reviewerId]
      );

      await client.query(
        `INSERT INTO production.instance_assessment_reviews (
           tenant_id, school_id, application_instance_id,
           target_kind, target_id, decision, reviewer_id, reviewer_role,
           notes, previous_status, new_status
         ) VALUES ($1, $2, $3, 'exam_configuration', $4, $5, $6, $7, $8, $9, $10)`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          input.examId,
          input.decision,
          input.reviewerId,
          input.reviewerRole,
          input.notes,
          existing.publicationStatus,
          nextStatus
        ]
      );

      return mapExamRow(updRes.rows[0]);
    });
  }

  async publishImmutableExamSnapshot(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      examId: string;
      publishedBy: string;
      publishedByRole: string;
      notes?: string;
    }
  ): Promise<PublishedExamSnapshotDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const examRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_exam_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         LIMIT 1`,
        [principal.tenantId, input.applicationInstanceId, input.examId]
      );
      if (!examRes.rows[0]) {
        throw new SchoolAssessmentError('NOT_FOUND', 'Exam configuration not found for publication.', 404);
      }
      const exam = mapExamRow(examRes.rows[0]);
      if (exam.publicationStatus === 'published' && exam.activeSnapshotId) {
        throw new SchoolAssessmentError(
          'IMMUTABLE_SNAPSHOT_VIOLATION',
          'This examination already has a published immutable snapshot. Create a new revision to publish changes.',
          409
        );
      }
      if (exam.publicationStatus !== 'approved') {
        throw new SchoolAssessmentError(
          'CONFLICT',
          'An examination must be reviewed and approved before an immutable snapshot can be published.',
          409
        );
      }

      // Load exact current versions of selected questions for immutable snapshot capture
      // and enforce non-bypassable question approval & eligibility verification.
      const qRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = ANY($3::uuid[])`,
        [principal.tenantId, input.applicationInstanceId, exam.selectedQuestionIds]
      );

      const eligibility = evaluateQuestionsEligibilityForExam(
        exam.selectedQuestionIds,
        qRes.rows.map(r => ({
          id: String(r.id),
          tenantId: String(r.tenant_id),
          applicationInstanceId: String(r.application_instance_id),
          subjectReferenceId: String(r.subject_reference_id),
          classGradeName: String(r.class_grade_name),
          reviewStatus: String(r.review_status),
          archivedAt: r.archived_at ? new Date(String(r.archived_at)).toISOString() : null,
          sourceType: String(r.source_type),
          copyrightStatus: r.copyright_status ? String(r.copyright_status) : null,
          stem: String(r.stem || ''),
          questionType: String(r.question_type || ''),
          options: Array.isArray(r.options) ? (r.options as Array<{ key?: string; text?: string }>) : null,
          correctAnswer: r.correct_answer ? String(r.correct_answer) : null,
          marks: Number(r.marks || 0)
        }) satisfies QuestionEligibilityCandidate),
        {
          tenantId: principal.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          subjectReferenceId: exam.subjectReferenceId,
          classGradeName: exam.classGradeName
        }
      );

      if (!eligibility.eligible) {
        throw new SchoolAssessmentError(
          eligibility.errorCode || 'UNAPPROVED_QUESTIONS_BLOCKED',
          `Cannot publish immutable examination snapshot: ${eligibility.message}`,
          422,
          { ineligibleQuestions: eligibility.ineligibleQuestions }
        );
      }

      const qMap = new Map(qRes.rows.map(r => [String(r.id), mapQuestionRow(r)]));
      const orderedQuestions = exam.selectedQuestionIds
        .map(id => qMap.get(id))
        .filter((q): q is GeneratedAssessmentQuestionDto => Boolean(q));

      if (orderedQuestions.length === 0) {
        throw new SchoolAssessmentError(
          'VALIDATION_ERROR',
          'Cannot publish an examination snapshot without valid school-owned questions.',
          422
        );
      }

      const studentQuestions: StudentSafeSnapshotQuestionDto[] = orderedQuestions.map((q, idx) => ({
        questionNumber: idx + 1,
        section: q.questionType === 'objective' ? 'Section A (Objective)' : q.questionType === 'practical' ? 'Section C (Practical)' : 'Section B (Theory)',
        questionId: q.id,
        questionVersion: q.version,
        questionType: q.questionType,
        stem: q.stem,
        options: q.options,
        marks: q.marks,
        difficulty: q.difficulty,
        topicReferenceId: q.topicReferenceId
      }));

      const answerKeys: ConfidentialAnswerKeyDto[] = orderedQuestions.map((q, idx) => ({
        questionNumber: idx + 1,
        questionId: q.id,
        questionVersion: q.version,
        correctAnswer: q.correctAnswer,
        explanation: q.explanation,
        marks: q.marks
      }));

      const markingSchemes: ConfidentialMarkingSchemeEntryDto[] = orderedQuestions.map((q, idx) => ({
        questionNumber: idx + 1,
        questionId: q.id,
        section: studentQuestions[idx].section,
        totalMarks: q.marks,
        modelAnswer: q.explanation || q.correctAnswer,
        stepBreakdown: q.markingRubric || [{ stepDescription: `Correct answer: ${q.correctAnswer}`, marksAwarded: q.marks }],
        partialCreditRules: q.questionType === 'objective' ? 'All or nothing' : 'Award partial marks per valid method step'
      }));

      const revRes = await client.query<{
        decision: string;
        reviewer_id: string;
        reviewer_role: string;
        notes: string;
        created_at: string;
      }>(
        `SELECT decision, reviewer_id, reviewer_role, notes, created_at
         FROM production.instance_assessment_reviews
         WHERE tenant_id = $1 AND application_instance_id = $2 AND target_id = $3
         ORDER BY created_at ASC`,
        [principal.tenantId, input.applicationInstanceId, exam.id]
      );

      const approvalHistory = [
        ...revRes.rows.map(r => ({
          decision: r.decision,
          reviewerId: r.reviewer_id,
          reviewerRole: r.reviewer_role,
          notes: r.notes,
          timestamp: new Date(r.created_at).toISOString()
        })),
        {
          decision: 'published',
          reviewerId: input.publishedBy,
          reviewerRole: input.publishedByRole,
          notes: input.notes || 'Immutable snapshot published',
          timestamp: new Date().toISOString()
        }
      ];

      const modelProvenance = {
        modelsUsed: Array.from(new Set(orderedQuestions.map(q => q.geminiModel).filter(Boolean))),
        generationJobId: exam.generationJobId,
        curriculumVersionId: exam.curriculumVersionId,
        questionCount: orderedQuestions.length
      };

      const snapshotPayloadForHash = JSON.stringify({
        examId: exam.id,
        examCode: exam.examCode,
        studentQuestions,
        answerKeys,
        markingSchemes,
        instructions: exam.instructions
      });
      const snapshotSha256 = sha256Hex(snapshotPayloadForHash);

      const snapRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.instance_exam_snapshots (
           tenant_id, school_id, application_instance_id, exam_configuration_id,
           snapshot_version, publication_status, exam_code, title, assessment_category,
           exam_body_standard, subject_reference_id, class_grade_name, term,
           academic_session, curriculum_version_id, duration_minutes, total_marks,
           instructions, student_questions_json, answer_keys_json, marking_schemes_json,
           question_provenance_json, textbook_references_json, model_provenance_json,
           approval_history_json, snapshot_sha256, published_by, published_by_role
         ) VALUES (
           $1, $2, $3, $4,
           1, 'published', $5, $6, $7,
           $8, $9, $10, $11,
           $12, $13, $14, $15,
           $16::jsonb, $17::jsonb, $18::jsonb, $19::jsonb,
           $20::jsonb, $21::jsonb, $22::jsonb,
           $23::jsonb, $24, $25, $26
         )
         RETURNING *`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          exam.id,
          exam.examCode,
          exam.title,
          exam.assessmentCategory,
          exam.examBodyStandard,
          exam.subjectReferenceId,
          exam.classGradeName,
          exam.term,
          exam.academicSession,
          exam.curriculumVersionId,
          exam.durationMinutes,
          exam.totalMarks,
          JSON.stringify(exam.instructions),
          JSON.stringify(studentQuestions),
          JSON.stringify(answerKeys),
          JSON.stringify(markingSchemes),
          JSON.stringify(
            orderedQuestions.map(q => ({
              questionId: q.id,
              version: q.version,
              sourceType: q.sourceType,
              provenanceOrigin: q.provenanceOrigin,
              reviewStatus: q.reviewStatus,
              reviewerId: q.reviewerId,
              approvalTimestamp: q.approvalTimestamp,
              textbookId: q.textbookId,
              chapterId: q.chapterId,
              sectionId: q.sectionId,
              learningObjectiveIds: q.learningObjectiveIds,
              canonicalStemHash: q.canonicalStemHash,
              geminiModel: q.geminiModel
            }))
          ),
          JSON.stringify(exam.textbookReferences),
          JSON.stringify(modelProvenance),
          JSON.stringify(approvalHistory),
          snapshotSha256,
          input.publishedBy,
          input.publishedByRole
        ]
      );

      const snapshot = mapSnapshotRow(snapRes.rows[0], true);

      // Lock exam configuration and link immutable snapshot
      await client.query(
        `UPDATE production.instance_exam_configurations
         SET publication_status = 'published',
             is_locked = true,
             active_snapshot_id = $4,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [principal.tenantId, input.applicationInstanceId, exam.id, snapshot.id]
      );

      await client.query(
        `INSERT INTO production.instance_assessment_reviews (
           tenant_id, school_id, application_instance_id,
           target_kind, target_id, decision, reviewer_id, reviewer_role,
           notes, previous_status, new_status
         ) VALUES ($1, $2, $3, 'exam_snapshot', $4, 'published', $5, $6, $7, 'approved', 'published')`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          snapshot.id,
          input.publishedBy,
          input.publishedByRole,
          input.notes || 'Immutable snapshot published'
        ]
      );

      return snapshot;
    });
  }

  async getPublishedExamSnapshot(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    examId: string,
    options: { includeConfidentialKeys: boolean }
  ): Promise<PublishedExamSnapshotDto | null> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_exam_snapshots
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND exam_configuration_id = $3
         ORDER BY snapshot_version DESC
         LIMIT 1`,
        [principal.tenantId, applicationInstanceId, examId]
      );
      if (!res.rows[0]) return null;
      return mapSnapshotRow(res.rows[0], options.includeConfidentialKeys);
    });
  }

  async recordExamPrintAudit(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      examConfigurationId: string;
      snapshotId: string;
      snapshotVersion: number;
      snapshotSha256: string;
      paperVariant: string;
      includeOmrSheet: boolean;
      printedBy: string;
      printedByRole: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<{ id: string; printedAt: string }> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      // Exact Migration 067 column names on production.instance_exam_print_audits
      const res = await client.query<{ id: string; printed_at: string }>(
        `INSERT INTO production.instance_exam_print_audits (
           tenant_id, application_instance_id, exam_configuration_id,
           exam_snapshot_id, snapshot_version, snapshot_sha256, paper_variant,
           include_omr, branding_json, actor_user_id, actor_role
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
         RETURNING id, printed_at`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.examConfigurationId,
          input.snapshotId,
          input.snapshotVersion,
          input.snapshotSha256,
          input.paperVariant,
          input.includeOmrSheet,
          JSON.stringify({ ...(input.metadata || {}), schoolId: input.schoolId }),
          input.printedBy,
          input.printedByRole
        ]
      );
      return {
        id: String(res.rows[0].id),
        printedAt: new Date(res.rows[0].printed_at).toISOString()
      };
    });
  }

  async recordMarkingSchemeAccessAudit(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      examConfigurationId: string;
      snapshotId: string;
      actorUserId: string;
      actorRole: string;
    }
  ): Promise<void> {
    const pool = this.requirePool();
    await withTenantTransaction(pool, principal, async client => {
      // Exact Migration 005 column names on production.audit_events
      await client.query(
        `INSERT INTO production.audit_events (
           tenant_id, actor_subject, action, details
         ) VALUES ($1, $2, 'assessment.marking_scheme.accessed', $3::jsonb)`,
        [
          principal.tenantId,
          `${input.actorRole}:${input.actorUserId}`,
          JSON.stringify({
            actorUserId: input.actorUserId,
            actorRole: input.actorRole,
            resourceType: 'exam_snapshot',
            resourceId: input.snapshotId,
            schoolId: input.schoolId,
            applicationInstanceId: input.applicationInstanceId,
            examConfigurationId: input.examConfigurationId,
            snapshotId: input.snapshotId
          })
        ]
      );
    });
  }

  async recordAiUsage(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      jobId: string;
      operationKind: string;
      geminiModel: string;
      promptTokens: number;
      candidatesTokens: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
      actorUserId: string;
    }
  ): Promise<void> {
    const pool = this.requirePool();
    await withTenantTransaction(pool, principal, async client => {
      await client.query(
        `INSERT INTO production.instance_ai_usage_ledger (
           tenant_id, school_id, application_instance_id, job_id,
           operation_kind, gemini_model, prompt_tokens, candidates_tokens,
           total_tokens, estimated_cost_usd, actor_user_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          input.jobId,
          input.operationKind,
          input.geminiModel,
          input.promptTokens,
          input.candidatesTokens,
          input.totalTokens,
          input.estimatedCostUsd,
          input.actorUserId
        ]
      );
    });
  }

  async getSchoolAiUsageSummary(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    schoolId: string
  ): Promise<SchoolAiUsageSummaryDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const jobsRes = await client.query<{
        total_jobs: string;
        completed_jobs: string;
        failed_jobs: string;
        total_dup_rejections: string;
      }>(
        `SELECT
           COUNT(*)::text AS total_jobs,
           COUNT(*) FILTER (WHERE status IN ('completed', 'awaiting_review'))::text AS completed_jobs,
           COUNT(*) FILTER (WHERE status = 'failed')::text AS failed_jobs,
           COALESCE(SUM(duplicate_rejections_count), 0)::text AS total_dup_rejections
         FROM production.instance_assessment_generation_jobs
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );

      const ledgerRes = await client.query<{
        gemini_model: string;
        prompt_tokens: string;
        candidates_tokens: string;
        total_tokens: string;
        estimated_cost_usd: string;
        request_count: string;
      }>(
        `SELECT
           gemini_model,
           COALESCE(SUM(prompt_tokens), 0)::text AS prompt_tokens,
           COALESCE(SUM(candidates_tokens), 0)::text AS candidates_tokens,
           COALESCE(SUM(total_tokens), 0)::text AS total_tokens,
           COALESCE(SUM(COALESCE(estimated_cost_usd, 0)), 0)::text AS estimated_cost_usd,
           COUNT(*)::text AS request_count
         FROM production.instance_ai_usage_ledger
         WHERE tenant_id = $1 AND application_instance_id = $2
         GROUP BY gemini_model`,
        [principal.tenantId, applicationInstanceId]
      );

      let totalPrompt = 0;
      let totalCandidates = 0;
      let totalTokens = 0;
      let totalCost = 0;
      const byModel = ledgerRes.rows.map(r => {
        const pt = Number(r.prompt_tokens || 0);
        const ct = Number(r.candidates_tokens || 0);
        const tt = Number(r.total_tokens || 0);
        const cost = Number(r.estimated_cost_usd || 0);
        totalPrompt += pt;
        totalCandidates += ct;
        totalTokens += tt;
        totalCost += cost;
        return {
          geminiModel: r.gemini_model,
          totalTokens: tt,
          requestCount: Number(r.request_count || 0)
        };
      });

      const jRow = jobsRes.rows[0];
      return {
        tenantId: principal.tenantId,
        schoolId,
        applicationInstanceId,
        totalJobs: Number(jRow?.total_jobs || 0),
        completedJobs: Number(jRow?.completed_jobs || 0),
        failedJobs: Number(jRow?.failed_jobs || 0),
        totalPromptTokens: totalPrompt,
        totalCandidatesTokens: totalCandidates,
        totalTokens,
        totalEstimatedCostUsd: Number(totalCost.toFixed(6)),
        totalDuplicateRejections: Number(jRow?.total_dup_rejections || 0),
        byModel
      };
    });
  }

  async getSchoolAiQuota(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<SchoolAiQuotaDto | null> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_assessment_ai_quotas
         WHERE tenant_id = $1 AND application_instance_id = $2
         LIMIT 1`,
        [principal.tenantId, applicationInstanceId]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        tenantId: String(row.tenant_id),
        schoolId: String(row.school_id),
        applicationInstanceId: String(row.application_instance_id),
        dailyTokenLimit: Number(row.daily_token_limit || 500000),
        monthlyTokenLimit: Number(row.monthly_token_limit || 5000000),
        monthlyCostCapUsd: Number(row.monthly_cost_cap_usd || 25),
        maxConcurrentJobs: Number(row.max_concurrent_jobs || 3),
        isSuspended: Boolean(row.is_suspended),
        suspensionReason: row.suspension_reason ? String(row.suspension_reason) : null
      };
    });
  }

  async getDailyAndMonthlyUsage(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<{
    dailyTokens: number;
    monthlyTokens: number;
    monthlyCostUsd: number;
    activeJobs: number;
  }> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const usageRes = await client.query<{
        daily_tokens: string;
        monthly_tokens: string;
        monthly_cost_usd: string;
      }>(
        `SELECT
           COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= date_trunc('day', now())), 0)::text AS daily_tokens,
           COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= date_trunc('month', now())), 0)::text AS monthly_tokens,
           COALESCE(SUM(COALESCE(estimated_cost_usd, 0)) FILTER (WHERE created_at >= date_trunc('month', now())), 0)::text AS monthly_cost_usd
         FROM production.instance_ai_usage_ledger
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );
      const activeRes = await client.query<{ active_jobs: string }>(
        `SELECT COUNT(*)::text AS active_jobs
         FROM production.instance_assessment_generation_jobs
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND status IN ('queued', 'running', 'validating', 'deduplicating')`,
        [principal.tenantId, applicationInstanceId]
      );
      const u = usageRes.rows[0];
      return {
        dailyTokens: Number(u?.daily_tokens || 0),
        monthlyTokens: Number(u?.monthly_tokens || 0),
        monthlyCostUsd: Number(u?.monthly_cost_usd || 0),
        activeJobs: Number(activeRes.rows[0]?.active_jobs || 0)
      };
    });
  }

  async createExamRevision(
    principal: TenantPrincipal,
    input: {
      schoolId: string;
      applicationInstanceId: string;
      parentExamId: string;
      createdBy: string;
      title?: string;
      durationMinutes?: number;
      instructions?: string[];
      selectedQuestionIds?: string[];
    }
  ): Promise<SchoolExamConfigurationDto> {
    const pool = this.requirePool();
    return withTenantTransaction(pool, principal, async client => {
      const parentRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_exam_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         LIMIT 1`,
        [principal.tenantId, input.applicationInstanceId, input.parentExamId]
      );
      if (!parentRes.rows[0]) {
        throw new SchoolAssessmentError('NOT_FOUND', 'Parent examination configuration not found.', 404);
      }
      const parent = mapExamRow(parentRes.rows[0]);
      const nextRev = parent.revisionNumber + 1;
      const newExamCode = `${parent.examCode}-R${nextRev}`;
      const questionIds = input.selectedQuestionIds?.length
        ? input.selectedQuestionIds
        : parent.selectedQuestionIds;

      const qRes = await client.query<{ marks: number }>(
        `SELECT marks FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = ANY($3::uuid[])`,
        [principal.tenantId, input.applicationInstanceId, questionIds]
      );
      const totalMarks = qRes.rows.reduce((sum, r) => sum + Number(r.marks || 0), 0) || parent.totalMarks;
      const genHash = sha256Hex(`${parent.id}:rev:${nextRev}:${questionIds.join(',')}`);

      const insRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.instance_exam_configurations (
           tenant_id, school_id, application_instance_id, blueprint_id,
           exam_code, title, assessment_category, exam_body_standard,
           subject_reference_id, class_grade_name, term, academic_session,
           curriculum_version_id, duration_minutes, total_marks, instructions,
           selected_question_ids, generation_hash, is_locked, authorized_by_principal,
           marking_scheme_unlocked, publication_status, revision_number, parent_exam_id,
           textbook_references, created_by
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12,
           $13, $14, $15, $16::jsonb,
           $17::jsonb, $18, false, false,
           false, 'draft', $19, $20,
           $21::jsonb, $22
         )
         RETURNING *`,
        [
          principal.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          parent.blueprintId,
          newExamCode,
          input.title?.trim() || `${parent.title} (Revision ${nextRev})`,
          parent.assessmentCategory,
          parent.examBodyStandard,
          parent.subjectReferenceId,
          parent.classGradeName,
          parent.term,
          parent.academicSession,
          parent.curriculumVersionId,
          input.durationMinutes ?? parent.durationMinutes,
          totalMarks,
          JSON.stringify(input.instructions ?? parent.instructions),
          JSON.stringify(questionIds),
          genHash,
          nextRev,
          parent.id,
          JSON.stringify(parent.textbookReferences),
          input.createdBy
        ]
      );

      return mapExamRow(insRes.rows[0]);
    });
  }
}
