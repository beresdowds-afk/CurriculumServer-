import crypto from 'node:crypto';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  BulkImportParseError,
  parseAndValidateBulkImport,
  type BulkImportParseRequest,
  type BulkImportPreviewResult
} from './bulkImportParser';
import type {
  BulkImportCommitOptions,
  BulkImportCommitResult,
  InstanceAssessmentBlueprint,
  InstanceAssessmentRecord,
  InstanceExamConfiguration,
  InstanceQuestionCategory,
  InstanceQuestionItem,
  QuestionDeleteOrArchiveResult,
  QuestionDifficulty,
  QuestionReviewStatus,
  QuestionSourceType,
  QuestionType,
  SeedDatasetInstallOptions,
  SeedDatasetInstallResult,
  SeedDatasetItemOutcome
} from './instanceQuestionBankTypes';
import { evaluateQuestionsEligibilityForExam } from './questionEligibility';
import {
  computeCanonicalStemSha256,
  getCuratedSampleDatasetById,
  mapProvenanceCategoryToSourceType,
  validateSampleDatasetPackage,
  type SampleExamDatasetPackage
} from './sampleExamDataset';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
import { validateExamComposition } from '../assessments/examinationEcosystemContract';

const VALID_QUESTION_TYPES: readonly QuestionType[] = [
  'objective',
  'true_false',
  'fill_in_the_gap',
  'short_answer',
  'structured',
  'theory',
  'essay',
  'calculation',
  'practical',
  'diagram',
  'application'
];
const VALID_DIFFICULTIES: readonly QuestionDifficulty[] = ['Easy', 'Medium', 'Hard'];
const VALID_REVIEW_STATUSES: readonly QuestionReviewStatus[] = [
  'draft',
  'pending_review',
  'changes_requested',
  'approved',
  'rejected',
  'withdrawn'
];
const VALID_SOURCE_TYPES: readonly QuestionSourceType[] = [
  'verified_past_question',
  'official_sample',
  'teacher_authored',
  'ai_practice',
  'imported_unverified'
];
const VALID_CREATION_METHODS = ['ai_assisted', 'manual', 'imported'] as const;
const VALID_ASSESSMENT_TYPES = ['quiz', 'test', 'exam', 'continuous_assessment'] as const;
const VALID_RECORD_STATUSES = ['in_progress', 'submitted', 'graded', 'verified'] as const;
const OVERSIGHT_ROLES = new Set([
  'tenant_admin',
  'school_admin',
  'school_owner',
  'proprietor',
  'principal',
  'principal_administrator',
  'vice_principal_academic',
  'examination_officer',
  'department_head'
]);
const ALLOWED_REVIEW_TRANSITIONS: Record<QuestionReviewStatus, readonly QuestionReviewStatus[]> = {
  draft: ['pending_review', 'rejected', 'withdrawn'],
  pending_review: ['approved', 'changes_requested', 'rejected', 'draft', 'withdrawn'],
  changes_requested: ['pending_review', 'draft', 'approved', 'rejected', 'withdrawn'],
  rejected: ['pending_review', 'changes_requested', 'draft', 'withdrawn'],
  approved: ['withdrawn', 'rejected', 'changes_requested'],
  withdrawn: ['pending_review', 'draft']
};

export class InstanceQuestionBankError extends Error {
  constructor(
    public readonly code:
      | 'NOT_FOUND'
      | 'VALIDATION_ERROR'
      | 'FORBIDDEN'
      | 'CONFLICT'
      | 'UNAPPROVED_QUESTIONS_BLOCKED'
      | 'INELIGIBLE_QUESTIONS_BLOCKED',
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'InstanceQuestionBankError';
  }
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? '');
}

function mapCategory(row: Record<string, unknown>): InstanceQuestionCategory {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    name: String(row.name),
    description: row.description ? String(row.description) : '',
    subjectReferenceId: row.subject_reference_id ? String(row.subject_reference_id) : null,
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at),
    ...(row.updated_at !== undefined ? { updatedAt: toIso(row.updated_at) } : {})
  };
}

