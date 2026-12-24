import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { assertAuthorized } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import type { CurriculumRetrievalPort } from '../curriculum/centralCurriculumAdapters';
import {
  educationLevelForClass,
  normalizeClassGrade
} from '../curriculum/acquisition/curriculumAcquisitionTypes';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type LessonPlanApprovalStatus = 'draft' | 'submitted' | 'approved' | 'rejected';

export interface LessonPlanAttachment {
  storageObjectId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface LessonPlanRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  assignmentId: string;
  schoolId: string;
  academicSession: string;
  term: string;
  classId: string;
  classGradeName: string;
  section: string;
  subjectId: string;
  curriculumVersionId: string;
  topicId: string | null;
  topicTitle: string;
  objectiveIds: string[];
  title: string;
  noteContent: Record<string, unknown>;
  attachments: LessonPlanAttachment[];
  generationSource: 'teacher_authored' | 'ai_gateway' | 'imported';
  aiGatewayRequestId: string | null;
  approvalStatus: LessonPlanApprovalStatus;
  currentVersion: number;
  allowSelfApproval: boolean;
  submittedAt: string | null;
  submittedByUserId: string | null;
  approvedAt: string | null;
  approvedByUserId: string | null;
  rejectedAt: string | null;
  rejectedByUserId: string | null;
  rejectionReason: string | null;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface LessonPlanVersionRecord {
  id: string;
  lessonPlanId: string;
  versionNumber: number;
  title: string;
  topicTitle: string;
  objectiveIds: string[];
  noteContent: Record<string, unknown>;
  attachments: LessonPlanAttachment[];
  changeSummary: string | null;
  editedByUserId: string;
  createdAt: string;
}

export interface LessonPlanReviewEventRecord {
  id: string;
  lessonPlanId: string;
  versionNumber: number;
  action: 'created' | 'edited' | 'submitted' | 'approved' | 'rejected' | 'resubmitted';
  fromStatus: string | null;
  toStatus: string;
  actorUserId: string;
  actorRole: string;
  reason: string | null;
  notificationDispatchId: string | null;
  createdAt: string;
}

export interface LessonPlanNotificationHook {
  notify(event: {
    tenantId: string;
    applicationInstanceId: string;
    lessonPlanId: string;
    action: 'submitted' | 'resubmitted' | 'approved' | 'rejected';
    actorUserId: string;
    targetUserId: string;
    title: string;
    reason?: string | null;
  }): Promise<string | null>;
}

export class LessonPlanningError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_ERROR'
      | 'NOT_FOUND'
      | 'FORBIDDEN'
      | 'INVALID_STATE'
      | 'SELF_APPROVAL_BLOCKED'
      | 'CURRICULUM_UNAVAILABLE_BLOCKED',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'LessonPlanningError';
  }
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return value ? String(value) : '';
}

function toNullableIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

function parseJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function sanitizeAttachments(raw: unknown): LessonPlanAttachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new LessonPlanningError('VALIDATION_ERROR', 'attachments must be an array.', 400);
  }
  if (raw.length > 10) {
    throw new LessonPlanningError('VALIDATION_ERROR', 'A lesson plan may include at most 10 attachments.', 400);
  }
  return raw.map(item => {
    if (!item || typeof item !== 'object') {
      throw new LessonPlanningError('VALIDATION_ERROR', 'Each attachment must be an object.', 400);
    }
    const obj = item as Record<string, unknown>;
    const storageObjectId = typeof obj.storageObjectId === 'string' ? obj.storageObjectId.trim() : '';
    const fileName = typeof obj.fileName === 'string' ? obj.fileName.trim() : '';
    const mimeType = typeof obj.mimeType === 'string' ? obj.mimeType.trim() : '';
    const sizeBytes = Number(obj.sizeBytes ?? 0);
    if (!storageObjectId || storageObjectId.length > 160 || !fileName || fileName.length > 200 || !mimeType) {
      throw new LessonPlanningError(
        'VALIDATION_ERROR',
        'Attachment requires valid school-scoped storageObjectId, fileName, and mimeType.',
        400
      );
    }
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > 50 * 1024 * 1024) {
      throw new LessonPlanningError('VALIDATION_ERROR', 'Attachment sizeBytes must be between 1 and 52428800.', 400);
    }
    return { storageObjectId, fileName, mimeType, sizeBytes };
  });
}

function mapLessonPlan(row: Record<string, unknown>): LessonPlanRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    assignmentId: String(row.assignment_id),
    schoolId: String(row.school_id),
    academicSession: String(row.academic_session),
    term: String(row.term),
    classId: String(row.class_id),
    classGradeName: String(row.class_grade_name),
    section: String(row.section || ''),
    subjectId: String(row.subject_id),
    curriculumVersionId: String(row.curriculum_version_id || 'NERDC-2024'),
    topicId: row.topic_id ? String(row.topic_id) : null,
    topicTitle: String(row.topic_title),
    objectiveIds: parseJsonArray<string>(row.objective_ids),
    title: String(row.title),
    noteContent: parseJsonObject(row.note_content),
    attachments: parseJsonArray<LessonPlanAttachment>(row.attachments),
    generationSource: (row.generation_source || 'teacher_authored') as LessonPlanRecord['generationSource'],
    aiGatewayRequestId: row.ai_gateway_request_id ? String(row.ai_gateway_request_id) : null,
    approvalStatus: (row.approval_status || 'draft') as LessonPlanApprovalStatus,
    currentVersion: Number(row.current_version ?? 1),
    allowSelfApproval: Boolean(row.allow_self_approval),
    submittedAt: toNullableIso(row.submitted_at),
    submittedByUserId: row.submitted_by_user_id ? String(row.submitted_by_user_id) : null,
    approvedAt: toNullableIso(row.approved_at),
    approvedByUserId: row.approved_by_user_id ? String(row.approved_by_user_id) : null,
    rejectedAt: toNullableIso(row.rejected_at),
    rejectedByUserId: row.rejected_by_user_id ? String(row.rejected_by_user_id) : null,
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    createdByUserId: String(row.created_by_user_id),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapVersion(row: Record<string, unknown>): LessonPlanVersionRecord {
  return {
    id: String(row.id),
    lessonPlanId: String(row.lesson_plan_id),
    versionNumber: Number(row.version_number),
    title: String(row.title),
    topicTitle: String(row.topic_title),
    objectiveIds: parseJsonArray<string>(row.objective_ids),
    noteContent: parseJsonObject(row.note_content),
    attachments: parseJsonArray<LessonPlanAttachment>(row.attachments),
    changeSummary: row.change_summary ? String(row.change_summary) : null,
    editedByUserId: String(row.edited_by_user_id),
    createdAt: toIso(row.created_at)
  };
}

function mapReviewEvent(row: Record<string, unknown>): LessonPlanReviewEventRecord {
  return {
    id: String(row.id),
    lessonPlanId: String(row.lesson_plan_id),
    versionNumber: Number(row.version_number),
    action: row.action as LessonPlanReviewEventRecord['action'],
    fromStatus: row.from_status ? String(row.from_status) : null,
    toStatus: String(row.to_status),
    actorUserId: String(row.actor_user_id),
    actorRole: String(row.actor_role),
    reason: row.reason ? String(row.reason) : null,
    notificationDispatchId: row.notification_dispatch_id ? String(row.notification_dispatch_id) : null,
    createdAt: toIso(row.created_at)
  };
}

const REVIEWER_ROLES = new Set([
  'tenant_admin',
  'proprietor',
  'principal',
  'principal_administrator',
  'vice_principal_academic',
  'department_head',
  'academic_coordinator'
]);

const SELF_APPROVAL_OVERRIDE_ROLES = new Set(['tenant_admin', 'principal', 'principal_administrator']);

/**
 * Independent Lesson Planning and Approval service (Feature 6).
 * Operates completely independently from Teacher Delivery Tracking (Feature 7),
 * while sharing the tenant-isolated lesson_note_records foundation and adding
 * immutable version snapshots, formal submit/approve/reject/resubmit workflow,
 * self-approval protection, and optional messaging notification hooks.
 */
export class LessonPlanningService {
  constructor(
    private readonly pool: DatabasePool,
    private readonly notificationHook?: LessonPlanNotificationHook,
    private readonly curriculumPort?: CurriculumRetrievalPort
  ) {}