function mapQuestion(row: Record<string, unknown>): InstanceQuestionItem {
  const metadata = (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>;
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    categoryId: row.category_id ? String(row.category_id) : null,
    subjectReferenceId: String(row.subject_reference_id),
    classGradeName: String(row.class_grade_name),
    curriculumVersionId: String(row.curriculum_version_id),
    topicReferenceId: String(row.topic_reference_id),
    learningObjectiveIds: Array.isArray(row.learning_objective_ids) ? row.learning_objective_ids.map(String) : [],
    questionType: String(row.question_type) as InstanceQuestionItem['questionType'],
    stem: String(row.stem),
    options: (row.options as InstanceQuestionItem['options']) || null,
    correctAnswer: String(row.correct_answer),
    explanation: row.explanation ? String(row.explanation) : '',
    markingRubric: (row.marking_rubric as InstanceQuestionItem['markingRubric']) || null,
    marks: Number(row.marks ?? 2),
    difficulty: String(row.difficulty) as InstanceQuestionItem['difficulty'],
    cognitiveDemand: String(row.cognitive_demand) as InstanceQuestionItem['cognitiveDemand'],
    sourceType: String(row.source_type) as InstanceQuestionItem['sourceType'],
    sourceReference: row.source_reference ? String(row.source_reference) : null,
    version: Number(row.version ?? 1),
    creationMethod: String(row.creation_method) as InstanceQuestionItem['creationMethod'],
    reviewStatus: String(row.review_status) as InstanceQuestionItem['reviewStatus'],
    reviewerId: row.reviewer_id ? String(row.reviewer_id) : null,
    reviewerRole: row.reviewer_role ? String(row.reviewer_role) : (typeof metadata.reviewerRole === 'string' ? metadata.reviewerRole : null),
    reviewNotes: row.review_notes ? String(row.review_notes) : (typeof metadata.reviewNotes === 'string' ? metadata.reviewNotes : null),
    approvalTimestamp: row.approval_timestamp ? toIso(row.approval_timestamp) : null,
    exposureCount: Number(row.exposure_count ?? 0),
    archivedAt: row.archived_at ? toIso(row.archived_at) : null,
    archivedBy: row.archived_by ? String(row.archived_by) : null,
    archiveReason: row.archive_reason ? String(row.archive_reason) : null,
    seedDatasetId: row.seed_dataset_id ? String(row.seed_dataset_id) : (typeof metadata.seedDatasetId === 'string' ? metadata.seedDatasetId : null),
    seedDatasetVersion: row.seed_dataset_version ? String(row.seed_dataset_version) : (typeof metadata.seedDatasetVersion === 'string' ? metadata.seedDatasetVersion : null),
    seedItemKey: row.seed_item_key ? String(row.seed_item_key) : (typeof metadata.seedItemKey === 'string' ? metadata.seedItemKey : null),
    importBatchId: row.import_batch_id ? String(row.import_batch_id) : (typeof metadata.importBatchId === 'string' ? metadata.importBatchId : null),
    provenanceCategory: (row.provenance_category ? String(row.provenance_category) : (typeof metadata.provenanceCategory === 'string' ? metadata.provenanceCategory : null)) as InstanceQuestionItem['provenanceCategory'],
    copyrightStatus: (row.copyright_status ? String(row.copyright_status) : (typeof metadata.copyrightStatus === 'string' ? metadata.copyrightStatus : 'school_owned')) as InstanceQuestionItem['copyrightStatus'],
    verificationMetadata: (row.verification_metadata && typeof row.verification_metadata === 'object'
      ? row.verification_metadata
      : (metadata.verificationRecord && typeof metadata.verificationRecord === 'object' ? metadata.verificationRecord : {})) as Record<string, unknown>,
    schoolEditedAt: row.school_edited_at ? toIso(row.school_edited_at) : (typeof metadata.schoolEditedAt === 'string' ? metadata.schoolEditedAt : null),
    schoolTextbookId: row.school_textbook_id ? String(row.school_textbook_id) : (typeof metadata.schoolTextbookId === 'string' ? metadata.schoolTextbookId : null),
    contentSourceMode: (row.content_source_mode ? String(row.content_source_mode) : (typeof metadata.contentSourceMode === 'string' ? metadata.contentSourceMode : null)) as InstanceQuestionItem['contentSourceMode'],
    metadata,
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapBlueprint(row: Record<string, unknown>): InstanceAssessmentBlueprint {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    title: String(row.title),
    subjectReferenceId: String(row.subject_reference_id),
    classGradeName: String(row.class_grade_name),
    term: String(row.term),
    curriculumVersionId: String(row.curriculum_version_id),
    assessmentType: String(row.assessment_type) as InstanceAssessmentBlueprint['assessmentType'],
    questionFormatsCount: (row.question_formats_count && typeof row.question_formats_count === 'object' ? row.question_formats_count : {}) as InstanceAssessmentBlueprint['questionFormatsCount'],
    totalMarks: Number(row.total_marks ?? 0),
    difficultyMix: (row.difficulty_mix && typeof row.difficulty_mix === 'object' ? row.difficulty_mix : {}) as InstanceAssessmentBlueprint['difficultyMix'],
    timeAllowanceMinutes: Number(row.time_allowance_minutes ?? 60),
    allowVerifiedPastQuestions: Boolean(row.allow_verified_past_questions),
    allowAiPracticeQuestions: Boolean(row.allow_ai_practice_questions),
    completedTopicsOnly: Boolean(row.completed_topics_only),
    selectedTopicIds: Array.isArray(row.selected_topic_ids) ? row.selected_topic_ids.map(String) : [],
    ...(row.scope_authorization_id !== undefined ? { scopeAuthorizationId: row.scope_authorization_id ? String(row.scope_authorization_id) : null } : {}),
    ...(row.selected_objective_ids !== undefined ? { selectedObjectiveIds: Array.isArray(row.selected_objective_ids) ? row.selected_objective_ids.map(String) : [] } : {}),
    ...(row.source_delivery_ids !== undefined ? { sourceDeliveryIds: Array.isArray(row.source_delivery_ids) ? row.source_delivery_ids.map(String) : [] } : {}),
    ...(row.authorized_teacher_user_id !== undefined ? { authorizedTeacherUserId: row.authorized_teacher_user_id ? String(row.authorized_teacher_user_id) : null } : {}),
    ...(row.academic_session !== undefined ? { academicSession: row.academic_session ? String(row.academic_session) : null } : {}),
    ...(row.section !== undefined ? { section: row.section ? String(row.section) : 'General' } : {}),
    status: String(row.status) as InstanceAssessmentBlueprint['status'],
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapExamConfig(row: Record<string, unknown>): InstanceExamConfiguration {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    blueprintId: row.blueprint_id ? String(row.blueprint_id) : null,
    examCode: String(row.exam_code),
    title: String(row.title),
    subjectReferenceId: String(row.subject_reference_id),
    classGradeName: String(row.class_grade_name),
    term: String(row.term),
    academicSession: String(row.academic_session),
    durationMinutes: Number(row.duration_minutes ?? 60),
    totalMarks: Number(row.total_marks ?? 100),
    instructions: Array.isArray(row.instructions) ? row.instructions.map(String) : [],
    selectedQuestionIds: Array.isArray(row.selected_question_ids) ? row.selected_question_ids.map(String) : [],
    generationHash: String(row.generation_hash),
    isLocked: Boolean(row.is_locked),
    authorizedByPrincipal: Boolean(row.authorized_by_principal),
    authorizedBy: row.authorized_by ? String(row.authorized_by) : null,
    authorizedAt: row.authorized_at ? toIso(row.authorized_at) : null,
    markingSchemeUnlocked: Boolean(row.marking_scheme_unlocked),
    metadata: (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>,
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapAssessmentRecord(row: Record<string, unknown>): InstanceAssessmentRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    examConfigurationId: String(row.exam_configuration_id),
    studentId: row.student_id ? String(row.student_id) : null,
    studentIdentifier: String(row.student_identifier),
    scoreObtained: Number(row.score_obtained ?? 0),
    maxScore: Number(row.max_score ?? 100),
    responses: (row.responses && typeof row.responses === 'object' ? row.responses : {}) as Record<string, unknown>,
    gradedBy: row.graded_by ? String(row.graded_by) : null,
    gradedAt: row.graded_at ? toIso(row.graded_at) : null,
    status: String(row.status) as InstanceAssessmentRecord['status'],
    createdAt: toIso(row.created_at)
  };
}

function isTeacherRestricted(actor: AuthorizedPrincipal | undefined, permission: string): boolean {
  if (!actor) return false;
  return !actor.grants.some(grant =>
    OVERSIGHT_ROLES.has(grant.roleCode) && grant.permissions.includes(permission)
  );
}

export class InstanceQuestionBankRepository {
  constructor(private readonly pool: DatabasePool) {}

  private assertValidScope(tenant: VerifiedTenantPrincipal, applicationInstanceId: string): void {
    if (!UUID.test(tenant.tenantId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'A valid school tenant context is required for Question Bank operations.');
    }
    if (!UUID.test(applicationInstanceId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'A valid applicationInstanceId UUID is required.');
    }
  }

  private async assertInstanceOwnership(
    client: DatabaseClient,
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<void> {
    const owned = await client.query<{ id: string }>(
      `SELECT id FROM production.application_instances
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenant.tenantId, applicationInstanceId]
    );
    if ((owned.rowCount ?? 0) === 0) {
      throw new InstanceQuestionBankError(
        'FORBIDDEN',
        'The requested application instance does not belong to the authenticated tenant.'
      );
    }
  }

  private async assertTeacherAssignmentScope(
    client: DatabaseClient,
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    actor: AuthorizedPrincipal | undefined,
    permission: string,
    subjectReferenceId: string | null | undefined,
    classGradeName?: string | null
  ): Promise<void> {
    if (!actor || !isTeacherRestricted(actor, permission)) return;

    if (!subjectReferenceId || !subjectReferenceId.trim()) {
      throw new InstanceQuestionBankError(
        'FORBIDDEN',
        'Teacher-scoped operations must identify an assigned subject.'
      );
    }

    const params: unknown[] = [tenant.tenantId, applicationInstanceId, actor.userId, subjectReferenceId.trim()];
    let gradePredicate = '';
    if (classGradeName && classGradeName.trim()) {
      params.push(classGradeName.trim());
      gradePredicate = ` AND lower(class_grade_name) = lower($${params.length})`;
    }

    const assigned = await client.query(
      `SELECT id FROM production.teacher_subject_assignments
       WHERE tenant_id = $1
         AND application_instance_id = $2
         AND teacher_user_id = $3
         AND status = 'active'
         AND (lower(subject_id) = lower($4) OR lower(subject_name) = lower($4))${gradePredicate}
       LIMIT 1`,
      params
    );
    if ((assigned.rowCount ?? 0) === 0) {
      throw new InstanceQuestionBankError(
        'FORBIDDEN',
        'Teacher is not actively assigned to this subject and class grade in this school instance.'
      );
    }
  }

  private async writeAuditEvent(
    client: DatabaseClient,
    tenant: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal | undefined,
    action: string,
    details: Record<string, unknown>
  ): Promise<void> {
    const actorSubject = actor?.userId || tenant.userId || tenant.email || 'school_staff';
    await client.query(
      `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [tenant.tenantId, actorSubject, action, JSON.stringify(details)]
    );
  }

  async listCategories(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<InstanceQuestionCategory[]> {
    this.assertValidScope(tenant, applicationInstanceId);
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT * FROM production.instance_question_categories
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY name ASC`,
        [tenant.tenantId, applicationInstanceId]
      );
      return res.rows.map(mapCategory);
    });
  }

  async createCategory(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: { name: string; description?: string; subjectReferenceId?: string },
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionCategory> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 2 || name.length > 120) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Category name must be between 2 and 120 characters.');
    }
    const description = typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '';
    const subjectReferenceId = typeof input.subjectReferenceId === 'string' && input.subjectReferenceId.trim()
      ? input.subjectReferenceId.trim()
      : null;

    const actor = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_staff';
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      await this.assertTeacherAssignmentScope(
        client,
        tenant,
        applicationInstanceId,
        actorPrincipal,
        PERMISSIONS.questionBankManage,
        subjectReferenceId
      );
      const res = await client.query(
        `INSERT INTO production.instance_question_categories
           (tenant_id, application_instance_id, name, description, subject_reference_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, application_instance_id, name) DO UPDATE SET
           description = EXCLUDED.description,
           subject_reference_id = COALESCE(EXCLUDED.subject_reference_id, production.instance_question_categories.subject_reference_id),
           updated_at = now()
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          name,
          description,
          subjectReferenceId,
          actor
        ]
      );
      const category = mapCategory(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'question_bank_category_created', {
        applicationInstanceId,
        categoryId: category.id,
        name: category.name,
        subjectReferenceId: category.subjectReferenceId ?? null
      });
      return category;
    });
  }

  async updateCategory(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    categoryId: string,
    input: { name?: string; description?: string; subjectReferenceId?: string | null },
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionCategory> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (!UUID.test(categoryId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid category ID UUID.');
    }
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }
    const nextName = input.name !== undefined ? input.name.trim() : undefined;
    if (nextName !== undefined && (nextName.length < 2 || nextName.length > 120)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Category name must be between 2 and 120 characters.');
    }
    const nextDescription = input.description !== undefined ? input.description.trim().slice(0, 500) : undefined;
    const hasSubjectPatch = input.subjectReferenceId !== undefined;
    const nextSubject = input.subjectReferenceId === null
      ? null
      : typeof input.subjectReferenceId === 'string' && input.subjectReferenceId.trim()
        ? input.subjectReferenceId.trim()
        : null;
    if (nextName === undefined && nextDescription === undefined && !hasSubjectPatch) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'At least one category field must be provided for update.');
    }

    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const existing = await client.query(
        `SELECT * FROM production.instance_question_categories
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [tenant.tenantId, applicationInstanceId, categoryId]
      );
      if ((existing.rowCount ?? 0) === 0) {
        throw new InstanceQuestionBankError('NOT_FOUND', `Category ${categoryId} not found in this school instance.`);
      }
      const effectiveSubject = hasSubjectPatch ? nextSubject : existing.rows[0].subject_reference_id;
      await this.assertTeacherAssignmentScope(
        client,
        tenant,
        applicationInstanceId,
        actorPrincipal,
        PERMISSIONS.questionBankManage,
        effectiveSubject
      );

      const res = await client.query(
        `UPDATE production.instance_question_categories
         SET name = COALESCE($4, name),
             description = COALESCE($5, description),
             subject_reference_id = CASE WHEN $6::boolean THEN $7 ELSE subject_reference_id END,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          categoryId,
          nextName ?? null,
          nextDescription ?? null,
          hasSubjectPatch,
          nextSubject
        ]
      );
      const updated = mapCategory(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'question_bank_category_updated', {
        applicationInstanceId,
        categoryId: updated.id,
        name: updated.name,
        subjectReferenceId: updated.subjectReferenceId ?? null
      });
      return updated;
    });
  }

  async listQuestions(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    filter: {
      subjectReferenceId?: string;
      classGradeName?: string;
      questionType?: string;
      reviewStatus?: string;
      difficulty?: string;
      categoryId?: string;
      includeArchived?: boolean;
    } = {}
  ): Promise<InstanceQuestionItem[]> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (filter.categoryId?.trim() && !UUID.test(filter.categoryId.trim())) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid categoryId filter UUID.');
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const conditions = ['tenant_id = $1', 'application_instance_id = $2'];
      if (!filter.includeArchived) {
        conditions.push('archived_at IS NULL');
      }
      const values: unknown[] = [tenant.tenantId, applicationInstanceId];

      if (filter.subjectReferenceId?.trim()) {
        values.push(filter.subjectReferenceId.trim());
        conditions.push(`subject_reference_id = $${values.length}`);
      }
      if (filter.classGradeName?.trim() && filter.classGradeName !== 'all') {
        values.push(filter.classGradeName.trim());
        conditions.push(`class_grade_name = $${values.length}`);
      }
      if (filter.questionType?.trim() && filter.questionType !== 'all') {
        values.push(filter.questionType.trim());
        conditions.push(`question_type = $${values.length}`);
      }
      if (filter.reviewStatus?.trim() && filter.reviewStatus !== 'all') {
        values.push(filter.reviewStatus.trim());
        conditions.push(`review_status = $${values.length}`);
      }
      if (filter.difficulty?.trim() && filter.difficulty !== 'all') {
        values.push(filter.difficulty.trim());
        conditions.push(`difficulty = $${values.length}`);
      }
      if (filter.categoryId?.trim()) {
        values.push(filter.categoryId.trim());
        conditions.push(`category_id = $${values.length}`);
      }

      const res = await client.query(
        `SELECT * FROM production.instance_question_bank_items
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC`,
        values
      );
      return res.rows.map(mapQuestion);
    });
  }

  async createQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: {
      id?: string;
      categoryId?: string | null;
      subjectReferenceId: string;
      classGradeName: string;
      curriculumVersionId?: string;
      topicReferenceId?: string;
      learningObjectiveIds?: string[];
      questionType: QuestionType;
      stem: string;
      options?: Array<{ key: string; text: string }> | null;
      correctAnswer: string;
      explanation?: string;
      markingRubric?: Array<{ stepDescription: string; marksAwarded: number }> | null;
      marks?: number;
      difficulty?: QuestionDifficulty;
      cognitiveDemand?: string;
      sourceType?: QuestionSourceType;
      sourceReference?: string | null;
      creationMethod?: 'ai_assisted' | 'manual' | 'imported';
      reviewStatus?: QuestionReviewStatus;
      metadata?: Record<string, unknown>;
    },
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }
    if (input.reviewStatus !== undefined && !['draft', 'pending_review'].includes(input.reviewStatus)) {
      throw new InstanceQuestionBankError(
        'VALIDATION_ERROR',
        'New questions must be draft or pending review; approval requires a separate review.'
      );
    }
    if (input.id !== undefined && !UUID.test(input.id)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Question ID must be a valid UUID.');
    }
    if (input.categoryId !== undefined && input.categoryId !== null && input.categoryId !== '' && !UUID.test(input.categoryId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Category ID must be a valid UUID.');
    }
    if (!VALID_QUESTION_TYPES.includes(input.questionType)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', `Invalid question type: ${String(input.questionType)}.`);
    }
    const difficulty = input.difficulty || 'Medium';
    if (!VALID_DIFFICULTIES.includes(difficulty)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', `Invalid difficulty: ${String(difficulty)}.`);
    }
    const sourceType = input.sourceType || 'teacher_authored';
    if (!VALID_SOURCE_TYPES.includes(sourceType)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', `Invalid source type: ${String(sourceType)}.`);
    }
    const creationMethod = input.creationMethod || 'manual';
    if (!VALID_CREATION_METHODS.includes(creationMethod)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', `Invalid creation method: ${String(creationMethod)}.`);
    }
    const marks = input.marks ?? 2;
    if (!Number.isInteger(marks) || marks < 1 || marks > 200) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Question marks must be a positive integer between 1 and 200.');
    }
    const stem = typeof input.stem === 'string' ? input.stem.trim() : '';
    const correctAnswer = typeof input.correctAnswer === 'string' ? input.correctAnswer.trim() : '';
    const subjectReferenceId = typeof input.subjectReferenceId === 'string' ? input.subjectReferenceId.trim() : '';
    const classGradeName = typeof input.classGradeName === 'string' ? input.classGradeName.trim() : '';
    if (!stem || !correctAnswer || !subjectReferenceId || !classGradeName) {
      throw new InstanceQuestionBankError(
        'VALIDATION_ERROR',
        'subjectReferenceId, classGradeName, stem, and correctAnswer are required.'
      );
    }
    if (input.options !== undefined && input.options !== null) {
      if (!Array.isArray(input.options) || input.options.length < 2) {
        throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Question options must include at least two choices.');
      }
      const seenKeys = new Set<string>();
      for (const option of input.options) {
        if (!option || typeof option.key !== 'string' || !option.key.trim() ||
            typeof option.text !== 'string' || !option.text.trim()) {
          throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Each question option must specify non-empty key and text.');
        }
        const normKey = option.key.trim().toLowerCase();
        if (seenKeys.has(normKey)) {
          throw new InstanceQuestionBankError('VALIDATION_ERROR', `Duplicate option key: ${option.key}.`);
        }
        seenKeys.add(normKey);
      }
      const normAnswer = correctAnswer.toLowerCase();
      const matchesOption = input.options.some(option =>
        option.key.trim().toLowerCase() === normAnswer || option.text.trim().toLowerCase() === normAnswer
      );
      if (!matchesOption) {
        throw new InstanceQuestionBankError(
          'VALIDATION_ERROR',
          'Objective correctAnswer must match one of the supplied option keys or option texts.'
        );
      }
    }
    if (input.markingRubric !== undefined && input.markingRubric !== null) {
      if (!Array.isArray(input.markingRubric)) {
        throw new InstanceQuestionBankError('VALIDATION_ERROR', 'markingRubric must be an array.');
      }
      for (const step of input.markingRubric) {
        if (!step || typeof step.stepDescription !== 'string' || !step.stepDescription.trim() ||
            typeof step.marksAwarded !== 'number' || !Number.isFinite(step.marksAwarded) || step.marksAwarded <= 0) {
          throw new InstanceQuestionBankError(
            'VALIDATION_ERROR',
            'Each marking rubric step requires a non-empty description and positive marksAwarded.'
          );
        }
      }
    }

    const actor = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_teacher';
    const hasCustomUuid = Boolean(input.id && UUID.test(input.id));

    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      await this.assertTeacherAssignmentScope(
        client,
        tenant,
        applicationInstanceId,
        actorPrincipal,
        PERMISSIONS.questionBankManage,
        subjectReferenceId,
        classGradeName
      );
      if (input.categoryId) {
        const cat = await client.query(
          `SELECT id FROM production.instance_question_categories
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
          [tenant.tenantId, applicationInstanceId, input.categoryId]
        );
        if ((cat.rowCount ?? 0) === 0) {
          throw new InstanceQuestionBankError(
            'VALIDATION_ERROR',
            `Category ${input.categoryId} does not exist in this school instance.`
          );
        }
      }
      const res = await client.query(
        hasCustomUuid
          ? `INSERT INTO production.instance_question_bank_items
               (id, tenant_id, application_instance_id, category_id, subject_reference_id, class_grade_name,
                curriculum_version_id, topic_reference_id, learning_objective_ids, question_type, stem,
                options, correct_answer, explanation, marking_rubric, marks, difficulty, cognitive_demand,
                source_type, source_reference, creation_method, review_status, metadata, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13, $14, $15::jsonb,
                     $16, $17, $18, $19, $20, $21, $22, $23::jsonb, $24)
             RETURNING *`
          : `INSERT INTO production.instance_question_bank_items
               (tenant_id, application_instance_id, category_id, subject_reference_id, class_grade_name,
                curriculum_version_id, topic_reference_id, learning_objective_ids, question_type, stem,
                options, correct_answer, explanation, marking_rubric, marks, difficulty, cognitive_demand,
                source_type, source_reference, creation_method, review_status, metadata, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12, $13, $14::jsonb,
                     $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23)
             RETURNING *`,
        hasCustomUuid
          ? [
              input.id,
              tenant.tenantId,
              applicationInstanceId,
              input.categoryId || null,
              subjectReferenceId,
              classGradeName,
              input.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024',
              input.topicReferenceId || 'general',
              JSON.stringify(input.learningObjectiveIds || []),
              input.questionType,
              stem,
              input.options ? JSON.stringify(input.options) : null,
              correctAnswer,
              input.explanation || '',
              input.markingRubric ? JSON.stringify(input.markingRubric) : null,
              marks,
              difficulty,
              input.cognitiveDemand || 'Application',
              sourceType,
              input.sourceReference || null,
              creationMethod,
              input.reviewStatus || 'pending_review',
              JSON.stringify(input.metadata || {}),
              actor
            ]
          : [
              tenant.tenantId,
              applicationInstanceId,
              input.categoryId || null,
              subjectReferenceId,
              classGradeName,
              input.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024',
              input.topicReferenceId || 'general',
              JSON.stringify(input.learningObjectiveIds || []),
              input.questionType,
              stem,
              input.options ? JSON.stringify(input.options) : null,
              correctAnswer,
              input.explanation || '',
              input.markingRubric ? JSON.stringify(input.markingRubric) : null,
              marks,
              difficulty,
              input.cognitiveDemand || 'Application',
              sourceType,
              input.sourceReference || null,
              creationMethod,
              input.reviewStatus || 'pending_review',
              JSON.stringify(input.metadata || {}),
              actor
            ]
      );
      const item = mapQuestion(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'question_bank_item_created', {
        applicationInstanceId,
        questionId: item.id,
        subjectReferenceId: item.subjectReferenceId,
        classGradeName: item.classGradeName,
        questionType: item.questionType,
        reviewStatus: item.reviewStatus
      });
      return item;
    });
  }

  async submitQuestionForReview(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (!UUID.test(questionId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid question ID UUID.');
    }
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const existing = await client.query(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [tenant.tenantId, applicationInstanceId, questionId]
      );
      if ((existing.rowCount ?? 0) === 0) {
        throw new InstanceQuestionBankError('NOT_FOUND', `Question ${questionId} not found in this school instance.`);
      }
      const row = existing.rows[0];
      if (row.archived_at) {
        throw new InstanceQuestionBankError('CONFLICT', 'Archived questions cannot be submitted for review.');
      }
      await this.assertTeacherAssignmentScope(
        client,
        tenant,
        applicationInstanceId,
        actorPrincipal,
        PERMISSIONS.questionBankManage,
        row.subject_reference_id,
        row.class_grade_name
      );
      if (!['draft', 'rejected'].includes(row.review_status)) {
        throw new InstanceQuestionBankError(
          'VALIDATION_ERROR',
          `Only draft or rejected questions can be submitted for review (current status: ${row.review_status}).`
        );
      }
      const res = await client.query(
        `UPDATE production.instance_question_bank_items
         SET review_status = 'pending_review',
             approval_timestamp = NULL,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [tenant.tenantId, applicationInstanceId, questionId]
      );
      const updated = mapQuestion(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'question_bank_item_submitted_for_review', {
        applicationInstanceId,
        questionId,
        previousStatus: row.review_status,
        reviewStatus: updated.reviewStatus
      });
      return updated;
    });
  }

  async reviewQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    reviewStatus: QuestionReviewStatus,
    actorPrincipal?: AuthorizedPrincipal,
    reason?: string
  ): Promise<InstanceQuestionItem> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (!UUID.test(questionId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid question ID UUID.');
    }
    if (!VALID_REVIEW_STATUSES.includes(reviewStatus)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid question review status.');
    }
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankReview, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.review permission for this application instance.');
    }
    const reviewerId = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_reviewer';
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const existing = await client.query(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [tenant.tenantId, applicationInstanceId, questionId]
      );
      if ((existing.rowCount ?? 0) === 0) {
        throw new InstanceQuestionBankError('NOT_FOUND', `Question ${questionId} not found in this school instance.`);
      }
      const row = existing.rows[0];
      if (row.archived_at) {
        throw new InstanceQuestionBankError('CONFLICT', 'Archived questions cannot be reviewed.');
      }
      const currentStatus = (row.review_status || 'pending_review') as QuestionReviewStatus;
      if (currentStatus !== reviewStatus) {
        const allowed = ALLOWED_REVIEW_TRANSITIONS[currentStatus] || [];
        if (!allowed.includes(reviewStatus)) {
          throw new InstanceQuestionBankError(
            'VALIDATION_ERROR',
            `Invalid review state transition from '${currentStatus}' to '${reviewStatus}'.`
          );
        }
      }
      const reviewerRole = actorPrincipal?.roles?.[0] || tenant.role || 'school_reviewer';
      const sanitizedNotes = reason ? reason.trim().slice(0, 1000) : null;
      const res = await client.query(
        `UPDATE production.instance_question_bank_items
         SET review_status = $4,
             reviewer_id = $5,
             reviewer_role = $6,
             review_notes = $7,
             approval_timestamp = CASE WHEN $4 = 'approved' THEN now() ELSE NULL END,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [tenant.tenantId, applicationInstanceId, questionId, reviewStatus, reviewerId, reviewerRole, sanitizedNotes]
      );
      const updated = mapQuestion(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, `question_bank_item_${reviewStatus}`, {
        applicationInstanceId,
        questionId,
        questionVersion: updated.version,
        previousStatus: currentStatus,
        reviewStatus,
        reviewerId,
        reviewerRole,
        decision: reviewStatus,
        approvalTimestamp: updated.approvalTimestamp,
        sourceType: updated.sourceType,
        provenanceCategory: updated.provenanceCategory || null,
        copyrightStatus: updated.copyrightStatus || 'school_owned',
        ...(sanitizedNotes ? { reason: sanitizedNotes.slice(0, 300) } : {})
      });
      return updated;
    });
  }

  async archiveQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    reason = 'Archived by authorized staff',
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (!UUID.test(questionId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid question ID UUID.');
    }
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }
    const actorId = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_staff';
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const existing = await client.query(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [tenant.tenantId, applicationInstanceId, questionId]
      );
      if ((existing.rowCount ?? 0) === 0) {
        throw new InstanceQuestionBankError('NOT_FOUND', `Question ${questionId} not found in this school instance.`);
      }
      const row = existing.rows[0];
      await this.assertTeacherAssignmentScope(
        client,
        tenant,
        applicationInstanceId,
        actorPrincipal,
        PERMISSIONS.questionBankManage,
        row.subject_reference_id,
        row.class_grade_name
      );
      if (isTeacherRestricted(actorPrincipal, PERMISSIONS.questionBankManage) && row.review_status === 'approved') {
        throw new InstanceQuestionBankError('FORBIDDEN', 'Approved questions require reviewer or leadership authorization to archive.');
      }
      if (row.archived_at) {
        return mapQuestion(row);
      }
      const res = await client.query(
        `UPDATE production.instance_question_bank_items
         SET archived_at = now(),
             archived_by = $4,
             archive_reason = $5,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [tenant.tenantId, applicationInstanceId, questionId, actorId, reason.trim().slice(0, 300) || 'Archived']
      );
      const archived = mapQuestion(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'question_bank_item_archived', {
        applicationInstanceId,
        questionId,
        reason: archived.archiveReason
      });
      return archived;
    });
  }

  async deleteOrArchiveQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    actorPrincipal?: AuthorizedPrincipal,
    reason?: string
  ): Promise<QuestionDeleteOrArchiveResult> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (!UUID.test(questionId)) {
      return { found: false, deleted: false, archived: false };
    }
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }
    const actorId = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_staff';
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const existing = await client.query(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [tenant.tenantId, applicationInstanceId, questionId]
      );
      if ((existing.rowCount ?? 0) === 0) {
        return { found: false, deleted: false, archived: false };
      }
      const row = existing.rows[0];
      await this.assertTeacherAssignmentScope(
        client,
        tenant,
        applicationInstanceId,
        actorPrincipal,
        PERMISSIONS.questionBankManage,
        row.subject_reference_id,
        row.class_grade_name
      );
      if (isTeacherRestricted(actorPrincipal, PERMISSIONS.questionBankManage) && row.review_status === 'approved') {
        throw new InstanceQuestionBankError('FORBIDDEN', 'Approved questions require reviewer or leadership authorization to archive or remove.');
      }

      const references = await client.query<{ referenced: boolean }>(
        `SELECT (
           EXISTS (
             SELECT 1 FROM production.instance_exam_configurations
             WHERE tenant_id = $1 AND application_instance_id = $2
               AND selected_question_ids ? $3
           )
           OR EXISTS (
             SELECT 1 FROM production.instance_assessment_records
             WHERE tenant_id = $1 AND application_instance_id = $2
               AND responses ? $3
           )
         ) AS referenced`,
        [tenant.tenantId, applicationInstanceId, questionId]
      );
      const isReferenced = Boolean(references.rows[0]?.referenced) || row.review_status === 'approved';
      if (isReferenced) {
        if (row.archived_at) {
          return { found: true, deleted: false, archived: true, question: mapQuestion(row) };
        }
        const archivedRes = await client.query(
          `UPDATE production.instance_question_bank_items
           SET archived_at = now(),
               archived_by = $4,
               archive_reason = $5,
               updated_at = now()
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
           RETURNING *`,
          [
            tenant.tenantId,
            applicationInstanceId,
            questionId,
            actorId,
            reason?.trim().slice(0, 300) || 'Preserved in archive due to assessment or approval history'
          ]
        );
        const question = mapQuestion(archivedRes.rows[0]);
        await this.writeAuditEvent(client, tenant, actorPrincipal, 'question_bank_item_archived', {
          applicationInstanceId,
          questionId,
          reason: question.archiveReason
        });
        return { found: true, deleted: false, archived: true, question };
      }

      const deleted = await client.query(
        `DELETE FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [tenant.tenantId, applicationInstanceId, questionId]
      );
      if ((deleted.rowCount ?? 0) === 0) {
        return { found: false, deleted: false, archived: false };
      }
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'question_bank_item_deleted', {
        applicationInstanceId,
        questionId,
        subjectReferenceId: row.subject_reference_id,
        reviewStatus: row.review_status
      });
      return { found: true, deleted: true, archived: false };
    });
  }

  async deleteQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<boolean> {
    const result = await this.deleteOrArchiveQuestion(tenant, applicationInstanceId, questionId, actorPrincipal);
    return result.deleted || result.archived;
  }

  // --- Assessment Blueprints ---
  async listBlueprints(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<InstanceAssessmentBlueprint[]> {
    this.assertValidScope(tenant, applicationInstanceId);
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT * FROM production.instance_assessment_blueprints
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at DESC`,
        [tenant.tenantId, applicationInstanceId]
      );
      return res.rows.map(mapBlueprint);
    });
  }

  async createBlueprint(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: {
      title: string;
      subjectReferenceId: string;
      classGradeName: string;
      term: string;
      curriculumVersionId: string;
      assessmentType: 'quiz' | 'test' | 'exam' | 'continuous_assessment';
      questionFormatsCount: Record<string, number>;
      totalMarks: number;
      difficultyMix: Record<string, number>;
      timeAllowanceMinutes?: number;
      allowVerifiedPastQuestions?: boolean;
      allowAiPracticeQuestions?: boolean;
      completedTopicsOnly?: boolean;
      selectedTopicIds?: string[];
      scopeAuthorizationId?: string | null;
      selectedObjectiveIds?: string[];
      sourceDeliveryIds?: string[];
      authorizedTeacherUserId?: string | null;
      academicSession?: string | null;
      section?: string;
    },
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceAssessmentBlueprint> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.assessmentsManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing assessments.manage permission for this application instance.');
    }
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const subjectReferenceId = typeof input.subjectReferenceId === 'string' ? input.subjectReferenceId.trim() : '';
    const classGradeName = typeof input.classGradeName === 'string' ? input.classGradeName.trim() : '';
    const term = typeof input.term === 'string' ? input.term.trim() : '';
    const curriculumVersionId = typeof input.curriculumVersionId === 'string' ? input.curriculumVersionId.trim() : '';
    if (title.length < 2 || title.length > 240 || !subjectReferenceId || !classGradeName || !term || !curriculumVersionId) {
      throw new InstanceQuestionBankError(
        'VALIDATION_ERROR',
        'Blueprint requires title (2-240 chars), subjectReferenceId, classGradeName, term, and curriculumVersionId.'
      );
    }
    if (!VALID_ASSESSMENT_TYPES.includes(input.assessmentType)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', `Invalid assessmentType: ${String(input.assessmentType)}.`);
    }
    if (!Number.isFinite(input.totalMarks) || input.totalMarks <= 0) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Blueprint totalMarks must be positive.');
    }
    const timeAllowanceMinutes = input.timeAllowanceMinutes ?? 60;
    if (!Number.isInteger(timeAllowanceMinutes) || timeAllowanceMinutes <= 0) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Blueprint timeAllowanceMinutes must be a positive integer.');
    }
    if (input.scopeAuthorizationId && !UUID.test(input.scopeAuthorizationId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid scopeAuthorizationId UUID.');
    }

    const actor = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_examiner';
    const hasPhaseAProvenance = Boolean(
      input.scopeAuthorizationId ||
      (input.selectedObjectiveIds && input.selectedObjectiveIds.length > 0) ||
      (input.sourceDeliveryIds && input.sourceDeliveryIds.length > 0) ||
      input.authorizedTeacherUserId ||
      input.academicSession ||
      input.section
    );
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      if (input.scopeAuthorizationId) {
        const authRes = await client.query(
          `SELECT id FROM production.assessment_scope_authorizations
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
          [tenant.tenantId, applicationInstanceId, input.scopeAuthorizationId]
        );
        if ((authRes.rowCount ?? 0) === 0) {
          throw new InstanceQuestionBankError(
            'VALIDATION_ERROR',
            `Scope authorization ${input.scopeAuthorizationId} does not belong to this school instance.`
          );
        }
      }
      const res = await client.query(
        hasPhaseAProvenance
          ? `INSERT INTO production.instance_assessment_blueprints
               (tenant_id, application_instance_id, title, subject_reference_id, class_grade_name, term,
                curriculum_version_id, assessment_type, question_formats_count, total_marks, difficulty_mix,
                time_allowance_minutes, allow_verified_past_questions, allow_ai_practice_questions,
                completed_topics_only, selected_topic_ids, scope_authorization_id, selected_objective_ids,
                source_delivery_ids, authorized_teacher_user_id, academic_session, section, status, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12, $13, $14, $15, $16::jsonb,
                     $17, $18::jsonb, $19::jsonb, $20, $21, $22, 'draft', $23)
             RETURNING *`
          : `INSERT INTO production.instance_assessment_blueprints
               (tenant_id, application_instance_id, title, subject_reference_id, class_grade_name, term,
                curriculum_version_id, assessment_type, question_formats_count, total_marks, difficulty_mix,
                time_allowance_minutes, allow_verified_past_questions, allow_ai_practice_questions,
                completed_topics_only, selected_topic_ids, status, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12, $13, $14, $15, $16::jsonb, 'draft', $17)
             RETURNING *`,
        hasPhaseAProvenance
          ? [
              tenant.tenantId,
              applicationInstanceId,
              title,
              subjectReferenceId,
              classGradeName,
              term,
              curriculumVersionId,
              input.assessmentType,
              JSON.stringify(input.questionFormatsCount || {}),
              input.totalMarks,
              JSON.stringify(input.difficultyMix || {}),
              timeAllowanceMinutes,
              input.allowVerifiedPastQuestions ?? true,
              input.allowAiPracticeQuestions ?? true,
              input.completedTopicsOnly ?? false,
              JSON.stringify(input.selectedTopicIds || []),
              input.scopeAuthorizationId || null,
              JSON.stringify(input.selectedObjectiveIds || []),
              JSON.stringify(input.sourceDeliveryIds || []),
              input.authorizedTeacherUserId || null,
              input.academicSession || null,
              input.section || 'General',
              actor
            ]
          : [
              tenant.tenantId,
              applicationInstanceId,
              title,
              subjectReferenceId,
              classGradeName,
              term,
              curriculumVersionId,
              input.assessmentType,
              JSON.stringify(input.questionFormatsCount || {}),
              input.totalMarks,
              JSON.stringify(input.difficultyMix || {}),
              timeAllowanceMinutes,
              input.allowVerifiedPastQuestions ?? true,
              input.allowAiPracticeQuestions ?? true,
              input.completedTopicsOnly ?? false,
              JSON.stringify(input.selectedTopicIds || []),
              actor
            ]
      );
      const blueprint = mapBlueprint(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'assessment_blueprint_created', {
        applicationInstanceId,
        blueprintId: blueprint.id,
        title: blueprint.title,
        assessmentType: blueprint.assessmentType,
        totalMarks: blueprint.totalMarks
      });
      return blueprint;
    });
  }

  // --- Exam Configurations & Question Selections ---
  async listExamConfigurations(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<InstanceExamConfiguration[]> {
    this.assertValidScope(tenant, applicationInstanceId);
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT * FROM production.instance_exam_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at DESC`,
        [tenant.tenantId, applicationInstanceId]
      );
      return res.rows.map(mapExamConfig);
    });
  }

  async createExamConfiguration(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: {
      blueprintId?: string | null;
      examCode: string;
      title: string;
      subjectReferenceId: string;
      classGradeName: string;
      term: string;
      academicSession?: string;
      durationMinutes?: number;
      totalMarks?: number;
      instructions?: string[];
      selectedQuestionIds?: string[];
      generationHash: string;
      metadata?: Record<string, unknown>;
    },
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceExamConfiguration> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.assessmentsManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing assessments.manage permission for this application instance.');
    }
    const examCode = typeof input.examCode === 'string' ? input.examCode.trim() : '';
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const subjectReferenceId = typeof input.subjectReferenceId === 'string' ? input.subjectReferenceId.trim() : '';
    const classGradeName = typeof input.classGradeName === 'string' ? input.classGradeName.trim() : '';
    const term = typeof input.term === 'string' ? input.term.trim() : '';
    const generationHash = typeof input.generationHash === 'string' ? input.generationHash.trim() : '';
    if (!examCode || title.length < 2 || title.length > 240 || !subjectReferenceId || !classGradeName || !term || !generationHash) {
      throw new InstanceQuestionBankError(
        'VALIDATION_ERROR',
        'Exam configuration requires examCode, title (2-240 chars), subjectReferenceId, classGradeName, term, and generationHash.'
      );
    }
    const durationMinutes = input.durationMinutes ?? 60;
    const totalMarks = input.totalMarks ?? 100;
    if (!Number.isInteger(durationMinutes) || durationMinutes <= 0 || !Number.isInteger(totalMarks) || totalMarks <= 0) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Exam durationMinutes and totalMarks must be positive integers.');
    }
    if (input.blueprintId && !UUID.test(input.blueprintId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid blueprintId UUID.');
    }
    const selectedQuestionIds = input.selectedQuestionIds || [];
    if (!Array.isArray(selectedQuestionIds) || selectedQuestionIds.some(id => typeof id !== 'string' || !UUID.test(id))) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'All selectedQuestionIds must be valid UUIDs.');
    }
    const uniqueQuestionIds = [...new Set(selectedQuestionIds)];

    const actor = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_examiner';
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      let allowAiPracticeQuestions: boolean | undefined;
      let allowVerifiedPastQuestions: boolean | undefined;
      if (input.blueprintId) {
        const bp = await client.query<{
          id: string;
          allow_ai_practice_questions?: boolean;
          allow_verified_past_questions?: boolean;
        }>(
          `SELECT id, allow_ai_practice_questions, allow_verified_past_questions
           FROM production.instance_assessment_blueprints
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
          [tenant.tenantId, applicationInstanceId, input.blueprintId]
        );
        if ((bp.rowCount ?? 0) === 0) {
          throw new InstanceQuestionBankError(
            'VALIDATION_ERROR',
            `Assessment blueprint ${input.blueprintId} does not belong to this school instance.`
          );
        }
        if (typeof bp.rows[0]?.allow_ai_practice_questions === 'boolean') {
          allowAiPracticeQuestions = bp.rows[0].allow_ai_practice_questions;
        }
        if (typeof bp.rows[0]?.allow_verified_past_questions === 'boolean') {
          allowVerifiedPastQuestions = bp.rows[0].allow_verified_past_questions;
        }
      }
      if (uniqueQuestionIds.length > 0) {
        const questions = await client.query(
          `SELECT *
           FROM production.instance_question_bank_items
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = ANY($3::uuid[])`,
          [tenant.tenantId, applicationInstanceId, uniqueQuestionIds]
        );
        const mappedCandidates = questions.rows.map(r => {
          const item = mapQuestion(r);
          return {
            id: item.id,
            tenantId: item.tenantId,
            applicationInstanceId: item.applicationInstanceId,
            subjectReferenceId: item.subjectReferenceId,
            classGradeName: item.classGradeName,
            curriculumVersionId: item.curriculumVersionId,
            topicReferenceId: item.topicReferenceId,
            questionType: item.questionType,
            stem: item.stem,
            options: item.options,
            correctAnswer: item.correctAnswer,
            marks: item.marks,
            sourceType: item.sourceType,
            reviewStatus: item.reviewStatus,
            archivedAt: item.archivedAt,
            copyrightStatus: item.copyrightStatus,
            metadata: item.metadata
          };
        });
        const eligibility = evaluateQuestionsEligibilityForExam(uniqueQuestionIds, mappedCandidates, {
          tenantId: tenant.tenantId,
          applicationInstanceId,
          subjectReferenceId,
          classGradeName,
          allowAiPracticeQuestions,
          allowVerifiedPastQuestions
        });
        if (!eligibility.eligible) {
          throw new InstanceQuestionBankError(
            eligibility.errorCode || 'UNAPPROVED_QUESTIONS_BLOCKED',
            eligibility.message || 'One or more selected questions are not eligible for examination inclusion.',
            {
              ineligibleQuestions: eligibility.ineligibleQuestions
            }
          );
        }
      }
      const res = await client.query(
        `INSERT INTO production.instance_exam_configurations
           (tenant_id, application_instance_id, blueprint_id, exam_code, title, subject_reference_id,
            class_grade_name, term, academic_session, duration_minutes, total_marks, instructions,
            selected_question_ids, generation_hash, metadata, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15::jsonb, $16)
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          input.blueprintId || null,
          examCode,
          title,
          subjectReferenceId,
          classGradeName,
          term,
          input.academicSession || '2026/2027',
          durationMinutes,
          totalMarks,
          JSON.stringify(input.instructions || []),
          JSON.stringify(uniqueQuestionIds),
          generationHash,
          JSON.stringify(input.metadata || {}),
          actor
        ]
      );
      const exam = mapExamConfig(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'exam_configuration_created', {
        applicationInstanceId,
        examConfigurationId: exam.id,
        examCode: exam.examCode,
        blueprintId: exam.blueprintId,
        selectedQuestionCount: exam.selectedQuestionIds.length
      });
      return exam;
    });
  }

  /**
   * Construct a school-owned examination paper directly from a saved Assessment Blueprint,
   * selecting strictly approved, non-archived items from the school's own PostgreSQL question bank.
   */
  async constructExamFromBlueprint(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    blueprintId: string,
    options: {
      examCode?: string;
      title?: string;
      academicSession?: string;
      durationMinutes?: number;
      instructions?: string[];
      strictComposition?: boolean;
    } = {},
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<{
    exam: InstanceExamConfiguration;
    blueprint: InstanceAssessmentBlueprint;
    selectedQuestions: InstanceQuestionItem[];
    shortfallWarnings: string[];
  }> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (!UUID.test(blueprintId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid blueprintId UUID.');
    }
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.assessmentsManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing assessments.manage permission for this application instance.');
    }
    const actor = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_examiner';
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const bpRes = await client.query(
        `SELECT * FROM production.instance_assessment_blueprints
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [tenant.tenantId, applicationInstanceId, blueprintId]
      );
      if ((bpRes.rowCount ?? 0) === 0) {
        throw new InstanceQuestionBankError('NOT_FOUND', `Assessment blueprint ${blueprintId} not found in this school instance.`);
      }
      const blueprint = mapBlueprint(bpRes.rows[0]);

      const bankRes = await client.query(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND review_status = 'approved'
           AND archived_at IS NULL
         ORDER BY exposure_count ASC, created_at DESC`,
        [tenant.tenantId, applicationInstanceId]
      );
      const allApproved = bankRes.rows.map(mapQuestion);

      const normalize = (v: string | null | undefined) =>
        String(v || '')
          .trim()
          .toLowerCase()
          .replace(/^nerdc[-_\s]+/, '')
          .replace(/^sub[-_\s]+/, '')
          .replace(/^general\s+/, '')
          .replace(/\bmath\b/, 'mathematics')
          .replace(/\s+/g, ' ');

      const topicFilter = new Set((blueprint.selectedTopicIds || []).map(t => normalize(t)).filter(Boolean));
      const matchingPool = allApproved.filter(item => {
        if (normalize(item.subjectReferenceId) !== normalize(blueprint.subjectReferenceId)) return false;
        if (normalize(item.classGradeName) !== normalize(blueprint.classGradeName)) return false;
        if (blueprint.allowAiPracticeQuestions === false && item.sourceType === 'ai_practice') return false;
        if (blueprint.allowVerifiedPastQuestions === false && item.sourceType === 'verified_past_question') return false;
        if (topicFilter.size > 0 && !topicFilter.has(normalize(item.topicReferenceId))) return false;
        return true;
      });

      const formatSpec = blueprint.questionFormatsCount || {};
      const requestedFormats = Object.entries(formatSpec)
        .map(([format, count]) => ({ format: format.trim().toLowerCase(), count: Number(count || 0) }))
        .filter(entry => entry.count > 0);

      const selected: InstanceQuestionItem[] = [];
      const selectedIds = new Set<string>();
      const shortfallWarnings: string[] = [];

      const difficultyWeights = blueprint.difficultyMix || {};
      const rankDifficulty = (d: QuestionDifficulty) => {
        const key = d.toLowerCase();
        const explicit = Number((difficultyWeights as Record<string, unknown>)[d] ?? (difficultyWeights as Record<string, unknown>)[key] ?? 0);
        return Number.isFinite(explicit) ? explicit : 0;
      };

      const pickFromCandidates = (candidates: InstanceQuestionItem[], needed: number) => {
        const sorted = [...candidates].sort((a, b) => {
          const diffDelta = rankDifficulty(b.difficulty) - rankDifficulty(a.difficulty);
          if (diffDelta !== 0) return diffDelta;
          return a.exposureCount - b.exposureCount;
        });
        let picked = 0;
        for (const item of sorted) {
          if (picked >= needed) break;
          if (selectedIds.has(item.id)) continue;
          selectedIds.add(item.id);
          selected.push(item);
          picked += 1;
        }
        return picked;
      };

      if (requestedFormats.length > 0) {
        for (const { format, count } of requestedFormats) {
          const matchingFormat = matchingPool.filter(q => q.questionType.toLowerCase() === format);
          const picked = pickFromCandidates(matchingFormat, count);
          if (picked < count) {
            shortfallWarnings.push(
              `Requested ${count} approved '${format}' question(s), but only ${picked} eligible item(s) matched blueprint criteria.`
            );
          }
        }
      } else {
        pickFromCandidates(matchingPool, Math.min(matchingPool.length, 20));
      }

      if (selected.length === 0) {
        throw new InstanceQuestionBankError(
          'UNAPPROVED_QUESTIONS_BLOCKED',
          `No approved, eligible questions in the school question bank match blueprint "${blueprint.title}" (${blueprint.subjectReferenceId} / ${blueprint.classGradeName}). Approve questions before constructing an examination paper.`
        );
      }

      if (options.strictComposition) {
        const expectedCount = requestedFormats.reduce((sum, entry) => sum + entry.count, 0);
        const strictCheck = validateExamComposition({
          tenantId: tenant.tenantId,
          applicationInstanceId,
          subjectReferenceId: blueprint.subjectReferenceId,
          classGradeName: blueprint.classGradeName,
          term: blueprint.term,
          academicSession: options.academicSession || blueprint.academicSession || '2026/2027',
          title: options.title || blueprint.title,
          durationMinutes: options.durationMinutes || blueprint.timeAllowanceMinutes || 60,
          expectedTotalMarks: blueprint.totalMarks,
          expectedQuestionCount: expectedCount > 0 ? expectedCount : undefined,
          requiredTopicIds: blueprint.selectedTopicIds,
          requiredLearningObjectiveIds: blueprint.selectedObjectiveIds,
          requiredQuestionTypeCounts: blueprint.questionFormatsCount,
          allowAiPracticeQuestions: blueprint.allowAiPracticeQuestions,
          allowVerifiedPastQuestions: blueprint.allowVerifiedPastQuestions,
          selectedQuestionIds: selected.map(q => q.id),
          loadedQuestions: selected.map(item => ({
            id: item.id,
            tenantId: item.tenantId,
            applicationInstanceId: item.applicationInstanceId,
            subjectReferenceId: item.subjectReferenceId,
            classGradeName: item.classGradeName,
            topicReferenceId: item.topicReferenceId,
            learningObjectiveIds: item.learningObjectiveIds,
            questionType: item.questionType,
            stem: item.stem,
            options: item.options,
            correctAnswer: item.correctAnswer,
            marks: item.marks,
            difficulty: item.difficulty,
            cognitiveDemand: item.cognitiveDemand,
            sourceType: item.sourceType,
            reviewStatus: item.reviewStatus,
            archivedAt: item.archivedAt,
            copyrightStatus: item.copyrightStatus
          }))
        });

        if (!strictCheck.valid) {
          throw new InstanceQuestionBankError(
            'INELIGIBLE_QUESTIONS_BLOCKED',
            `Blueprint composition validation failed (${strictCheck.deficiencies.length} deficiency/deficiencies): ${strictCheck.deficiencies[0]?.message || 'requirements not satisfied'}`,
            {
              statusCode: 422,
              deficiencies: strictCheck.deficiencies,
              actualTotalMarks: strictCheck.actualTotalMarks,
              expectedTotalMarks: strictCheck.expectedTotalMarks,
              shortfallWarnings
            }
          );
        }
      }

      const eligibility = evaluateQuestionsEligibilityForExam(
        selected.map(q => q.id),
        selected.map(item => ({
          id: item.id,
          tenantId: item.tenantId,
          applicationInstanceId: item.applicationInstanceId,
          subjectReferenceId: item.subjectReferenceId,
          classGradeName: item.classGradeName,
          curriculumVersionId: item.curriculumVersionId,
          topicReferenceId: item.topicReferenceId,
          questionType: item.questionType,
          stem: item.stem,
          options: item.options,
          correctAnswer: item.correctAnswer,
          marks: item.marks,
          sourceType: item.sourceType,
          reviewStatus: item.reviewStatus,
          archivedAt: item.archivedAt,
          copyrightStatus: item.copyrightStatus,
          metadata: item.metadata
        })),
        {
          tenantId: tenant.tenantId,
          applicationInstanceId,
          subjectReferenceId: blueprint.subjectReferenceId,
          classGradeName: blueprint.classGradeName,
          allowAiPracticeQuestions: blueprint.allowAiPracticeQuestions,
          allowVerifiedPastQuestions: blueprint.allowVerifiedPastQuestions
        }
      );
      if (!eligibility.eligible) {
        throw new InstanceQuestionBankError(
          eligibility.errorCode || 'INELIGIBLE_QUESTIONS_BLOCKED',
          eligibility.message || 'Blueprint exam construction blocked due to ineligible questions.',
          { ineligibleQuestions: eligibility.ineligibleQuestions }
        );
      }

      const computedMarks = selected.reduce((sum, q) => sum + Number(q.marks || 0), 0);
      const totalMarks = computedMarks > 0 ? computedMarks : blueprint.totalMarks || 100;
      const durationMinutes = options.durationMinutes || blueprint.timeAllowanceMinutes || 60;
      const title = (options.title || `${blueprint.title} (${blueprint.term})`).trim().slice(0, 240);
      const examCode = (
        options.examCode ||
        `BP-${blueprint.subjectReferenceId.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`
      ).slice(0, 64);
      const instructions =
        Array.isArray(options.instructions) && options.instructions.length > 0
          ? options.instructions
          : [
              'Answer all questions clearly within the allotted time.',
              `Total marks available: ${totalMarks}. Duration: ${durationMinutes} minutes.`
            ];
      const generationHash = crypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            tenantId: tenant.tenantId,
            applicationInstanceId,
            blueprintId: blueprint.id,
            examCode,
            questionIds: selected.map(q => q.id)
          })
        )
        .digest('hex');

      const res = await client.query(
        `INSERT INTO production.instance_exam_configurations (
           tenant_id, application_instance_id, blueprint_id, exam_code, title,
           subject_reference_id, class_grade_name, term, academic_session,
           duration_minutes, total_marks, instructions, selected_question_ids,
           generation_hash, metadata, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15::jsonb,$16)
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          blueprint.id,
          examCode,
          title,
          blueprint.subjectReferenceId,
          blueprint.classGradeName,
          blueprint.term,
          options.academicSession || blueprint.academicSession || '2026/2027',
          durationMinutes,
          totalMarks,
          JSON.stringify(instructions),
          JSON.stringify(selected.map(q => q.id)),
          generationHash,
          JSON.stringify({
            constructedFromBlueprint: true,
            blueprintId: blueprint.id,
            blueprintTitle: blueprint.title,
            curriculumVersionId: blueprint.curriculumVersionId,
            shortfallWarnings
          }),
          actor
        ]
      );
      const exam = mapExamConfig(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'exam_constructed_from_blueprint', {
        applicationInstanceId,
        blueprintId: blueprint.id,
        examConfigurationId: exam.id,
        examCode: exam.examCode,
        selectedQuestionCount: selected.length,
        totalMarks,
        shortfallWarningsCount: shortfallWarnings.length
      });
      return {
        exam,
        blueprint,
        selectedQuestions: selected,
        shortfallWarnings
      };
    });
  }

  // --- Assessment Records ---
  async recordAssessmentSubmission(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: {
      examConfigurationId: string;
      studentId?: string | null;
      studentIdentifier: string;
      scoreObtained: number;
      maxScore: number;
      responses: Record<string, unknown>;
      status?: 'in_progress' | 'submitted' | 'graded' | 'verified';
    },
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceAssessmentRecord> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.assessmentsManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing assessments.manage permission for this application instance.');
    }
    if (!UUID.test(input.examConfigurationId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'A valid examConfigurationId UUID is required.');
    }
    if (input.studentId !== undefined && input.studentId !== null && input.studentId !== '' && !UUID.test(input.studentId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid studentId UUID.');
    }
    const studentIdentifier = typeof input.studentIdentifier === 'string' ? input.studentIdentifier.trim() : '';
    if (!studentIdentifier) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'studentIdentifier is required.');
    }
    if (!Number.isFinite(input.maxScore) || input.maxScore <= 0 ||
        !Number.isFinite(input.scoreObtained) || input.scoreObtained < 0 || input.scoreObtained > input.maxScore) {
      throw new InstanceQuestionBankError(
        'VALIDATION_ERROR',
        'scoreObtained must be between 0 and a positive maxScore.'
      );
    }
    const status = input.status || 'graded';
    if (!VALID_RECORD_STATUSES.includes(status)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', `Invalid assessment record status: ${String(status)}.`);
    }

    const actor = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_examiner';
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const exam = await client.query<{ id: string }>(
        `SELECT id FROM production.instance_exam_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [tenant.tenantId, applicationInstanceId, input.examConfigurationId]
      );
      if ((exam.rowCount ?? 0) === 0) {
        throw new InstanceQuestionBankError(
          'FORBIDDEN',
          `Exam configuration ${input.examConfigurationId} does not belong to this school instance.`
        );
      }
      const res = await client.query(
        `INSERT INTO production.instance_assessment_records
           (tenant_id, application_instance_id, exam_configuration_id, student_id, student_identifier,
            score_obtained, max_score, responses, graded_by, graded_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, now(), $10)
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          input.examConfigurationId,
          input.studentId || null,
          studentIdentifier,
          input.scoreObtained,
          input.maxScore,
          JSON.stringify(input.responses || {}),
          actor,
          status
        ]
      );
      const record = mapAssessmentRecord(res.rows[0]);
      await this.writeAuditEvent(client, tenant, actorPrincipal, 'assessment_record_submitted', {
        applicationInstanceId,
        assessmentRecordId: record.id,
        examConfigurationId: record.examConfigurationId,
        status: record.status
      });
      return record;
    });
  }

  async listAssessmentRecords(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    examConfigurationId?: string
  ): Promise<InstanceAssessmentRecord[]> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (examConfigurationId !== undefined && examConfigurationId !== '' && !UUID.test(examConfigurationId)) {
      throw new InstanceQuestionBankError('VALIDATION_ERROR', 'Invalid examConfigurationId filter UUID.');
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const conditions = ['tenant_id = $1', 'application_instance_id = $2'];
      const values: unknown[] = [tenant.tenantId, applicationInstanceId];
      if (examConfigurationId && UUID.test(examConfigurationId)) {
        values.push(examConfigurationId);
        conditions.push(`exam_configuration_id = $${values.length}`);
      }
      const res = await client.query(
        `SELECT * FROM production.instance_assessment_records
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC`,
        values
      );
      return res.rows.map(mapAssessmentRecord);
    });
  }

  // --- Curated Versioned Sample Examination Seed Dataset Installation ---
  async installCuratedSeedDataset(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    options: SeedDatasetInstallOptions,
    actorPrincipal?: AuthorizedPrincipal,
    customDatasetOverride?: SampleExamDatasetPackage
  ): Promise<SeedDatasetInstallResult> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }

    const pkg = customDatasetOverride || getCuratedSampleDatasetById(options.datasetId);
    if (!pkg) {
      throw new InstanceQuestionBankError('NOT_FOUND', `Curated sample examination dataset "${options.datasetId}" was not found.`);
    }
    const validation = validateSampleDatasetPackage(pkg);
    if (!validation.valid) {
      throw new InstanceQuestionBankError(
        'VALIDATION_ERROR',
        `Dataset "${pkg.datasetId}" failed schema validation.`,
        { validationErrors: validation.errors }
      );
    }

    const dryRun = Boolean(options.dryRun);
    const idempotencyKey = options.idempotencyKey?.trim() || null;
    const subjectFilter = Array.isArray(options.subjects) && options.subjects.length > 0
      ? new Set(options.subjects.map(s => s.trim().toLowerCase()))
      : null;
    const classFilter = Array.isArray(options.classGrades) && options.classGrades.length > 0
      ? new Set(options.classGrades.map(c => c.trim().toLowerCase()))
      : null;
    const typeFilter = Array.isArray(options.questionTypes) && options.questionTypes.length > 0
      ? new Set(options.questionTypes.map(t => t.trim().toLowerCase()))
      : null;
    const itemKeyFilter = Array.isArray(options.itemKeys) && options.itemKeys.length > 0
      ? new Set(options.itemKeys.map(k => k.trim()))
      : null;

    const selectedItems = pkg.items.filter(item => {
      if (subjectFilter && !subjectFilter.has(item.subjectReferenceId.trim().toLowerCase())) return false;
      if (classFilter && !classFilter.has(item.classGradeName.trim().toLowerCase())) return false;
      if (typeFilter && !typeFilter.has(item.questionType.trim().toLowerCase())) return false;
      if (itemKeyFilter && !itemKeyFilter.has(item.itemKey)) return false;
      return true;
    });

    const actor = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_admin';

    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);

      // Idempotency replay check for non-dry-run installs
      if (!dryRun && idempotencyKey) {
        const prior = await client.query<{
          id: string;
          dataset_version: string;
          inserted_count: number;
          skipped_count: number;
          updated_count: number;
          rejected_count: number;
          report_json: Record<string, unknown>;
          installed_by: string;
          installed_at: unknown;
        }>(
          `SELECT id, dataset_version, inserted_count, skipped_count, updated_count, rejected_count, report_json, installed_by, installed_at
           FROM production.instance_seed_dataset_installations
           WHERE tenant_id = $1 AND application_instance_id = $2 AND idempotency_key = $3 AND dry_run = false
           LIMIT 1`,
          [tenant.tenantId, applicationInstanceId, idempotencyKey]
        );
        if ((prior.rowCount ?? 0) > 0) {
          const row = prior.rows[0];
          const rpt = (row.report_json || {}) as Record<string, unknown>;
          return {
            installationId: row.id,
            datasetId: pkg.datasetId,
            datasetVersion: row.dataset_version,
            datasetSha256: String(rpt.datasetSha256 || validation.datasetSha256),
            dryRun: false,
            idempotentReplay: true,
            insertedCount: Number(row.inserted_count ?? 0),
            skippedCount: Number(row.skipped_count ?? 0),
            updatedCount: Number(row.updated_count ?? 0),
            rejectedCount: Number(row.rejected_count ?? 0),
            items: Array.isArray(rpt.items) ? (rpt.items as SeedDatasetItemOutcome[]) : [],
            installedQuestions: [],
            installedBy: row.installed_by,
            installedAt: toIso(row.installed_at)
          };
        }
      }

      // Load existing active school questions for idempotency & school-edit protection
      const existingRes = await client.query(
        `SELECT * FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND archived_at IS NULL`,
        [tenant.tenantId, applicationInstanceId]
      );
      const existingItems = existingRes.rows.map(mapQuestion);
      const bySeedKey = new Map<string, InstanceQuestionItem>();
      const byStemSha = new Map<string, InstanceQuestionItem>();
      for (const existing of existingItems) {
        const sKey = existing.seedItemKey || (typeof existing.metadata?.seedItemKey === 'string' ? existing.metadata.seedItemKey : null);
        const sDataset = existing.seedDatasetId || (typeof existing.metadata?.seedDatasetId === 'string' ? existing.metadata.seedDatasetId : null);
        if (sKey && sDataset === pkg.datasetId) {
          bySeedKey.set(sKey, existing);
        }
        byStemSha.set(computeCanonicalStemSha256(existing.stem), existing);
      }

      const outcomes: SeedDatasetItemOutcome[] = [];
      const installedQuestions: InstanceQuestionItem[] = [];
      let insertedCount = 0;
      let skippedCount = 0;
      let updatedCount = 0;
      let rejectedCount = 0;

      for (const item of selectedItems) {
        const stemSha = computeCanonicalStemSha256(item.stem);
        const matchedByKey = bySeedKey.get(item.itemKey);
        const matchedByStem = byStemSha.get(stemSha);

        if (matchedByKey) {
          // NEVER overwrite approved or school-edited items
          const isSchoolProtected =
            matchedByKey.reviewStatus === 'approved' ||
            Boolean(matchedByKey.schoolEditedAt) ||
            Number(matchedByKey.version || 1) > 1;
          if (isSchoolProtected) {
            skippedCount += 1;
            outcomes.push({
              itemKey: item.itemKey,
              subjectReferenceId: item.subjectReferenceId,
              classGradeName: item.classGradeName,
              questionType: item.questionType,
              action: 'skipped_protected_school_edit',
              questionId: matchedByKey.id,
              reason: 'Existing item was approved or edited by the school and is protected from seed overwrite.'
            });
            continue;
          }

          if (options.allowUpgradeUnmodified && matchedByKey.seedDatasetVersion !== pkg.datasetVersion) {
            if (!dryRun) {
              const updRes = await client.query(
                `UPDATE production.instance_question_bank_items
                 SET stem = $4,
                     options = $5::jsonb,
                     correct_answer = $6,
                     explanation = $7,
                     marking_rubric = $8::jsonb,
                     marks = $9,
                     metadata = $10::jsonb,
                     updated_at = now()
                 WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
                 RETURNING *`,
                [
                  tenant.tenantId,
                  applicationInstanceId,
                  matchedByKey.id,
                  item.stem,
                  item.options ? JSON.stringify(item.options) : null,
                  item.correctAnswer,
                  item.explanation,
                  item.markingRubric ? JSON.stringify(item.markingRubric) : null,
                  item.marks,
                  JSON.stringify({
                    ...matchedByKey.metadata,
                    seedDatasetId: pkg.datasetId,
                    seedDatasetVersion: pkg.datasetVersion,
                    seedItemKey: item.itemKey,
                    provenanceCategory: item.sourceCategory,
                    copyrightStatus: item.copyrightStatus,
                    verificationRecord: item.verificationRecord,
                    canonicalStemSha256: stemSha
                  })
                ]
              );
              if (updRes.rows[0]) {
                installedQuestions.push(mapQuestion(updRes.rows[0]));
              }
            }
            updatedCount += 1;
            outcomes.push({
              itemKey: item.itemKey,
              subjectReferenceId: item.subjectReferenceId,
              classGradeName: item.classGradeName,
              questionType: item.questionType,
              action: 'updated',
              questionId: matchedByKey.id,
              reason: `Upgraded unmodified pending item to dataset version ${pkg.datasetVersion}.`
            });
            continue;
          }

          skippedCount += 1;
          outcomes.push({
            itemKey: item.itemKey,
            subjectReferenceId: item.subjectReferenceId,
            classGradeName: item.classGradeName,
            questionType: item.questionType,
            action: 'skipped_duplicate',
            questionId: matchedByKey.id,
            reason: 'Item key is already installed in this school question bank.'
          });
          continue;
        }

        if (matchedByStem) {
          skippedCount += 1;
          outcomes.push({
            itemKey: item.itemKey,
            subjectReferenceId: item.subjectReferenceId,
            classGradeName: item.classGradeName,
            questionType: item.questionType,
            action: 'skipped_duplicate',
            questionId: matchedByStem.id,
            reason: 'Identical question stem already exists in this school question bank.'
          });
          continue;
        }

        if (item.copyrightStatus === 'restricted') {
          rejectedCount += 1;
          outcomes.push({
            itemKey: item.itemKey,
            subjectReferenceId: item.subjectReferenceId,
            classGradeName: item.classGradeName,
            questionType: item.questionType,
            action: 'rejected',
            reason: 'Item has restricted copyright status.'
          });
          continue;
        }

        const mappedSourceType = mapProvenanceCategoryToSourceType(
          item.sourceCategory,
          Boolean(item.verificationRecord?.verified),
          item.copyrightStatus
        );

        let insertedId: string | undefined;
        if (!dryRun) {
          const ins = await client.query(
            `INSERT INTO production.instance_question_bank_items
               (tenant_id, application_instance_id, category_id, subject_reference_id, class_grade_name,
                curriculum_version_id, topic_reference_id, learning_objective_ids, question_type, stem,
                options, correct_answer, explanation, marking_rubric, marks, difficulty, cognitive_demand,
                source_type, source_reference, creation_method, review_status, metadata, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23)
             RETURNING *`,
            [
              tenant.tenantId,
              applicationInstanceId,
              null,
              item.subjectReferenceId,
              item.classGradeName,
              item.curriculumVersionId,
              item.topicReferenceId,
              JSON.stringify(item.learningObjectives || []),
              item.questionType,
              item.stem,
              item.options ? JSON.stringify(item.options) : null,
              item.correctAnswer,
              item.explanation,
              item.markingRubric ? JSON.stringify(item.markingRubric) : null,
              item.marks,
              item.difficulty,
              item.cognitiveDemand,
              mappedSourceType,
              item.sourceReference,
              'imported',
              'pending_review',
              JSON.stringify({
                seedDatasetId: pkg.datasetId,
                seedDatasetVersion: pkg.datasetVersion,
                seedItemKey: item.itemKey,
                examType: item.examType,
                academicSession: item.academicSession,
                topicTitle: item.topicTitle,
                subtopic: item.subtopic || null,
                recommendedDurationMinutes: item.recommendedDurationMinutes,
                provenanceCategory: item.sourceCategory,
                copyrightStatus: item.copyrightStatus,
                verificationRecord: item.verificationRecord,
                canonicalStemSha256: stemSha
              }),
              actor
            ]
          );
          const created = mapQuestion(ins.rows[0]);
          insertedId = created.id;
          installedQuestions.push(created);
          bySeedKey.set(item.itemKey, created);
          byStemSha.set(stemSha, created);
        }

        insertedCount += 1;
        outcomes.push({
          itemKey: item.itemKey,
          subjectReferenceId: item.subjectReferenceId,
          classGradeName: item.classGradeName,
          questionType: item.questionType,
          action: 'inserted',
          questionId: insertedId
        });
      }

      const installationId = crypto.randomUUID();
      const installedAt = new Date().toISOString();
      const reportPayload = {
        datasetId: pkg.datasetId,
        datasetVersion: pkg.datasetVersion,
        datasetSha256: validation.datasetSha256,
        items: outcomes
      };

      await client.query(
        `INSERT INTO production.instance_seed_dataset_installations
           (id, tenant_id, application_instance_id, dataset_id, dataset_version, idempotency_key,
            dry_run, selected_subjects, selected_classes, inserted_count, skipped_count,
            updated_count, rejected_count, report_json, installed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14::jsonb, $15)`,
        [
          installationId,
          tenant.tenantId,
          applicationInstanceId,
          pkg.datasetId,
          pkg.datasetVersion,
          idempotencyKey,
          dryRun,
          JSON.stringify(options.subjects || []),
          JSON.stringify(options.classGrades || []),
          insertedCount,
          skippedCount,
          updatedCount,
          rejectedCount,
          JSON.stringify(reportPayload),
          actor
        ]
      );

      await this.writeAuditEvent(
        client,
        tenant,
        actorPrincipal,
        dryRun ? 'question_bank_seed_dataset_dry_run' : 'question_bank_seed_dataset_installed',
        {
          applicationInstanceId,
          installationId,
          datasetId: pkg.datasetId,
          datasetVersion: pkg.datasetVersion,
          datasetSha256: validation.datasetSha256,
          dryRun,
          insertedCount,
          skippedCount,
          updatedCount,
          rejectedCount
        }
      );

      return {
        installationId,
        datasetId: pkg.datasetId,
        datasetVersion: pkg.datasetVersion,
        datasetSha256: validation.datasetSha256,
        dryRun,
        idempotentReplay: false,
        insertedCount,
        skippedCount,
        updatedCount,
        rejectedCount,
        items: outcomes,
        installedQuestions,
        installedBy: actor,
        installedAt
      };
    });
  }

  // --- Production-Grade Bulk Sample-Paper Import (Preview + Transactional Commit) ---
  async previewBulkQuestionImport(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    request: BulkImportParseRequest,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<BulkImportPreviewResult> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }

    const existingQuestions = await withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query<{
        id: string;
        stem: string;
        subject_reference_id: string;
        class_grade_name: string;
      }>(
        `SELECT id, stem, subject_reference_id, class_grade_name
         FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND archived_at IS NULL`,
        [tenant.tenantId, applicationInstanceId]
      );
      return res.rows.map(r => ({
        id: r.id,
        stem: r.stem,
        subjectReferenceId: r.subject_reference_id,
        classGradeName: r.class_grade_name
      }));
    });

    try {
      return parseAndValidateBulkImport(request, existingQuestions);
    } catch (err) {
      if (err instanceof BulkImportParseError) {
        throw new InstanceQuestionBankError('VALIDATION_ERROR', err.message, {
          parseErrorCode: err.code,
          statusCode: err.statusCode
        });
      }
      throw err;
    }
  }

  async commitBulkQuestionImport(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    options: BulkImportCommitOptions,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<BulkImportCommitResult> {
    this.assertValidScope(tenant, applicationInstanceId);
    if (actorPrincipal && !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)) {
      throw new InstanceQuestionBankError('FORBIDDEN', 'Missing question_bank.manage permission for this application instance.');
    }

    const mode = options.mode === 'partial_verified' ? 'partial_verified' : 'atomic';
    const idempotencyKey = options.idempotencyKey?.trim() || null;
    const actor = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_importer';

    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);

      // Idempotent retry check
      if (idempotencyKey) {
        const prior = await client.query<{
          id: string;
          source_format: 'csv' | 'xlsx' | 'json';
          file_name: string;
          file_sha256: string;
          file_size_bytes: number;
          import_mode: 'atomic' | 'partial_verified';
          total_rows: number;
          valid_rows: number;
          inserted_rows: number;
          skipped_duplicate_rows: number;
          rejected_rows: number;
          report_json: Record<string, unknown>;
          committed_by: string | null;
          committed_at: unknown;
        }>(
          `SELECT id, source_format, file_name, file_sha256, file_size_bytes, import_mode,
                  total_rows, valid_rows, inserted_rows, skipped_duplicate_rows, rejected_rows,
                  report_json, committed_by, committed_at
           FROM production.instance_question_import_batches
           WHERE tenant_id = $1 AND application_instance_id = $2 AND idempotency_key = $3 AND status = 'committed'
           LIMIT 1`,
          [tenant.tenantId, applicationInstanceId, idempotencyKey]
        );
        if ((prior.rowCount ?? 0) > 0) {
          const row = prior.rows[0];
          const rpt = (row.report_json || {}) as Record<string, unknown>;
          return {
            batchId: row.id,
            idempotencyKey,
            idempotentReplay: true,
            format: row.source_format,
            fileName: row.file_name,
            fileSha256: row.file_sha256,
            fileSizeBytes: Number(row.file_size_bytes ?? 0),
            mode: row.import_mode,
            status: 'committed',
            totalRows: Number(row.total_rows ?? 0),
            validRows: Number(row.valid_rows ?? 0),
            insertedRows: Number(row.inserted_rows ?? 0),
            skippedDuplicateRows: Number(row.skipped_duplicate_rows ?? 0),
            rejectedRows: Number(row.rejected_rows ?? 0),
            formulaSanitizationsCount: Number(rpt.formulaSanitizationsCount ?? 0),
            insertedQuestions: [],
            rowReport: Array.isArray(rpt.rowReport)
              ? (rpt.rowReport as BulkImportCommitResult['rowReport'])
              : [],
            committedBy: row.committed_by || actor,
            committedAt: toIso(row.committed_at)
          };
        }
      }

      const existingRes = await client.query<{
        id: string;
        stem: string;
        subject_reference_id: string;
        class_grade_name: string;
      }>(
        `SELECT id, stem, subject_reference_id, class_grade_name
         FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND archived_at IS NULL`,
        [tenant.tenantId, applicationInstanceId]
      );

      let preview: BulkImportPreviewResult;
      try {
        preview = parseAndValidateBulkImport(
          {
            format: options.format,
            fileName: options.fileName,
            content: options.content,
            contentBase64: options.contentBase64,
            items: options.items,
            fieldMapping: options.fieldMapping,
            defaultSubjectReferenceId: options.defaultSubjectReferenceId,
            defaultClassGradeName: options.defaultClassGradeName,
            defaultCurriculumVersionId: options.defaultCurriculumVersionId
          },
          existingRes.rows.map(r => ({
            id: r.id,
            stem: r.stem,
            subjectReferenceId: r.subject_reference_id,
            classGradeName: r.class_grade_name
          }))
        );
      } catch (err) {
        if (err instanceof BulkImportParseError) {
          throw new InstanceQuestionBankError('VALIDATION_ERROR', err.message, {
            parseErrorCode: err.code,
            statusCode: err.statusCode
          });
        }
        throw err;
      }

      // Enforce teacher subject assignment scope on every valid row before persisting anything
      for (const row of preview.rows) {
        if (row.status === 'valid' && row.normalizedItem) {
          await this.assertTeacherAssignmentScope(
            client,
            tenant,
            applicationInstanceId,
            actorPrincipal,
            PERMISSIONS.questionBankManage,
            row.normalizedItem.subjectReferenceId,
            row.normalizedItem.classGradeName
          );
        }
      }

      // In atomic mode, reject entire batch (rollback transaction — zero rows persisted) if ANY row failed validation
      if (mode === 'atomic' && preview.rejectedRows > 0) {
        throw new InstanceQuestionBankError(
          'VALIDATION_ERROR',
          `Bulk import aborted atomically: ${preview.rejectedRows} row(s) failed validation. Zero questions were persisted.`,
          {
            atomicRollback: true,
            totalRows: preview.totalRows,
            validRows: preview.validRows,
            duplicateRows: preview.duplicateRows,
            rejectedRows: preview.rejectedRows,
            rowErrors: preview.rows
              .filter(r => r.status === 'rejected')
              .map(r => ({ rowNumber: r.rowNumber, errors: r.errors }))
          }
        );
      }

      const batchId = crypto.randomUUID();
      const insertedQuestions: InstanceQuestionItem[] = [];
      const rowReport: BulkImportCommitResult['rowReport'] = [];

      for (const row of preview.rows) {
        if (row.status === 'valid' && row.normalizedItem) {
          const item = row.normalizedItem;
          const ins = await client.query(
            `INSERT INTO production.instance_question_bank_items
               (tenant_id, application_instance_id, category_id, subject_reference_id, class_grade_name,
                curriculum_version_id, topic_reference_id, learning_objective_ids, question_type, stem,
                options, correct_answer, explanation, marking_rubric, marks, difficulty, cognitive_demand,
                source_type, source_reference, creation_method, review_status, metadata, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23)
             RETURNING *`,
            [
              tenant.tenantId,
              applicationInstanceId,
              null,
              item.subjectReferenceId,
              item.classGradeName,
              item.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024',
              item.topicReferenceId || 'general',
              JSON.stringify(item.learningObjectiveIds || []),
              item.questionType,
              item.stem,
              item.options ? JSON.stringify(item.options) : null,
              item.correctAnswer,
              item.explanation || '',
              item.markingRubric ? JSON.stringify(item.markingRubric) : null,
              item.marks ?? 2,
              item.difficulty || 'Medium',
              item.cognitiveDemand || 'Applying',
              item.sourceType || 'imported_unverified',
              item.sourceReference || null,
              'imported',
              'pending_review', // NON-BYPASSABLE: imported items ALWAYS enter pending_review
              JSON.stringify({
                ...(item.metadata || {}),
                importBatchId: batchId,
                provenanceCategory: item.provenanceCategory,
                copyrightStatus: item.copyrightStatus,
                canonicalStemSha256: item.canonicalStemSha256
              }),
              actor
            ]
          );
          const created = mapQuestion(ins.rows[0]);
          insertedQuestions.push(created);
          rowReport.push({
            rowNumber: row.rowNumber,
            status: 'inserted',
            questionId: created.id,
            errors: [],
            warnings: row.warnings
          });
        } else {
          rowReport.push({
            rowNumber: row.rowNumber,
            status: row.status === 'duplicate' ? 'duplicate' : 'rejected',
            errors: row.errors,
            warnings: row.warnings
          });
        }
      }

      const committedAt = new Date().toISOString();
      await client.query(
        `INSERT INTO production.instance_question_import_batches
           (id, tenant_id, application_instance_id, idempotency_key, source_format, file_name,
            file_sha256, file_size_bytes, import_mode, status, total_rows, valid_rows,
            inserted_rows, skipped_duplicate_rows, rejected_rows, report_json, uploaded_by, committed_by, committed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'committed', $10, $11, $12, $13, $14, $15::jsonb, $16, $16, now())`,
        [
          batchId,
          tenant.tenantId,
          applicationInstanceId,
          idempotencyKey,
          preview.format,
          preview.fileName,
          preview.fileSha256,
          preview.fileSizeBytes,
          mode,
          preview.totalRows,
          preview.validRows,
          insertedQuestions.length,
          preview.duplicateRows,
          preview.rejectedRows,
          JSON.stringify({
            formulaSanitizationsCount: preview.formulaSanitizationsCount,
            rowReport
          }),
          actor
        ]
      );

      await this.writeAuditEvent(client, tenant, actorPrincipal, 'question_bank_bulk_import_committed', {
        applicationInstanceId,
        batchId,
        format: preview.format,
        fileName: preview.fileName,
        fileSha256: preview.fileSha256,
        mode,
        totalRows: preview.totalRows,
        insertedRows: insertedQuestions.length,
        skippedDuplicateRows: preview.duplicateRows,
        rejectedRows: preview.rejectedRows,
        formulaSanitizationsCount: preview.formulaSanitizationsCount
      });

      return {
        batchId,
        idempotencyKey,
        idempotentReplay: false,
        format: preview.format,
        fileName: preview.fileName,
        fileSha256: preview.fileSha256,
        fileSizeBytes: preview.fileSizeBytes,
        mode,
        status: 'committed',
        totalRows: preview.totalRows,
        validRows: preview.validRows,
        insertedRows: insertedQuestions.length,
        skippedDuplicateRows: preview.duplicateRows,
        rejectedRows: preview.rejectedRows,
        formulaSanitizationsCount: preview.formulaSanitizationsCount,
        insertedQuestions,
        rowReport,
        committedBy: actor,
        committedAt
      };
    });
  }

  async listBulkImportBatches(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    limit = 30
  ): Promise<Array<Record<string, unknown>>> {
    this.assertValidScope(tenant, applicationInstanceId);
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT id, idempotency_key, source_format, file_name, file_sha256, file_size_bytes,
                import_mode, status, total_rows, valid_rows, inserted_rows, skipped_duplicate_rows,
                rejected_rows, uploaded_by, committed_by, created_at, committed_at
         FROM production.instance_question_import_batches
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at DESC
         LIMIT $3`,
        [tenant.tenantId, applicationInstanceId, Math.max(1, Math.min(100, limit))]
      );
      return res.rows.map(r => ({
        batchId: r.id,
        idempotencyKey: r.idempotency_key,
        format: r.source_format,
        fileName: r.file_name,
        fileSha256: r.file_sha256,
        fileSizeBytes: Number(r.file_size_bytes ?? 0),
        mode: r.import_mode,
        status: r.status,
        totalRows: Number(r.total_rows ?? 0),
        validRows: Number(r.valid_rows ?? 0),
        insertedRows: Number(r.inserted_rows ?? 0),
        skippedDuplicateRows: Number(r.skipped_duplicate_rows ?? 0),
        rejectedRows: Number(r.rejected_rows ?? 0),
        uploadedBy: r.uploaded_by,
        committedBy: r.committed_by,
        createdAt: toIso(r.created_at),
        committedAt: r.committed_at ? toIso(r.committed_at) : null
      }));
    });
  }

  async listSeedDatasetInstallations(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    limit = 30
  ): Promise<Array<Record<string, unknown>>> {
    this.assertValidScope(tenant, applicationInstanceId);
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT id, dataset_id, dataset_version, idempotency_key, dry_run,
                selected_subjects, selected_classes, inserted_count, skipped_count,
                updated_count, rejected_count, installed_by, installed_at
         FROM production.instance_seed_dataset_installations
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY installed_at DESC
         LIMIT $3`,
        [tenant.tenantId, applicationInstanceId, Math.max(1, Math.min(100, limit))]
      );
      return res.rows.map(r => ({
        installationId: r.id,
        datasetId: r.dataset_id,
        datasetVersion: r.dataset_version,
        idempotencyKey: r.idempotency_key,
        dryRun: Boolean(r.dry_run),
        selectedSubjects: r.selected_subjects || [],
        selectedClasses: r.selected_classes || [],
        insertedCount: Number(r.inserted_count ?? 0),
        skippedCount: Number(r.skipped_count ?? 0),
        updatedCount: Number(r.updated_count ?? 0),
        rejectedCount: Number(r.rejected_count ?? 0),
        installedBy: r.installed_by,
        installedAt: toIso(r.installed_at)
      }));
    });
  }
}