  private assertScope(tenant: VerifiedTenantPrincipal, applicationInstanceId: string): void {
    if (!UUID_RE.test(tenant.tenantId)) {
      throw new LessonPlanningError('FORBIDDEN', 'Valid tenant context is required.', 403);
    }
    if (!UUID_RE.test(applicationInstanceId)) {
      throw new LessonPlanningError('VALIDATION_ERROR', 'Valid applicationInstanceId UUID is required.', 400);
    }
  }

  private isReviewer(actor: AuthorizedPrincipal): boolean {
    return actor.roles.some(r => REVIEWER_ROLES.has(r)) ||
      actor.hasPermission(PERMISSIONS.lessonPlansApprove) ||
      actor.hasPermission(PERMISSIONS.lessonPlansReview);
  }

  private async recordVersion(
    client: DatabaseClient,
    plan: LessonPlanRecord,
    editedByUserId: string,
    changeSummary: string
  ): Promise<void> {
    await client.query(
      `INSERT INTO production.lesson_plan_versions (
         tenant_id, application_instance_id, lesson_plan_id, version_number,
         title, topic_title, objective_ids, note_content, attachments,
         change_summary, edited_by_user_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11)`,
      [
        plan.tenantId,
        plan.applicationInstanceId,
        plan.id,
        plan.currentVersion,
        plan.title,
        plan.topicTitle,
        JSON.stringify(plan.objectiveIds),
        JSON.stringify(plan.noteContent),
        JSON.stringify(plan.attachments),
        changeSummary,
        editedByUserId
      ]
    );
  }

  private async recordReviewEvent(
    client: DatabaseClient,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      lessonPlanId: string;
      versionNumber: number;
      action: LessonPlanReviewEventRecord['action'];
      fromStatus: string | null;
      toStatus: string;
      actorUserId: string;
      actorRole: string;
      reason?: string | null;
      notificationDispatchId?: string | null;
    }
  ): Promise<void> {
    await client.query(
      `INSERT INTO production.lesson_plan_review_events (
         tenant_id, application_instance_id, lesson_plan_id, version_number,
         action, from_status, to_status, actor_user_id, actor_role, reason, notification_dispatch_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        params.tenantId,
        params.applicationInstanceId,
        params.lessonPlanId,
        params.versionNumber,
        params.action,
        params.fromStatus,
        params.toStatus,
        params.actorUserId,
        params.actorRole,
        params.reason ?? null,
        params.notificationDispatchId ?? null
      ]
    );
  }

  async createLessonPlan(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      assignmentId: string;
      schoolId: string;
      academicSession: string;
      term: string;
      classId: string;
      classGradeName: string;
      section?: string;
      subjectId: string;
      curriculumVersionId?: string;
      topicId?: string | null;
      topicTitle: string;
      objectiveIds?: string[];
      title: string;
      noteContent: Record<string, unknown>;
      attachments?: LessonPlanAttachment[];
      generationSource?: 'teacher_authored' | 'ai_gateway' | 'imported';
      aiGatewayRequestId?: string | null;
      allowSelfApproval?: boolean;
      strictCurriculumValidation?: boolean;
    }
  ): Promise<LessonPlanRecord> {
    assertAuthorized(actor, PERMISSIONS.lessonPlansManage);
    this.assertScope(actor.tenant, applicationInstanceId);

    const title = (input.title || '').trim();
    const topicTitle = (input.topicTitle || '').trim();
    if (!title || title.length > 200) {
      throw new LessonPlanningError('VALIDATION_ERROR', 'Lesson plan title is required (max 200 chars).', 400);
    }
    if (!topicTitle || topicTitle.length > 240) {
      throw new LessonPlanningError('VALIDATION_ERROR', 'Topic title is required (max 240 chars).', 400);
    }
    if (!UUID_RE.test(input.assignmentId) || !UUID_RE.test(input.schoolId) || !UUID_RE.test(input.classId)) {
      throw new LessonPlanningError('VALIDATION_ERROR', 'Valid assignmentId, schoolId, and classId UUIDs are required.', 400);
    }
    const attachments = sanitizeAttachments(input.attachments);
    const allowSelfApproval = Boolean(input.allowSelfApproval) && actor.roles.some(r => SELF_APPROVAL_OVERRIDE_ROLES.has(r));

    const normalizedGrade = normalizeClassGrade(input.classGradeName) ?? input.classGradeName.trim();
    const defaultVersionId =
      normalizeClassGrade(normalizedGrade) && educationLevelForClass(normalizeClassGrade(normalizedGrade)!) === 'sss'
        ? 'NERDC-SSEC-2024'
        : 'NERDC-9YEAR-BASIC-2024';

    let resolvedCurriculumVersionId = (input.curriculumVersionId || '').trim() || defaultVersionId;
    if (this.curriculumPort && input.strictCurriculumValidation !== false) {
      try {
        const verified = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
          actor.tenant,
          input.subjectId.trim(),
          {
            ...(input.curriculumVersionId ? { versionId: input.curriculumVersionId.trim() } : {}),
            classGrade: normalizedGrade
          }
        );
        resolvedCurriculumVersionId = verified.subject.curriculumVersionId;
      } catch (err: unknown) {
        throw new LessonPlanningError(
          'CURRICULUM_UNAVAILABLE_BLOCKED',
          `Lesson plan blocked because approved published curriculum is unavailable for subject '${input.subjectId}' and class '${normalizedGrade}': ${err instanceof Error ? err.message : String(err)}`,
          422
        );
      }
    }

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.lesson_note_records (
           tenant_id, application_instance_id, assignment_id, school_id,
           academic_session, term, class_id, class_grade_name, section,
           subject_id, curriculum_version_id, topic_id, topic_title,
           objective_ids, title, note_content, generation_source,
           ai_gateway_request_id, counts_as_taught, created_by_user_id,
           approval_status, current_version, attachments, allow_self_approval
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14::jsonb, $15, $16::jsonb, $17,
           $18, false, $19, 'draft', 1, $20::jsonb, $21
         )
         RETURNING *`,
        [
          actor.tenantId,
          applicationInstanceId,
          input.assignmentId,
          input.schoolId,
          input.academicSession.trim(),
          input.term.trim(),
          input.classId,
          normalizedGrade,
          (input.section || '').trim(),
          input.subjectId.trim(),
          resolvedCurriculumVersionId,
          input.topicId && UUID_RE.test(input.topicId) ? input.topicId : null,
          topicTitle,
          JSON.stringify(input.objectiveIds ?? []),
          title,
          JSON.stringify(input.noteContent ?? {}),
          input.generationSource || 'teacher_authored',
          input.aiGatewayRequestId && UUID_RE.test(input.aiGatewayRequestId) ? input.aiGatewayRequestId : null,
          actor.userId,
          JSON.stringify(attachments),
          allowSelfApproval
        ]
      );
      const plan = mapLessonPlan(inserted.rows[0]);
      await this.recordVersion(client, plan, actor.userId, 'Initial draft created');
      await this.recordReviewEvent(client, {
        tenantId: plan.tenantId,
        applicationInstanceId,
        lessonPlanId: plan.id,
        versionNumber: 1,
        action: 'created',
        fromStatus: null,
        toStatus: 'draft',
        actorUserId: actor.userId,
        actorRole: actor.roles[0] || 'teacher',
        reason: 'Lesson plan draft created'
      });
      return plan;
    });
  }

  async listLessonPlans(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    filter: {
      approvalStatus?: LessonPlanApprovalStatus;
      subjectId?: string;
      classId?: string;
      academicSession?: string;
      term?: string;
    } = {}
  ): Promise<LessonPlanRecord[]> {
    assertAuthorized(actor, PERMISSIONS.lessonPlansRead);
    this.assertScope(actor.tenant, applicationInstanceId);
    const reviewer = this.isReviewer(actor);

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const conditions = ['tenant_id = $1', 'application_instance_id = $2'];
      const values: unknown[] = [actor.tenantId, applicationInstanceId];

      if (!reviewer) {
        values.push(actor.userId);
        conditions.push(`created_by_user_id = $${values.length}`);
      }
      if (filter.approvalStatus) {
        values.push(filter.approvalStatus);
        conditions.push(`approval_status = $${values.length}`);
      }
      if (filter.subjectId) {
        values.push(filter.subjectId);
        conditions.push(`subject_id = $${values.length}`);
      }
      if (filter.classId) {
        values.push(filter.classId);
        conditions.push(`class_id = $${values.length}`);
      }
      if (filter.academicSession) {
        values.push(filter.academicSession);
        conditions.push(`academic_session = $${values.length}`);
      }
      if (filter.term) {
        values.push(filter.term);
        conditions.push(`term = $${values.length}`);
      }

      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.lesson_note_records
         WHERE ${conditions.join(' AND ')}
         ORDER BY updated_at DESC`,
        values
      );
      return res.rows.map(mapLessonPlan);
    });
  }

  async getLessonPlanWithHistory(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    lessonPlanId: string
  ): Promise<{
    lessonPlan: LessonPlanRecord;
    versions: LessonPlanVersionRecord[];
    reviews: LessonPlanReviewEventRecord[];
  }> {
    assertAuthorized(actor, PERMISSIONS.lessonPlansRead);
    this.assertScope(actor.tenant, applicationInstanceId);
    if (!UUID_RE.test(lessonPlanId)) {
      throw new LessonPlanningError('NOT_FOUND', 'Lesson plan not found.', 404);
    }

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.lesson_note_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [actor.tenantId, applicationInstanceId, lessonPlanId]
      );
      if (!res.rows[0]) {
        throw new LessonPlanningError('NOT_FOUND', 'Lesson plan not found.', 404);
      }
      const plan = mapLessonPlan(res.rows[0]);
      if (!this.isReviewer(actor) && plan.createdByUserId !== actor.userId) {
        throw new LessonPlanningError('FORBIDDEN', 'You may only inspect your own lesson plans.', 403);
      }
      const [versionsRes, reviewsRes] = await Promise.all([
        client.query<Record<string, unknown>>(
          `SELECT * FROM production.lesson_plan_versions
           WHERE tenant_id = $1 AND application_instance_id = $2 AND lesson_plan_id = $3
           ORDER BY version_number DESC`,
          [actor.tenantId, applicationInstanceId, lessonPlanId]
        ),
        client.query<Record<string, unknown>>(
          `SELECT * FROM production.lesson_plan_review_events
           WHERE tenant_id = $1 AND application_instance_id = $2 AND lesson_plan_id = $3
           ORDER BY created_at DESC`,
          [actor.tenantId, applicationInstanceId, lessonPlanId]
        )
      ]);
      return {
        lessonPlan: plan,
        versions: versionsRes.rows.map(mapVersion),
        reviews: reviewsRes.rows.map(mapReviewEvent)
      };
    });
  }

  async updateLessonPlan(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    lessonPlanId: string,
    input: {
      title?: string;
      topicTitle?: string;
      objectiveIds?: string[];
      noteContent?: Record<string, unknown>;
      attachments?: LessonPlanAttachment[];
      changeSummary?: string;
    }
  ): Promise<LessonPlanRecord> {
    assertAuthorized(actor, PERMISSIONS.lessonPlansManage);
    this.assertScope(actor.tenant, applicationInstanceId);
    if (!UUID_RE.test(lessonPlanId)) {
      throw new LessonPlanningError('NOT_FOUND', 'Lesson plan not found.', 404);
    }

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const currentRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.lesson_note_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3 FOR UPDATE`,
        [actor.tenantId, applicationInstanceId, lessonPlanId]
      );
      if (!currentRes.rows[0]) {
        throw new LessonPlanningError('NOT_FOUND', 'Lesson plan not found.', 404);
      }
      const current = mapLessonPlan(currentRes.rows[0]);
      if (current.createdByUserId !== actor.userId && !this.isReviewer(actor)) {
        throw new LessonPlanningError('FORBIDDEN', 'Only the author or an authorized reviewer can edit this lesson plan.', 403);
      }
      if (current.approvalStatus !== 'draft' && current.approvalStatus !== 'rejected') {
        throw new LessonPlanningError(
          'INVALID_STATE',
          `Cannot edit lesson plan while in '${current.approvalStatus}' status. Only draft or rejected plans can be edited.`,
          409
        );
      }

      const nextTitle = input.title !== undefined ? input.title.trim() : current.title;
      const nextTopicTitle = input.topicTitle !== undefined ? input.topicTitle.trim() : current.topicTitle;
      if (!nextTitle || !nextTopicTitle) {
        throw new LessonPlanningError('VALIDATION_ERROR', 'Lesson plan title and topicTitle cannot be empty.', 400);
      }
      const nextObjectives = input.objectiveIds !== undefined ? input.objectiveIds : current.objectiveIds;
      const nextNoteContent = input.noteContent !== undefined ? input.noteContent : current.noteContent;
      const nextAttachments = input.attachments !== undefined ? sanitizeAttachments(input.attachments) : current.attachments;
      const nextVersion = current.currentVersion + 1;

      const updatedRes = await client.query<Record<string, unknown>>(
        `UPDATE production.lesson_note_records
         SET title = $4,
             topic_title = $5,
             objective_ids = $6::jsonb,
             note_content = $7::jsonb,
             attachments = $8::jsonb,
             current_version = $9,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [
          actor.tenantId,
          applicationInstanceId,
          lessonPlanId,
          nextTitle,
          nextTopicTitle,
          JSON.stringify(nextObjectives),
          JSON.stringify(nextNoteContent),
          JSON.stringify(nextAttachments),
          nextVersion
        ]
      );
      const updated = mapLessonPlan(updatedRes.rows[0]);
      await this.recordVersion(client, updated, actor.userId, input.changeSummary?.trim() || `Edited to version ${nextVersion}`);
      await this.recordReviewEvent(client, {
        tenantId: updated.tenantId,
        applicationInstanceId,
        lessonPlanId: updated.id,
        versionNumber: nextVersion,
        action: 'edited',
        fromStatus: current.approvalStatus,
        toStatus: updated.approvalStatus,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] || 'teacher',
        reason: input.changeSummary?.trim() || 'Updated lesson plan content'
      });
      return updated;
    });
  }

  async submitLessonPlan(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    lessonPlanId: string,
    submissionNote?: string
  ): Promise<LessonPlanRecord> {
    assertAuthorized(actor, PERMISSIONS.lessonPlansSubmit);
    this.assertScope(actor.tenant, applicationInstanceId);
    if (!UUID_RE.test(lessonPlanId)) {
      throw new LessonPlanningError('NOT_FOUND', 'Lesson plan not found.', 404);
    }

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const currentRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.lesson_note_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3 FOR UPDATE`,
        [actor.tenantId, applicationInstanceId, lessonPlanId]
      );
      if (!currentRes.rows[0]) {
        throw new LessonPlanningError('NOT_FOUND', 'Lesson plan not found.', 404);
      }
      const current = mapLessonPlan(currentRes.rows[0]);
      if (current.createdByUserId !== actor.userId && !this.isReviewer(actor)) {
        throw new LessonPlanningError('FORBIDDEN', 'Only the lesson plan author may submit it for approval.', 403);
      }
      if (current.approvalStatus !== 'draft' && current.approvalStatus !== 'rejected') {
        throw new LessonPlanningError(
          'INVALID_STATE',
          `Lesson plan in status '${current.approvalStatus}' cannot be submitted.`,
          409
        );
      }

      const action: 'submitted' | 'resubmitted' = current.approvalStatus === 'rejected' ? 'resubmitted' : 'submitted';
      const updatedRes = await client.query<Record<string, unknown>>(
        `UPDATE production.lesson_note_records
         SET approval_status = 'submitted',
             submitted_at = now(),
             submitted_by_user_id = $4,
             rejection_reason = NULL,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [actor.tenantId, applicationInstanceId, lessonPlanId, actor.userId]
      );
      const updated = mapLessonPlan(updatedRes.rows[0]);

      let notificationDispatchId: string | null = null;
      if (this.notificationHook) {
        notificationDispatchId = await this.notificationHook.notify({
          tenantId: updated.tenantId,
          applicationInstanceId,
          lessonPlanId: updated.id,
          action,
          actorUserId: actor.userId,
          targetUserId: updated.createdByUserId,
          title: updated.title,
          reason: submissionNote ?? null
        }).catch(() => null);
      }

      await this.recordReviewEvent(client, {
        tenantId: updated.tenantId,
        applicationInstanceId,
        lessonPlanId: updated.id,
        versionNumber: updated.currentVersion,
        action,
        fromStatus: current.approvalStatus,
        toStatus: 'submitted',
        actorUserId: actor.userId,
        actorRole: actor.roles[0] || 'teacher',
        reason: submissionNote?.trim() || (action === 'resubmitted' ? 'Resubmitted after revision' : 'Submitted for approval'),
        notificationDispatchId
      });
      return updated;
    });
  }

  async reviewLessonPlan(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    lessonPlanId: string,
    input: {
      decision: 'approve' | 'reject';
      reason?: string;
    }
  ): Promise<LessonPlanRecord> {
    assertAuthorized(actor, PERMISSIONS.lessonPlansApprove);
    this.assertScope(actor.tenant, applicationInstanceId);
    if (!UUID_RE.test(lessonPlanId)) {
      throw new LessonPlanningError('NOT_FOUND', 'Lesson plan not found.', 404);
    }
    if (input.decision !== 'approve' && input.decision !== 'reject') {
      throw new LessonPlanningError('VALIDATION_ERROR', "decision must be 'approve' or 'reject'.", 400);
    }
    const cleanReason = (input.reason || '').trim();
    if (input.decision === 'reject' && cleanReason.length < 5) {
      throw new LessonPlanningError(
        'VALIDATION_ERROR',
        'A clear rejection reason (minimum 5 characters) is mandatory when rejecting a lesson plan.',
        400
      );
    }

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const currentRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.lesson_note_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3 FOR UPDATE`,
        [actor.tenantId, applicationInstanceId, lessonPlanId]
      );
      if (!currentRes.rows[0]) {
        throw new LessonPlanningError('NOT_FOUND', 'Lesson plan not found.', 404);
      }
      const current = mapLessonPlan(currentRes.rows[0]);
      if (current.approvalStatus !== 'submitted') {
        throw new LessonPlanningError(
          'INVALID_STATE',
          `Only submitted lesson plans may be reviewed (current status: '${current.approvalStatus}').`,
          409
        );
      }

      if (input.decision === 'approve' && current.createdByUserId === actor.userId) {
        const canSelfApprove = current.allowSelfApproval &&
          actor.roles.some(r => SELF_APPROVAL_OVERRIDE_ROLES.has(r));
        if (!canSelfApprove) {
          throw new LessonPlanningError(
            'SELF_APPROVAL_BLOCKED',
            'Teachers cannot approve their own lesson plans unless explicitly permitted by school policy.',
            403
          );
        }
      }

      const nextStatus: LessonPlanApprovalStatus = input.decision === 'approve' ? 'approved' : 'rejected';
      const updatedRes = input.decision === 'approve'
        ? await client.query<Record<string, unknown>>(
            `UPDATE production.lesson_note_records
             SET approval_status = 'approved',
                 approved_at = now(),
                 approved_by_user_id = $4,
                 rejected_at = NULL,
                 rejected_by_user_id = NULL,
                 rejection_reason = NULL,
                 updated_at = now()
             WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
             RETURNING *`,
            [actor.tenantId, applicationInstanceId, lessonPlanId, actor.userId]
          )
        : await client.query<Record<string, unknown>>(
            `UPDATE production.lesson_note_records
             SET approval_status = 'rejected',
                 rejected_at = now(),
                 rejected_by_user_id = $4,
                 rejection_reason = $5,
                 updated_at = now()
             WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
             RETURNING *`,
            [actor.tenantId, applicationInstanceId, lessonPlanId, actor.userId, cleanReason]
          );

      const updated = mapLessonPlan(updatedRes.rows[0]);
      let notificationDispatchId: string | null = null;
      if (this.notificationHook) {
        notificationDispatchId = await this.notificationHook.notify({
          tenantId: updated.tenantId,
          applicationInstanceId,
          lessonPlanId: updated.id,
          action: nextStatus === 'approved' ? 'approved' : 'rejected',
          actorUserId: actor.userId,
          targetUserId: updated.createdByUserId,
          title: updated.title,
          reason: cleanReason || null
        }).catch(() => null);
      }

      await this.recordReviewEvent(client, {
        tenantId: updated.tenantId,
        applicationInstanceId,
        lessonPlanId: updated.id,
        versionNumber: updated.currentVersion,
        action: nextStatus === 'approved' ? 'approved' : 'rejected',
        fromStatus: current.approvalStatus,
        toStatus: nextStatus,
        actorUserId: actor.userId,
        actorRole: actor.roles[0] || 'principal',
        reason: cleanReason || (nextStatus === 'approved' ? 'Approved for classroom delivery' : null),
        notificationDispatchId
      });
      return updated;
    });
  }
}
