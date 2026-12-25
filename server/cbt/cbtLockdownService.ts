import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { FeatureLifecycleError, FeatureLifecycleService } from '../features/featureLifecycleService';
import type { SecureCbtLockdownConfigSettings } from '../../packages/shared-types/src/reusableFeatures';
import type {
  ConfidentialAnswerKeyDto,
  ExamResultAppealDto,
  ExamResultRecordDto,
  ExamResultScoreAuditDto,
  ExamResultWorkflowStatus,
  StudentSafeSnapshotQuestionDto
} from '../../packages/shared-types/src/assessmentGeneration';
import {
  evaluateQuestionsEligibilityForExam,
  type QuestionEligibilityCandidate
} from '../questionBank/questionEligibility';
import {
  assertSeparationOfDuties,
  computeDeterministicGrade,
  isAutoGradableQuestionType,
  normalizeAnswerForAutoGrading
} from '../assessments/examinationEcosystemContract';

export class CbtLockdownError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_ERROR'
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'FORBIDDEN'
      | 'FEATURE_NOT_ENABLED'
      | 'SESSION_LOCKED'
      | 'DEADLINE_EXPIRED'
      | 'SECRET_UNAVAILABLE'
      | 'UNAPPROVED_QUESTIONS_BLOCKED'
      | 'INELIGIBLE_QUESTIONS_BLOCKED'
      | 'SEPARATION_OF_DUTIES_VIOLATION',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CbtLockdownError';
  }
}

export interface CbtQuestionSpec {
  id: string;
  prompt: string;
  questionType: 'objective' | 'subjective' | 'true_false' | 'fill_in_the_gap';
  canonicalQuestionType?: string;
  options?: string[];
  correctOption?: string;
  marks: number;
  questionVersion?: number;
  section?: string;
  questionNumber?: number;
}

function getCbtSessionSecret(): string {
  const secret = (process.env.CONTROL_PLANE_SECRET || '').trim();
  if (secret.length < 32) {
    throw new CbtLockdownError(
      'SECRET_UNAVAILABLE',
      'CONTROL_PLANE_SECRET (>= 32 chars) is required to sign CBT candidate sessions.',
      503
    );
  }
  return secret;
}

function hashSha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function signCandidateSessionToken(payload: {
  sessionId: string;
  tenantId: string;
  examId: string;
  studentId: string;
  expEpochSec: number;
}): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', getCbtSessionSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyCandidateSessionToken(token: string): {
  sessionId: string;
  tenantId: string;
  examId: string;
  studentId: string;
  expEpochSec: number;
} {
  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new CbtLockdownError('FORBIDDEN', 'Malformed candidate session token.', 403);
  }
  const [encoded, sig] = parts;
  const expected = createHmac('sha256', getCbtSessionSecret()).update(encoded).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new CbtLockdownError('FORBIDDEN', 'Invalid candidate session signature.', 403);
  }
  const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
    sessionId: string;
    tenantId: string;
    examId: string;
    studentId: string;
    expEpochSec: number;
  };
  if (Math.floor(Date.now() / 1000) > decoded.expEpochSec) {
    throw new CbtLockdownError('DEADLINE_EXPIRED', 'Candidate CBT session token has expired.', 403);
  }
  return decoded;
}

export class SecureCbtLockdownService {
  private readonly featureService: FeatureLifecycleService;

  constructor(private readonly pool: DatabasePool) {
    this.featureService = new FeatureLifecycleService(pool);
  }

  private assertStaffRole(principal: VerifiedTenantPrincipal, action: string): void {
    const role = String(principal.role || '').trim().toLowerCase();
    if (role === 'student' || role === 'parent' || role === 'guardian') {
      throw new CbtLockdownError(
        'FORBIDDEN',
        `Role "${principal.role}" is not permitted to ${action}.`,
        403
      );
    }
  }

  private async ensureActive(
    client: DatabaseClient,
    tenantId: string,
    instanceId: string
  ): Promise<SecureCbtLockdownConfigSettings> {
    try {
      const record = await this.featureService.assertInstanceFeatureActive(
        client,
        tenantId,
        instanceId,
        'secure_cbt_lockdown'
      );
      return record.config as unknown as SecureCbtLockdownConfigSettings;
    } catch (err) {
      if (err instanceof FeatureLifecycleError) {
        throw new CbtLockdownError('FEATURE_NOT_ENABLED', err.message, err.httpStatus);
      }
      throw err;
    }
  }

  async createExamFromPublishedSnapshot(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      examSnapshotId?: string;
      examConfigurationId?: string;
      title?: string;
      subjectName?: string;
      classId?: string;
      passMark?: number;
      scheduledStartAt: string;
      scheduledEndAt: string;
      eligibleStudentIds: string[];
      requiresDualApproval?: boolean;
    }
  ) {
    if (!input.examSnapshotId && !input.examConfigurationId) {
      throw new CbtLockdownError(
        'VALIDATION_ERROR',
        'Either examSnapshotId or examConfigurationId of a published examination snapshot is required.',
        400
      );
    }
    return this.createExam(principal, {
      applicationInstanceId: input.applicationInstanceId,
      schoolId: input.schoolId,
      examSnapshotId: input.examSnapshotId,
      examConfigurationId: input.examConfigurationId,
      title: input.title || '',
      subjectId: '',
      subjectName: input.subjectName || '',
      classId: input.classId,
      academicSession: '',
      term: '',
      durationMinutes: 0,
      passMark: input.passMark ?? 50,
      scheduledStartAt: input.scheduledStartAt,
      scheduledEndAt: input.scheduledEndAt,
      questions: [],
      eligibleStudentIds: input.eligibleStudentIds,
      requiresDualApproval: input.requiresDualApproval
    });
  }

  async createExam(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      title: string;
      subjectId: string;
      subjectName: string;
      classId?: string;
      academicSession: string;
      term: string;
      durationMinutes: number;
      passMark: number;
      scheduledStartAt: string;
      scheduledEndAt: string;
      questions?: CbtQuestionSpec[];
      questionIds?: string[];
      examSnapshotId?: string;
      examConfigurationId?: string;
      eligibleStudentIds: string[];
      requiresDualApproval?: boolean;
    }
  ) {
    this.assertStaffRole(principal, 'create CBT examinations');
    const startMs = Date.parse(input.scheduledStartAt);
    const endMs = Date.parse(input.scheduledEndAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'scheduledEndAt must be strictly after scheduledStartAt.', 400);
    }

    const isSnapshotBound = Boolean(input.examSnapshotId || input.examConfigurationId);
    const isQuestionBankBound = !isSnapshotBound && Array.isArray(input.questionIds) && input.questionIds.length > 0;

    if (!isSnapshotBound && !isQuestionBankBound) {
      if (!input.title.trim() || !Array.isArray(input.questions) || input.questions.length === 0) {
        throw new CbtLockdownError('VALIDATION_ERROR', 'Exam title and at least one question are required.', 400);
      }
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      let resolvedTitle = input.title.trim();
      let resolvedSubjectId = input.subjectId;
      let resolvedSubjectName = input.subjectName;
      let resolvedAcademicSession = input.academicSession;
      let resolvedTerm = input.term;
      let resolvedDurationMinutes = input.durationMinutes;
      let resolvedQuestions: CbtQuestionSpec[] = Array.isArray(input.questions) ? [...input.questions] : [];
      let boundExamConfigId: string | null = null;
      let boundExamSnapshotId: string | null = null;
      let boundSnapshotSha256: string | null = null;
      let sourceMode: 'snapshot_bound' | 'approved_question_bank' | 'legacy_inline' = 'legacy_inline';

      if (isSnapshotBound) {
        const snapRes = await client.query<Record<string, unknown>>(
          input.examSnapshotId
            ? `SELECT * FROM production.instance_exam_snapshots
               WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3 AND publication_status = 'published'
               LIMIT 1`
            : `SELECT * FROM production.instance_exam_snapshots
               WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_configuration_id = $3 AND publication_status = 'published'
               ORDER BY snapshot_version DESC
               LIMIT 1`,
          [
            principal.tenantId,
            input.applicationInstanceId,
            input.examSnapshotId || input.examConfigurationId
          ]
        );
        if (snapRes.rows.length === 0) {
          throw new CbtLockdownError(
            'NOT_FOUND',
            'Published immutable examination snapshot not found for this school instance. Approve and publish the examination before launching CBT delivery.',
            404
          );
        }
        const snap = snapRes.rows[0];
        const studentQuestions = (Array.isArray(snap.student_questions_json)
          ? snap.student_questions_json
          : []) as StudentSafeSnapshotQuestionDto[];
        const answerKeys = (Array.isArray(snap.answer_keys_json)
          ? snap.answer_keys_json
          : []) as ConfidentialAnswerKeyDto[];
        const keyMap = new Map(answerKeys.map(k => [k.questionId, k]));

        if (studentQuestions.length === 0) {
          throw new CbtLockdownError(
            'VALIDATION_ERROR',
            'Published examination snapshot contains zero deliverable questions.',
            422
          );
        }

        resolvedTitle = resolvedTitle || String(snap.title);
        resolvedSubjectId = resolvedSubjectId || String(snap.subject_reference_id);
        resolvedSubjectName = resolvedSubjectName || String(snap.subject_reference_id);
        resolvedAcademicSession = resolvedAcademicSession || String(snap.academic_session);
        resolvedTerm = resolvedTerm || String(snap.term);
        resolvedDurationMinutes = resolvedDurationMinutes > 0 ? resolvedDurationMinutes : Number(snap.duration_minutes || 60);
        boundExamConfigId = String(snap.exam_configuration_id);
        boundExamSnapshotId = String(snap.id);
        boundSnapshotSha256 = String(snap.snapshot_sha256);
        sourceMode = 'snapshot_bound';

        resolvedQuestions = studentQuestions.map(q => {
          const key = keyMap.get(q.questionId);
          return {
            id: q.questionId,
            prompt: q.stem,
            questionType: q.questionType === 'objective' ? 'objective' : 'subjective',
            options: Array.isArray(q.options)
              ? q.options.map(o => `${o.key}. ${o.text}`)
              : [],
            correctOption: key?.correctAnswer || undefined,
            marks: Number(q.marks || 1),
            questionVersion: q.questionVersion,
            section: q.section,
            questionNumber: q.questionNumber
          };
        });
      } else if (isQuestionBankBound) {
        const requestedIds = input.questionIds || [];
        const qRes = await client.query<Record<string, unknown>>(
          `SELECT id, tenant_id, application_instance_id, subject_reference_id, class_grade_name,
                  review_status, archived_at, source_type, copyright_status, stem, question_type,
                  options, correct_answer, marks, version
           FROM production.instance_question_bank_items
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = ANY($3::uuid[])`,
          [principal.tenantId, input.applicationInstanceId, requestedIds]
        );
        const eligibility = evaluateQuestionsEligibilityForExam(
          requestedIds,
          qRes.rows.map(
            (r): QuestionEligibilityCandidate => ({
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
              options: Array.isArray(r.options) ? r.options : null,
              correctAnswer: r.correct_answer ? String(r.correct_answer) : null,
              marks: Number(r.marks || 0)
            })
          ),
          {
            tenantId: principal.tenantId,
            applicationInstanceId: input.applicationInstanceId,
            ...(input.subjectId ? { subjectReferenceId: input.subjectId } : {})
          }
        );
        if (!eligibility.eligible) {
          throw new CbtLockdownError(
            eligibility.errorCode || 'UNAPPROVED_QUESTIONS_BLOCKED',
            `Cannot create CBT examination: ${eligibility.message}`,
            422,
            { ineligibleQuestions: eligibility.ineligibleQuestions }
          );
        }
        const byId = new Map(qRes.rows.map(r => [String(r.id), r]));
        resolvedQuestions = requestedIds.map((id, idx) => {
          const r = byId.get(id)!;
          const opts = Array.isArray(r.options)
            ? (r.options as Array<{ key: string; text: string }>).map(o => `${o.key}. ${o.text}`)
            : [];
          return {
            id: String(r.id),
            prompt: String(r.stem),
            questionType: String(r.question_type) === 'objective' ? 'objective' : 'subjective',
            options: opts,
            correctOption: r.correct_answer ? String(r.correct_answer) : undefined,
            marks: Number(r.marks || 1),
            questionVersion: Number(r.version || 1),
            questionNumber: idx + 1
          };
        });
        sourceMode = 'approved_question_bank';
      }

      const totalMarks = resolvedQuestions.reduce((sum, q) => sum + Number(q.marks || 0), 0);
      if (totalMarks <= 0) {
        throw new CbtLockdownError('VALIDATION_ERROR', 'Total exam marks must be positive.', 400);
      }

      const examRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.cbt_exams (
           tenant_id, application_instance_id, school_id, title,
           subject_id, subject_name, class_id, academic_session, term,
           duration_minutes, total_marks, pass_mark, scheduled_start_at, scheduled_end_at,
           status, lockdown_policy, requires_dual_approval, created_by,
           exam_configuration_id, exam_snapshot_id, snapshot_sha256, source_mode
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::timestamptz,
                   'pending_dual_approval', $15::jsonb, $16, $17, $18, $19, $20, $21)
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          resolvedTitle,
          resolvedSubjectId,
          resolvedSubjectName,
          input.classId ?? null,
          resolvedAcademicSession,
          resolvedTerm,
          resolvedDurationMinutes,
          totalMarks,
          input.passMark,
          new Date(startMs).toISOString(),
          new Date(endMs).toISOString(),
          JSON.stringify(cfg),
          input.requiresDualApproval ?? cfg.requireDualReleaseApproval ?? true,
          principal.userId || randomUUID(),
          boundExamConfigId,
          boundExamSnapshotId,
          boundSnapshotSha256,
          sourceMode
        ]
      );
      const examId = String(examRes.rows[0].id);

      const sanitizedQuestions = resolvedQuestions.map((q, idx) => ({
        id: q.id,
        prompt: q.prompt,
        questionType: q.questionType,
        options: q.options ?? [],
        marks: q.marks,
        correctOption: q.correctOption ?? null,
        questionVersion: q.questionVersion ?? 1,
        section: q.section ?? (q.questionType === 'objective' ? 'Section A (Objective)' : 'Section B (Theory)'),
        questionNumber: q.questionNumber ?? idx + 1
      }));
      const answerKeyHash = hashSha256(JSON.stringify(sanitizedQuestions.map(q => [q.id, q.correctOption])));

      await client.query(
        `INSERT INTO production.cbt_exam_variants (
           tenant_id, exam_id, variant_code, question_payload, answer_key_hash
         ) VALUES ($1, $2, 'V1', $3::jsonb, $4)`,
        [principal.tenantId, examId, JSON.stringify(sanitizedQuestions), answerKeyHash]
      );

      for (const studentId of input.eligibleStudentIds) {
        await client.query(
          `INSERT INTO production.cbt_exam_eligibility (tenant_id, exam_id, student_id, eligible)
           VALUES ($1, $2, $3, true)
           ON CONFLICT (tenant_id, exam_id, student_id) DO NOTHING`,
          [principal.tenantId, examId, studentId]
        );
      }

      return {
        id: examId,
        title: String(examRes.rows[0].title),
        status: String(examRes.rows[0].status),
        totalMarks,
        durationMinutes: resolvedDurationMinutes,
        eligibleCount: input.eligibleStudentIds.length,
        examConfigurationId: boundExamConfigId,
        examSnapshotId: boundExamSnapshotId,
        snapshotSha256: boundSnapshotSha256,
        sourceMode
      };
    });
  }

  async approveAndReleaseExam(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      examId: string;
      decision: 'approved' | 'rejected';
      notes?: string;
    }
  ) {
    this.assertStaffRole(principal, 'approve or release CBT examinations');
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const examRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cbt_exams
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, input.examId]
      );
      if (examRes.rows.length === 0) {
        throw new CbtLockdownError('NOT_FOUND', 'CBT exam was not found.', 404);
      }
      const exam = examRes.rows[0];
      const actorId = principal.userId || randomUUID();

      if (input.decision === 'rejected') {
        await client.query(
          `UPDATE production.cbt_exams SET status = 'cancelled', cancelled_reason = $1, updated_at = now()
           WHERE tenant_id = $2 AND id = $3`,
          [input.notes || 'Rejected during exam approval.', principal.tenantId, input.examId]
        );
        return { examId: input.examId, status: 'cancelled', approvalCount: 0 };
      }

      await client.query(
        `INSERT INTO production.cbt_exam_approvals (
           tenant_id, exam_id, approver_user_id, approver_role, decision, notes
         ) VALUES ($1, $2, $3, $4, 'approved', $5)
         ON CONFLICT (tenant_id, exam_id, approver_user_id) DO NOTHING`,
        [principal.tenantId, input.examId, actorId, principal.role, input.notes ?? null]
      );

      const countRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM production.cbt_exam_approvals
         WHERE tenant_id = $1 AND exam_id = $2 AND decision = 'approved'`,
        [principal.tenantId, input.examId]
      );
      const approvalCount = Number(countRes.rows[0]?.cnt || 0);
      const requiredApprovals = exam.requires_dual_approval ? 2 : 1;
      const nextStatus = approvalCount >= requiredApprovals ? 'published' : 'pending_dual_approval';

      await client.query(
        `UPDATE production.cbt_exams
         SET status = $1,
             published_by = CASE WHEN $1 = 'published' THEN $2::uuid ELSE published_by END,
             published_at = CASE WHEN $1 = 'published' THEN now() ELSE published_at END,
             updated_at = now()
         WHERE tenant_id = $3 AND id = $4`,
        [nextStatus, actorId, principal.tenantId, input.examId]
      );

      return { examId: input.examId, status: nextStatus, approvalCount, requiredApprovals };
    });
  }

  async startOrResumeCandidateSession(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      examId: string;
      studentId: string;
      deviceFingerprint: string;
      kioskModeAttested?: 'standard_browser' | 'managed_kiosk_attested';
    }
  ) {
    if (!input.deviceFingerprint.trim()) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'Device fingerprint is required to launch a locked CBT session.', 400);
    }
    if (principal.role === 'student' && principal.userId && principal.userId !== input.studentId) {
      throw new CbtLockdownError(
        'FORBIDDEN',
        'Students may only start or resume their own CBT examination session.',
        403
      );
    }
    const fingerprintHash = hashSha256(input.deviceFingerprint.trim());

    const result = await withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const examRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cbt_exams
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [principal.tenantId, input.applicationInstanceId, input.examId]
      );
      if (examRes.rows.length === 0) {
        throw new CbtLockdownError('NOT_FOUND', 'CBT exam was not found.', 404);
      }
      const exam = examRes.rows[0];
      if (!['published', 'in_progress'].includes(String(exam.status))) {
        throw new CbtLockdownError('FORBIDDEN', `Exam is '${exam.status}' and is not open for candidate sessions.`, 403);
      }

      const nowMs = Date.now();
      const startWindow = new Date(String(exam.scheduled_start_at)).getTime();
      const endWindow = new Date(String(exam.scheduled_end_at)).getTime();
      if (nowMs < startWindow || nowMs > endWindow) {
        throw new CbtLockdownError('FORBIDDEN', 'Exam schedule window is not currently active.', 403);
      }

      const eligRes = await client.query<{ eligible: boolean; accommodations_extra_minutes: number }>(
        `SELECT eligible, accommodations_extra_minutes
         FROM production.cbt_exam_eligibility
         WHERE tenant_id = $1 AND exam_id = $2 AND student_id = $3`,
        [principal.tenantId, input.examId, input.studentId]
      );
      if (eligRes.rows.length === 0 || !eligRes.rows[0].eligible) {
        throw new CbtLockdownError('FORBIDDEN', 'Candidate is not eligible for this examination.', 403);
      }

      // Check ALL sessions for this candidate + exam so already submitted/auto-submitted/terminated
      // candidates cannot spawn duplicate re-attempts!
      const priorSessionsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cbt_candidate_sessions
         WHERE tenant_id = $1 AND exam_id = $2 AND student_id = $3
         ORDER BY started_at DESC
         FOR UPDATE`,
        [principal.tenantId, input.examId, input.studentId]
      );

      const finalizedSession = priorSessionsRes.rows.find(s =>
        ['submitted', 'auto_submitted', 'terminated'].includes(String(s.status))
      );
      if (finalizedSession) {
        throw new CbtLockdownError(
          'CONFLICT',
          `Candidate attempt is already finalized (status: '${String(finalizedSession.status)}'). Duplicate re-attempts are not permitted.`,
          409,
          { sessionId: String(finalizedSession.id), status: String(finalizedSession.status) }
        );
      }

      const activeExisting = priorSessionsRes.rows.find(s =>
        ['active', 'paused'].includes(String(s.status))
      );

      if (activeExisting) {
        const existing = activeExisting;
        if (existing.device_fingerprint_hash !== fingerprintHash) {
          return {
            __conflict: true as const,
            existingSessionId: String(existing.id)
          };
        }

        const reconnectRes = await client.query<Record<string, unknown>>(
          `UPDATE production.cbt_candidate_sessions
           SET reconnect_count = reconnect_count + 1, last_heartbeat_at = now()
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [principal.tenantId, existing.id]
        );
        const variantRes = await client.query<{ id: string; question_payload: CbtQuestionSpec[] }>(
          existing.variant_id
            ? `SELECT id, question_payload FROM production.cbt_exam_variants WHERE tenant_id = $1 AND id = $2 LIMIT 1`
            : `SELECT id, question_payload FROM production.cbt_exam_variants WHERE tenant_id = $1 AND exam_id = $2 ORDER BY created_at ASC LIMIT 1`,
          [principal.tenantId, existing.variant_id || input.examId]
        );
        const resumedQuestions = (variantRes.rows[0]?.question_payload || []).map(q => ({
          id: q.id,
          prompt: q.prompt,
          questionType: q.questionType,
          options: q.options || [],
          marks: q.marks,
          questionVersion: q.questionVersion ?? 1,
          section: q.section,
          questionNumber: q.questionNumber
          // correctOption NEVER returned to candidate client
        }));
        const savedAnsRes = await client.query<Record<string, unknown>>(
          `SELECT question_id, selected_option, written_response, flagged_by_student, saved_at
           FROM production.cbt_candidate_answers
           WHERE tenant_id = $1 AND session_id = $2`,
          [principal.tenantId, existing.id]
        );
        const savedAnswers = savedAnsRes.rows.map(r => ({
          questionId: String(r.question_id),
          selectedOption: r.selected_option ? String(r.selected_option) : undefined,
          writtenResponse: r.written_response ? String(r.written_response) : undefined,
          flaggedByStudent: Boolean(r.flagged_by_student),
          savedAt: r.saved_at ? new Date(String(r.saved_at)).toISOString() : undefined
        }));

        const deadlineSec = Math.floor(new Date(String(reconnectRes.rows[0].server_deadline_at)).getTime() / 1000);
        const token = signCandidateSessionToken({
          sessionId: String(existing.id),
          tenantId: principal.tenantId,
          examId: input.examId,
          studentId: input.studentId,
          expEpochSec: deadlineSec + (cfg.graceSubmitWindowSeconds || 60)
        });
        return {
          sessionId: String(existing.id),
          sessionToken: token,
          resumed: true,
          reconnectCount: Number(reconnectRes.rows[0].reconnect_count),
          serverNow: new Date().toISOString(),
          serverDeadlineAt: new Date(String(reconnectRes.rows[0].server_deadline_at)).toISOString(),
          questions: resumedQuestions,
          savedAnswers,
          examSnapshotId: exam.exam_snapshot_id ? String(exam.exam_snapshot_id) : null,
          snapshotSha256: exam.snapshot_sha256 ? String(exam.snapshot_sha256) : null,
          lockdownPolicy: cfg
        };
      }

      const variantRes = await client.query<{ id: string; question_payload: CbtQuestionSpec[] }>(
        `SELECT id, question_payload FROM production.cbt_exam_variants
         WHERE tenant_id = $1 AND exam_id = $2 ORDER BY created_at ASC LIMIT 1`,
        [principal.tenantId, input.examId]
      );
      const variantId = variantRes.rows[0]?.id ?? null;
      const questions = (variantRes.rows[0]?.question_payload || []).map(q => ({
        id: q.id,
        prompt: q.prompt,
        questionType: q.questionType,
        options: q.options || [],
        marks: q.marks,
        questionVersion: q.questionVersion ?? 1,
        section: q.section,
        questionNumber: q.questionNumber
        // correctOption NEVER returned to candidate client
      }));

      const extraMinutes = Number(eligRes.rows[0].accommodations_extra_minutes || 0);
      const totalDurationMs = (Number(exam.duration_minutes) + extraMinutes) * 60 * 1000;
      const serverDeadline = new Date(Math.min(endWindow, nowMs + totalDurationMs));
      const sessionId = randomUUID();
      const deadlineSec = Math.floor(serverDeadline.getTime() / 1000);
      const sessionToken = signCandidateSessionToken({
        sessionId,
        tenantId: principal.tenantId,
        examId: input.examId,
        studentId: input.studentId,
        expEpochSec: deadlineSec + (cfg.graceSubmitWindowSeconds || 60)
      });

      await client.query(
        `INSERT INTO production.cbt_candidate_sessions (
           tenant_id, id, application_instance_id, exam_id, student_id, variant_id,
           session_token_hash, device_fingerprint_hash, kiosk_mode_attested, status,
           started_at, server_deadline_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', now(), $10::timestamptz)`,
        [
          principal.tenantId,
          sessionId,
          input.applicationInstanceId,
          input.examId,
          input.studentId,
          variantId,
          hashSha256(sessionToken),
          fingerprintHash,
          input.kioskModeAttested || 'standard_browser',
          serverDeadline.toISOString()
        ]
      );

      await client.query(
        `UPDATE production.cbt_exams SET status = 'in_progress', updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND status = 'published'`,
        [principal.tenantId, input.examId]
      );

      return {
        sessionId,
        sessionToken,
        resumed: false,
        reconnectCount: 0,
        serverNow: new Date().toISOString(),
        serverDeadlineAt: serverDeadline.toISOString(),
        questions,
        savedAnswers: [] as Array<{
          questionId: string;
          selectedOption?: string;
          writtenResponse?: string;
          flaggedByStudent: boolean;
          savedAt?: string;
        }>,
        examSnapshotId: exam.exam_snapshot_id ? String(exam.exam_snapshot_id) : null,
        snapshotSha256: exam.snapshot_sha256 ? String(exam.snapshot_sha256) : null,
        lockdownPolicy: cfg,
        honestKioskDisclosure:
          'Browser JS enforces focus, fullscreen, and clipboard telemetry; OS-level process blocking requires a managed kiosk profile.'
      };
    });

    if ('__conflict' in result && result.__conflict) {
      await withTenantTransaction(this.pool, principal, async client => {
        await client.query(
          `INSERT INTO production.cbt_lockdown_incidents (
             tenant_id, session_id, exam_id, student_id, event_type, severity, details
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
          [
            principal.tenantId,
            result.existingSessionId,
            input.examId,
            input.studentId,
            'multiple_session_attempt',
            'critical',
            JSON.stringify({ reason: 'Concurrent launch attempted from different device fingerprint.' })
          ]
        );
      });
      throw new CbtLockdownError(
        'SESSION_LOCKED',
        'An active CBT session already exists on another device. Contact invigilator for recovery.',
        409
      );
    }

    return result;
  }

  async autosaveAnswer(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      sessionId: string;
      sessionToken: string;
      questionId: string;
      selectedOption?: string;
      writtenResponse?: string;
      flaggedByStudent?: boolean;
      clientSequence?: number;
    }
  ) {
    const tokenData = verifyCandidateSessionToken(input.sessionToken);
    if (tokenData.sessionId !== input.sessionId || tokenData.tenantId !== principal.tenantId) {
      throw new CbtLockdownError('FORBIDDEN', 'Candidate session token mismatch.', 403);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const sessRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, input.sessionId]
      );
      if (sessRes.rows.length === 0) throw new CbtLockdownError('NOT_FOUND', 'CBT session not found.', 404);
      const sess = sessRes.rows[0];
      if (sess.application_instance_id && String(sess.application_instance_id) !== input.applicationInstanceId) {
        throw new CbtLockdownError('FORBIDDEN', 'CBT session belongs to a different school application instance.', 403);
      }
      if (principal.role === 'student' && principal.userId && String(sess.student_id) !== principal.userId) {
        throw new CbtLockdownError('FORBIDDEN', 'Students may only save answers for their own CBT session.', 403);
      }
      if (sess.status !== 'active') {
        throw new CbtLockdownError('SESSION_LOCKED', `Session is '${sess.status}' and cannot save answers.`, 409);
      }
      const deadlineWithGrace =
        new Date(String(sess.server_deadline_at)).getTime() + (cfg.graceSubmitWindowSeconds || 60) * 1000;
      if (Date.now() > deadlineWithGrace) {
        throw new CbtLockdownError('DEADLINE_EXPIRED', 'Server exam deadline expired; answer autosave rejected.', 409);
      }

      await client.query(
        `INSERT INTO production.cbt_candidate_answers (
           tenant_id, session_id, question_id, selected_option, written_response,
           flagged_by_student, client_sequence, saved_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (tenant_id, session_id, question_id) DO UPDATE SET
           selected_option = EXCLUDED.selected_option,
           written_response = EXCLUDED.written_response,
           flagged_by_student = EXCLUDED.flagged_by_student,
           client_sequence = GREATEST(production.cbt_candidate_answers.client_sequence, EXCLUDED.client_sequence),
           saved_at = now()`,
        [
          principal.tenantId,
          input.sessionId,
          input.questionId,
          input.selectedOption ?? null,
          input.writtenResponse ?? null,
          Boolean(input.flaggedByStudent),
          input.clientSequence ?? 0
        ]
      );

      await client.query(
        `UPDATE production.cbt_candidate_sessions SET last_heartbeat_at = now() WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, input.sessionId]
      );

      return { saved: true, questionId: input.questionId, savedAt: new Date().toISOString() };
    });
  }

  async recordLockdownIncident(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      sessionId: string;
      sessionToken?: string;
      eventType:
        | 'tab_switch'
        | 'window_blur'
        | 'fullscreen_exit'
        | 'clipboard_blocked'
        | 'devtools_shortcut'
        | 'network_disconnect'
        | 'device_mismatch'
        | 'multiple_session_attempt';
      details?: Record<string, unknown>;
    }
  ) {
    if (input.sessionToken) {
      const tokenData = verifyCandidateSessionToken(input.sessionToken);
      if (tokenData.sessionId !== input.sessionId || tokenData.tenantId !== principal.tenantId) {
        throw new CbtLockdownError('FORBIDDEN', 'Candidate session token mismatch.', 403);
      }
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const sessRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, input.sessionId]
      );
      if (sessRes.rows.length === 0) throw new CbtLockdownError('NOT_FOUND', 'CBT session not found.', 404);
      const sess = sessRes.rows[0];
      if (sess.application_instance_id && String(sess.application_instance_id) !== input.applicationInstanceId) {
        throw new CbtLockdownError('FORBIDDEN', 'CBT session belongs to a different school application instance.', 403);
      }
      if (principal.role === 'student' && principal.userId && String(sess.student_id) !== principal.userId) {
        throw new CbtLockdownError('FORBIDDEN', 'Students may only report incidents for their own CBT session.', 403);
      }

      const severity =
        input.eventType === 'devtools_shortcut' || input.eventType === 'device_mismatch'
          ? 'high'
          : input.eventType === 'network_disconnect'
          ? 'low'
          : 'medium';

      await client.query(
        `INSERT INTO production.cbt_lockdown_incidents (
           tenant_id, session_id, exam_id, student_id, event_type, severity, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          principal.tenantId,
          sess.id,
          sess.exam_id,
          sess.student_id,
          input.eventType,
          severity,
          JSON.stringify(input.details ?? {})
        ]
      );

      const nextCount = Number(sess.violation_count || 0) + (input.eventType === 'network_disconnect' ? 0 : 1);
      const flagged = nextCount >= (cfg.maxFocusViolationsBeforeFlag || 2);
      const autoTerminate = nextCount >= (cfg.maxFocusViolationsBeforeTerminate || 5);
      const nextStatus = autoTerminate ? 'terminated' : sess.status;

      await client.query(
        `UPDATE production.cbt_candidate_sessions
         SET violation_count = $1,
             flagged_for_review = flagged_for_review OR $2,
             status = $3,
             terminated_reason = CASE WHEN $4 THEN 'Exceeded maximum lockdown violation threshold' ELSE terminated_reason END
         WHERE tenant_id = $5 AND id = $6`,
        [nextCount, flagged, nextStatus, autoTerminate, principal.tenantId, sess.id]
      );

      return {
        sessionId: String(sess.id),
        violationCount: nextCount,
        flaggedForReview: flagged,
        status: nextStatus
      };
    });
  }

  async invigilatorAction(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      sessionId: string;
      actionType: 'pause_session' | 'resume_session' | 'extend_time' | 'flag_malpractice' | 'force_terminate';
      extraMinutes?: number;
      reason: string;
    }
  ) {
    this.assertStaffRole(principal, 'perform invigilator actions on CBT candidate sessions');
    if (!input.reason || input.reason.trim().length < 3) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'Invigilator reason is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const sessRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, input.sessionId]
      );
      if (sessRes.rows.length === 0) throw new CbtLockdownError('NOT_FOUND', 'CBT session not found.', 404);
      const sess = sessRes.rows[0];
      if (sess.application_instance_id && String(sess.application_instance_id) !== input.applicationInstanceId) {
        throw new CbtLockdownError('FORBIDDEN', 'CBT session belongs to a different school application instance.', 403);
      }

      await client.query(
        `INSERT INTO production.cbt_invigilator_actions (
           tenant_id, session_id, exam_id, actor_user_id, action_type, extra_minutes, reason
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          principal.tenantId,
          sess.id,
          sess.exam_id,
          principal.userId || randomUUID(),
          input.actionType,
          input.extraMinutes ?? null,
          input.reason.trim()
        ]
      );

      if (input.actionType === 'pause_session') {
        await client.query(
          `UPDATE production.cbt_candidate_sessions SET status = 'paused' WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, sess.id]
        );
      } else if (input.actionType === 'resume_session') {
        await client.query(
          `UPDATE production.cbt_candidate_sessions SET status = 'active' WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, sess.id]
        );
      } else if (input.actionType === 'extend_time' && input.extraMinutes) {
        await client.query(
          `UPDATE production.cbt_candidate_sessions
           SET server_deadline_at = server_deadline_at + ($1::text || ' minutes')::interval
           WHERE tenant_id = $2 AND id = $3`,
          [String(input.extraMinutes), principal.tenantId, sess.id]
        );
      } else if (input.actionType === 'flag_malpractice') {
        await client.query(
          `UPDATE production.cbt_candidate_sessions SET flagged_for_review = true WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, sess.id]
        );
      } else if (input.actionType === 'force_terminate') {
        await client.query(
          `UPDATE production.cbt_candidate_sessions
           SET status = 'terminated', terminated_reason = $1
           WHERE tenant_id = $2 AND id = $3`,
          [input.reason.trim(), principal.tenantId, sess.id]
        );
      }

      return { sessionId: String(sess.id), actionType: input.actionType, applied: true };
    });
  }

  async submitSession(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      sessionId: string;
      sessionToken?: string;
      idempotencyKey: string;
      submissionMode?: 'candidate_submit' | 'timer_expired' | 'invigilator_force_submit';
    }
  ) {
    if (!input.idempotencyKey.trim()) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'idempotencyKey is required for CBT submission.', 400);
    }
    if (input.sessionToken) {
      const tokenData = verifyCandidateSessionToken(input.sessionToken);
      if (tokenData.sessionId !== input.sessionId || tokenData.tenantId !== principal.tenantId) {
        throw new CbtLockdownError('FORBIDDEN', 'Candidate session token mismatch.', 403);
      }
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const existingSub = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cbt_submissions
         WHERE tenant_id = $1 AND session_id = $2`,
        [principal.tenantId, input.sessionId]
      );
      if (existingSub.rows.length > 0) {
        const sub = existingSub.rows[0];
        if (principal.role === 'student' && principal.userId && String(sub.student_id) !== principal.userId) {
          throw new CbtLockdownError('FORBIDDEN', 'Students may only submit their own CBT session.', 403);
        }
        if (sub.idempotency_key === input.idempotencyKey) {
          return {
            submissionId: String(sub.id),
            objectiveScore: Number(sub.objective_score),
            totalScore: Number(sub.total_score),
            receiptHash: String(sub.receipt_hash),
            idempotentReplay: true
          };
        }
        throw new CbtLockdownError('CONFLICT', 'This CBT session has already been submitted.', 409);
      }

      const sessRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, input.sessionId]
      );
      if (sessRes.rows.length === 0) throw new CbtLockdownError('NOT_FOUND', 'CBT session not found.', 404);
      const sess = sessRes.rows[0];
      if (sess.application_instance_id && String(sess.application_instance_id) !== input.applicationInstanceId) {
        throw new CbtLockdownError('FORBIDDEN', 'CBT session belongs to a different school application instance.', 403);
      }
      if (principal.role === 'student' && principal.userId && String(sess.student_id) !== principal.userId) {
        throw new CbtLockdownError('FORBIDDEN', 'Students may only submit their own CBT session.', 403);
      }
      if (!['active', 'paused'].includes(String(sess.status)) && input.submissionMode !== 'invigilator_force_submit') {
        throw new CbtLockdownError('SESSION_LOCKED', `Session is '${sess.status}' and cannot be submitted.`, 409);
      }

      const deadlineWithGrace =
        new Date(String(sess.server_deadline_at)).getTime() + (cfg.graceSubmitWindowSeconds || 60) * 1000;
      if (Date.now() > deadlineWithGrace && input.submissionMode === 'candidate_submit') {
        throw new CbtLockdownError('DEADLINE_EXPIRED', 'Server deadline + grace period expired.', 409);
      }

      const answersRes = await client.query<Record<string, unknown>>(
        `SELECT question_id, selected_option, written_response
         FROM production.cbt_candidate_answers
         WHERE tenant_id = $1 AND session_id = $2`,
        [principal.tenantId, input.sessionId]
      );

      let objectiveScore = 0;
      if (sess.variant_id) {
        const varRes = await client.query<{ question_payload: CbtQuestionSpec[] }>(
          `SELECT question_payload FROM production.cbt_exam_variants WHERE tenant_id = $1 AND id = $2`,
          [principal.tenantId, sess.variant_id]
        );
        const questions = varRes.rows[0]?.question_payload || [];
        const answerMap = new Map(answersRes.rows.map(r => [String(r.question_id), r]));
        for (const q of questions) {
          const effectiveType = q.canonicalQuestionType || q.questionType;
          if ((q.questionType === 'objective' || isAutoGradableQuestionType(effectiveType)) && q.correctOption) {
            const ans = answerMap.get(q.id);
            const rawCandidate =
              effectiveType === 'fill_in_the_gap'
                ? String(ans?.written_response || ans?.selected_option || '')
                : String(ans?.selected_option || '');
            if (rawCandidate) {
              const normCandidate = normalizeAnswerForAutoGrading(rawCandidate, effectiveType);
              const normCorrect = normalizeAnswerForAutoGrading(q.correctOption, effectiveType);
              if (normCandidate && normCandidate === normCorrect) {
                objectiveScore += Number(q.marks || 0);
              }
            }
          }
        }
      }

      const snapshot = answersRes.rows;
      const receiptHash = hashSha256(
        `${principal.tenantId}:${sess.id}:${sess.exam_id}:${objectiveScore}:${JSON.stringify(snapshot)}`
      );

      const subRes = await client.query<{ id: string }>(
        `INSERT INTO production.cbt_submissions (
           tenant_id, session_id, exam_id, student_id, idempotency_key,
           submission_mode, objective_score, subjective_score, total_score,
           answer_snapshot, receipt_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $7, $8::jsonb, $9)
         RETURNING id`,
        [
          principal.tenantId,
          sess.id,
          sess.exam_id,
          sess.student_id,
          input.idempotencyKey,
          input.submissionMode || 'candidate_submit',
          objectiveScore,
          JSON.stringify(snapshot),
          receiptHash
        ]
      );

      await client.query(
        `UPDATE production.cbt_candidate_sessions
         SET status = $1, submitted_at = now()
         WHERE tenant_id = $2 AND id = $3`,
        [
          input.submissionMode === 'timer_expired' ? 'auto_submitted' : 'submitted',
          principal.tenantId,
          sess.id
        ]
      );

      return {
        submissionId: subRes.rows[0].id,
        objectiveScore,
        totalScore: objectiveScore,
        receiptHash,
        idempotentReplay: false
      };
    });
  }

  async markAndPublishResults(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      examId: string;
      subjectiveGrades?: Array<{ submissionId: string; subjectiveAwarded: number; rubricNotes?: string }>;
      publish: boolean;
    }
  ) {
    this.assertStaffRole(principal, 'mark or publish CBT examination results');
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      for (const grade of input.subjectiveGrades || []) {
        const subRes = await client.query<{ student_id: string; objective_score: string }>(
          `SELECT student_id, objective_score::text FROM production.cbt_submissions
           WHERE tenant_id = $1 AND exam_id = $2 AND id = $3`,
          [principal.tenantId, input.examId, grade.submissionId]
        );
        if (subRes.rows.length === 0) continue;
        const objective = Number(subRes.rows[0].objective_score);
        const total = objective + grade.subjectiveAwarded;
        await client.query(
          `INSERT INTO production.cbt_marking_records (
             tenant_id, submission_id, exam_id, student_id, marker_user_id,
             subjective_awarded, moderated_score, status, rubric_notes, moderated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'approved', $8, now())
           ON CONFLICT (tenant_id, submission_id) DO UPDATE SET
             subjective_awarded = EXCLUDED.subjective_awarded,
             moderated_score = EXCLUDED.moderated_score,
             status = 'approved',
             moderator_user_id = $5,
             rubric_notes = EXCLUDED.rubric_notes,
             moderated_at = now()`,
          [
            principal.tenantId,
            grade.submissionId,
            input.examId,
            subRes.rows[0].student_id,
            principal.userId || randomUUID(),
            grade.subjectiveAwarded,
            total,
            grade.rubricNotes ?? null
          ]
        );
        await client.query(
          `UPDATE production.cbt_submissions
           SET subjective_score = $1, total_score = $2
           WHERE tenant_id = $3 AND id = $4`,
          [grade.subjectiveAwarded, total, principal.tenantId, grade.submissionId]
        );
      }

      if (!input.publish) {
        return { published: false, examId: input.examId };
      }

      const countRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM production.cbt_submissions WHERE tenant_id = $1 AND exam_id = $2`,
        [principal.tenantId, input.examId]
      );
      const candidateCount = Number(countRes.rows[0]?.cnt || 0);
      const checksum = hashSha256(`${principal.tenantId}:${input.examId}:${candidateCount}:${Date.now()}`);

      await client.query(
        `INSERT INTO production.cbt_result_publications (
           tenant_id, exam_id, published_by, candidate_count, publication_checksum, linked_to_academic_records
         ) VALUES ($1, $2, $3, $4, $5, true)
         ON CONFLICT (tenant_id, exam_id) DO UPDATE SET
           candidate_count = EXCLUDED.candidate_count,
           publication_checksum = EXCLUDED.publication_checksum,
           published_at = now()`,
        [principal.tenantId, input.examId, principal.userId || randomUUID(), candidateCount, checksum]
      );

      await client.query(
        `UPDATE production.cbt_exams SET status = 'closed', updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, input.examId]
      );

      return { published: true, examId: input.examId, candidateCount, publicationChecksum: checksum };
    });
  }

  async listExams(principal: VerifiedTenantPrincipal, applicationInstanceId: string) {
    const role = String(principal.role || '').trim().toLowerCase();
    const isCandidateRole = role === 'student' || role === 'parent' || role === 'guardian';
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        isCandidateRole
          ? `SELECT id, title, subject_id, subject_name, academic_session, term,
                    duration_minutes, total_marks, pass_mark, scheduled_start_at, scheduled_end_at, status,
                    exam_configuration_id, exam_snapshot_id, snapshot_sha256, source_mode
             FROM production.cbt_exams
             WHERE tenant_id = $1 AND application_instance_id = $2
               AND status IN ('published', 'in_progress', 'closed')
             ORDER BY scheduled_start_at DESC`
          : `SELECT id, title, subject_id, subject_name, academic_session, term,
                    duration_minutes, total_marks, pass_mark, scheduled_start_at, scheduled_end_at, status,
                    exam_configuration_id, exam_snapshot_id, snapshot_sha256, source_mode
             FROM production.cbt_exams
             WHERE tenant_id = $1 AND application_instance_id = $2
             ORDER BY scheduled_start_at DESC`,
        [principal.tenantId, applicationInstanceId]
      );
      return res.rows;
    });
  }

  async listInvigilatorSessions(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    examId?: string
  ) {
    this.assertStaffRole(principal, 'view invigilator CBT candidate sessions');
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, exam_id, student_id, status, started_at, server_deadline_at,
                last_heartbeat_at, reconnect_count, violation_count, flagged_for_review, kiosk_mode_attested
         FROM production.cbt_candidate_sessions
         WHERE tenant_id = $1 AND application_instance_id = $2
           AND ($3::uuid IS NULL OR exam_id = $3)
         ORDER BY started_at DESC`,
        [principal.tenantId, applicationInstanceId, examId ?? null]
      );
      return res.rows;
    });
  }

  private mapResultRow(row: Record<string, unknown>): ExamResultRecordDto {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      schoolId: String(row.school_id),
      applicationInstanceId: String(row.application_instance_id),
      examId: String(row.exam_id),
      examConfigurationId: row.exam_configuration_id ? String(row.exam_configuration_id) : null,
      examSnapshotId: row.exam_snapshot_id ? String(row.exam_snapshot_id) : null,
      sessionId: String(row.session_id),
      studentId: String(row.student_id),
      studentName: row.student_name ? String(row.student_name) : null,
      studentEmail: row.student_email ? String(row.student_email) : null,
      objectiveScore: Number(row.objective_score || 0),
      subjectiveScore: Number(row.subjective_score || 0),
      moderationAdjustment: Number(row.moderation_adjustment || 0),
      totalScore: Number(row.total_score || 0),
      maxScore: Number(row.max_score || 100),
      percentage: Number(row.percentage || 0),
      gradeLetter: String(row.grade_letter || 'F9'),
      gradeRemark: String(row.grade_remark || 'Fail'),
      passed: Boolean(row.passed),
      rubricBreakdown: Array.isArray(row.rubric_breakdown)
        ? (row.rubric_breakdown as ExamResultRecordDto['rubricBreakdown'])
        : [],
      examinerNotes: row.examiner_notes ? String(row.examiner_notes) : null,
      moderatorNotes: row.moderator_notes ? String(row.moderator_notes) : null,
      workflowStatus: String(row.workflow_status || 'draft') as ExamResultWorkflowStatus,
      markedBy: row.marked_by ? String(row.marked_by) : null,
      markedAt: row.marked_at ? new Date(String(row.marked_at)).toISOString() : null,
      moderatedBy: row.moderated_by ? String(row.moderated_by) : null,
      moderatedAt: row.moderated_at ? new Date(String(row.moderated_at)).toISOString() : null,
      approvedBy: row.approved_by ? String(row.approved_by) : null,
      approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
      publishedBy: row.published_by ? String(row.published_by) : null,
      publishedAt: row.published_at ? new Date(String(row.published_at)).toISOString() : null,
      resultVersion: Number(row.result_version || 1),
      publicationChecksum: row.publication_checksum ? String(row.publication_checksum) : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString()
    };
  }

  /**
   * Staged Marking Step 1: Examiner records subjective rubric scores against a submitted CBT session,
   * computes deterministic total/percentage/grade/pass-fail, and writes an immutable score audit entry.
   */
  async markSubmission(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      examId: string;
      submissionId: string;
      rubricBreakdown?: Array<{
        questionId: string;
        awardedMarks: number;
        maxMarks: number;
        examinerComment?: string;
      }>;
      subjectiveScore?: number;
      examinerNotes?: string;
      studentName?: string;
      studentEmail?: string;
    }
  ): Promise<ExamResultRecordDto> {
    this.assertStaffRole(principal, 'mark examination submissions');
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const examRes = await client.query<Record<string, unknown>>(
        `SELECT id, school_id, total_marks, pass_mark, exam_configuration_id, exam_snapshot_id
         FROM production.cbt_exams
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [principal.tenantId, input.applicationInstanceId, input.examId]
      );
      if (examRes.rows.length === 0) {
        throw new CbtLockdownError('NOT_FOUND', 'CBT examination not found for this school instance.', 404);
      }
      const exam = examRes.rows[0];

      const subRes = await client.query<Record<string, unknown>>(
        `SELECT id, session_id, student_id, objective_score
         FROM production.cbt_submissions
         WHERE tenant_id = $1 AND exam_id = $2 AND id = $3`,
        [principal.tenantId, input.examId, input.submissionId]
      );
      if (subRes.rows.length === 0) {
        throw new CbtLockdownError('NOT_FOUND', 'Candidate submission not found for this examination.', 404);
      }
      const sub = subRes.rows[0];
      const objectiveScore = Number(sub.objective_score || 0);

      const breakdown = Array.isArray(input.rubricBreakdown) ? input.rubricBreakdown : [];
      for (const item of breakdown) {
        if (item.awardedMarks < 0 || item.awardedMarks > item.maxMarks) {
          throw new CbtLockdownError(
            'VALIDATION_ERROR',
            `Awarded marks (${item.awardedMarks}) for question ${item.questionId} must be between 0 and ${item.maxMarks}.`,
            400
          );
        }
      }

      const subjectiveScore =
        breakdown.length > 0
          ? breakdown.reduce((sum, item) => sum + Number(item.awardedMarks || 0), 0)
          : Math.max(0, Number(input.subjectiveScore ?? 0));
      const maxScore = Math.max(1, Number(exam.total_marks || 100));
      const totalScore = Math.min(maxScore, Number((objectiveScore + subjectiveScore).toFixed(2)));
      const passMarkPct = Number(exam.pass_mark ?? 50);
      const graded = computeDeterministicGrade({
        totalScore,
        maxScore,
        passMarkPercentage: passMarkPct
      });

      const prevRes = await client.query<Record<string, unknown>>(
        `SELECT id, total_score, grade_letter, workflow_status
         FROM production.exam_result_records
         WHERE tenant_id = $1 AND exam_id = $2 AND student_id = $3
         LIMIT 1`,
        [principal.tenantId, input.examId, sub.student_id]
      );
      const prev = prevRes.rows[0];
      if (prev && ['published', 'reissued'].includes(String(prev.workflow_status))) {
        throw new CbtLockdownError(
          'CONFLICT',
          'Published result cannot be overwritten directly via marking. Use the formal appeal/re-marking workflow.',
          409
        );
      }

      const actorId = principal.userId || randomUUID();
      const upsertRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.exam_result_records (
           tenant_id, school_id, application_instance_id, exam_id,
           exam_configuration_id, exam_snapshot_id, session_id, student_id,
           student_name, student_email, objective_score, subjective_score,
           moderation_adjustment, total_score, max_score, percentage,
           grade_letter, grade_remark, passed, rubric_breakdown,
           examiner_notes, workflow_status, marked_by, marked_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12,
           0, $13, $14, $15,
           $16, $17, $18, $19::jsonb,
           $20, 'marked', $21, now()
         )
         ON CONFLICT (tenant_id, exam_id, student_id) DO UPDATE SET
           subjective_score = EXCLUDED.subjective_score,
           total_score = EXCLUDED.total_score,
           percentage = EXCLUDED.percentage,
           grade_letter = EXCLUDED.grade_letter,
           grade_remark = EXCLUDED.grade_remark,
           passed = EXCLUDED.passed,
           rubric_breakdown = EXCLUDED.rubric_breakdown,
           examiner_notes = EXCLUDED.examiner_notes,
           workflow_status = 'marked',
           marked_by = EXCLUDED.marked_by,
           marked_at = now(),
           updated_at = now()
         RETURNING *`,
        [
          principal.tenantId,
          String(exam.school_id),
          input.applicationInstanceId,
          input.examId,
          exam.exam_configuration_id || null,
          exam.exam_snapshot_id || null,
          sub.session_id,
          sub.student_id,
          input.studentName || null,
          input.studentEmail || null,
          objectiveScore,
          subjectiveScore,
          totalScore,
          maxScore,
          graded.percentage,
          graded.gradeLetter,
          graded.remark,
          graded.passed,
          JSON.stringify(breakdown),
          input.examinerNotes || null,
          actorId
        ]
      );

      const saved = this.mapResultRow(upsertRes.rows[0]);

      await client.query(
        `UPDATE production.cbt_submissions
         SET subjective_score = $1, total_score = $2
         WHERE tenant_id = $3 AND id = $4`,
        [subjectiveScore, totalScore, principal.tenantId, input.submissionId]
      );

      await client.query(
        `INSERT INTO production.exam_result_score_audit_logs (
           tenant_id, application_instance_id, result_record_id, exam_id, student_id,
           action, previous_total_score, new_total_score, previous_grade, new_grade,
           reason, actor_user_id, actor_role
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          saved.id,
          input.examId,
          saved.studentId,
          prev ? 'manual_score_update' : 'initial_mark',
          prev ? Number(prev.total_score) : null,
          saved.totalScore,
          prev ? String(prev.grade_letter) : null,
          saved.gradeLetter,
          input.examinerNotes || 'Examiner rubric marking recorded',
          actorId,
          principal.role
        ]
      );

      return saved;
    });
  }

  /**
   * Staged Marking Step 2: Moderator adjusts score with written justification and immutable audit log.
   */
  async moderateSubmission(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      resultRecordId: string;
      moderationAdjustment: number;
      moderatorNotes: string;
    }
  ): Promise<ExamResultRecordDto> {
    this.assertStaffRole(principal, 'moderate examination results');
    if (!input.moderatorNotes || input.moderatorNotes.trim().length < 4) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'Written moderation justification is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, input.resultRecordId]
      );
      if (res.rows.length === 0) {
        throw new CbtLockdownError('NOT_FOUND', 'Examination result record not found.', 404);
      }
      const existing = this.mapResultRow(res.rows[0]);
      if (['published', 'reissued'].includes(existing.workflowStatus)) {
        throw new CbtLockdownError(
          'CONFLICT',
          'Published results cannot be moderated directly. Resolve via formal appeal.',
          409
        );
      }

      const rawNewTotal = existing.objectiveScore + existing.subjectiveScore + Number(input.moderationAdjustment || 0);
      const clampedTotal = Math.max(0, Math.min(existing.maxScore, Number(rawNewTotal.toFixed(2))));
      const graded = computeDeterministicGrade({
        totalScore: clampedTotal,
        maxScore: existing.maxScore
      });
      const actorId = principal.userId || randomUUID();

      const upd = await client.query<Record<string, unknown>>(
        `UPDATE production.exam_result_records
         SET moderation_adjustment = $4,
             total_score = $5,
             percentage = $6,
             grade_letter = $7,
             grade_remark = $8,
             passed = $9,
             moderator_notes = $10,
             workflow_status = 'moderated',
             moderated_by = $11,
             moderated_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          existing.id,
          Number(input.moderationAdjustment || 0),
          clampedTotal,
          graded.percentage,
          graded.gradeLetter,
          graded.remark,
          graded.passed,
          input.moderatorNotes.trim(),
          actorId
        ]
      );
      const updated = this.mapResultRow(upd.rows[0]);

      await client.query(
        `INSERT INTO production.exam_result_score_audit_logs (
           tenant_id, application_instance_id, result_record_id, exam_id, student_id,
           action, previous_total_score, new_total_score, previous_grade, new_grade,
           reason, actor_user_id, actor_role
         ) VALUES ($1, $2, $3, $4, $5, 'moderation_adjustment', $6, $7, $8, $9, $10, $11, $12)`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          updated.id,
          updated.examId,
          updated.studentId,
          existing.totalScore,
          updated.totalScore,
          existing.gradeLetter,
          updated.gradeLetter,
          input.moderatorNotes.trim(),
          actorId,
          principal.role
        ]
      );

      return updated;
    });
  }

  /**
   * Staged Marking Step 3: Results Approval with strict separation of duties (approver !== marker).
   */
  async approveExamResults(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      examId: string;
      approvalNotes?: string;
    }
  ): Promise<{ examId: string; approvedCount: number; results: ExamResultRecordDto[] }> {
    this.assertStaffRole(principal, 'approve examination results');
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const rowsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3
           AND workflow_status IN ('marked', 'moderated')
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, input.examId]
      );
      if (rowsRes.rows.length === 0) {
        throw new CbtLockdownError(
          'CONFLICT',
          'No marked or moderated examination results are awaiting approval for this examination.',
          409
        );
      }

      const approverId = principal.userId || randomUUID();
      for (const row of rowsRes.rows) {
        const sod = assertSeparationOfDuties({
          creatorUserId: row.marked_by ? String(row.marked_by) : null,
          approverUserId: approverId,
          enforce: true,
          actionDescription: `examination results for student ${String(row.student_id)}`
        });
        if (!sod.allowed) {
          throw new CbtLockdownError(
            'SEPARATION_OF_DUTIES_VIOLATION',
            sod.reason || 'Examiner who marked a script cannot approve the same result for publication.',
            403
          );
        }
      }

      const approved: ExamResultRecordDto[] = [];
      for (const row of rowsRes.rows) {
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE production.exam_result_records
           SET workflow_status = 'approved',
               approved_by = $4,
               approved_at = now(),
               updated_at = now()
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
           RETURNING *`,
          [principal.tenantId, input.applicationInstanceId, row.id, approverId]
        );
        const mapped = this.mapResultRow(upd.rows[0]);
        approved.push(mapped);

        await client.query(
          `INSERT INTO production.exam_result_score_audit_logs (
             tenant_id, application_instance_id, result_record_id, exam_id, student_id,
             action, previous_total_score, new_total_score, previous_grade, new_grade,
             reason, actor_user_id, actor_role
           ) VALUES ($1, $2, $3, $4, $5, 'approval', $6, $7, $8, $9, $10, $11, $12)`,
          [
            principal.tenantId,
            input.applicationInstanceId,
            mapped.id,
            mapped.examId,
            mapped.studentId,
            mapped.totalScore,
            mapped.totalScore,
            mapped.gradeLetter,
            mapped.gradeLetter,
            input.approvalNotes || 'Examination results approved for controlled publication',
            approverId,
            principal.role
          ]
        );
      }

      return { examId: input.examId, approvedCount: approved.length, results: approved };
    });
  }

  /**
   * Staged Marking Step 4: Controlled Publication of ONLY approved results with SHA-256 publication checksum.
   */
  async publishApprovedResults(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      examId: string;
    }
  ): Promise<{
    published: true;
    examId: string;
    candidateCount: number;
    publicationChecksum: string;
    results: ExamResultRecordDto[];
  }> {
    this.assertStaffRole(principal, 'publish approved examination results');
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const unapprovedRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM production.exam_result_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3
           AND workflow_status IN ('draft', 'marked', 'moderated')`,
        [principal.tenantId, input.applicationInstanceId, input.examId]
      );
      if (Number(unapprovedRes.rows[0]?.cnt || 0) > 0) {
        throw new CbtLockdownError(
          'CONFLICT',
          'Cannot publish results while unapproved marked/moderated records remain. Complete results approval first.',
          409
        );
      }

      const approvedRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3
           AND workflow_status = 'approved'
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, input.examId]
      );
      if (approvedRes.rows.length === 0) {
        throw new CbtLockdownError(
          'CONFLICT',
          'No approved results are ready for publication for this examination.',
          409
        );
      }

      const publisherId = principal.userId || randomUUID();
      const checksum = hashSha256(
        `${principal.tenantId}:${input.examId}:${approvedRes.rows
          .map(r => `${r.student_id}:${r.total_score}:${r.grade_letter}`)
          .sort()
          .join('|')}`
      );

      const publishedResults: ExamResultRecordDto[] = [];
      for (const row of approvedRes.rows) {
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE production.exam_result_records
           SET workflow_status = 'published',
               published_by = $4,
               published_at = now(),
               publication_checksum = $5,
               updated_at = now()
           WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
           RETURNING *`,
          [principal.tenantId, input.applicationInstanceId, row.id, publisherId, checksum]
        );
        const mapped = this.mapResultRow(upd.rows[0]);
        publishedResults.push(mapped);

        await client.query(
          `INSERT INTO production.exam_result_score_audit_logs (
             tenant_id, application_instance_id, result_record_id, exam_id, student_id,
             action, previous_total_score, new_total_score, previous_grade, new_grade,
             reason, actor_user_id, actor_role
           ) VALUES ($1, $2, $3, $4, $5, 'publication', $6, $7, $8, $9, $10, $11, $12)`,
          [
            principal.tenantId,
            input.applicationInstanceId,
            mapped.id,
            mapped.examId,
            mapped.studentId,
            mapped.totalScore,
            mapped.totalScore,
            mapped.gradeLetter,
            mapped.gradeLetter,
            'Controlled official result publication',
            publisherId,
            principal.role
          ]
        );
      }

      await client.query(
        `INSERT INTO production.cbt_result_publications (
           tenant_id, exam_id, published_by, candidate_count, publication_checksum, linked_to_academic_records
         ) VALUES ($1, $2, $3, $4, $5, true)
         ON CONFLICT (tenant_id, exam_id) DO UPDATE SET
           candidate_count = EXCLUDED.candidate_count,
           publication_checksum = EXCLUDED.publication_checksum,
           published_at = now()`,
        [principal.tenantId, input.examId, publisherId, publishedResults.length, checksum]
      );

      await client.query(
        `UPDATE production.cbt_exams SET status = 'closed', updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, input.examId]
      );

      return {
        published: true,
        examId: input.examId,
        candidateCount: publishedResults.length,
        publicationChecksum: checksum,
        results: publishedResults
      };
    });
  }

  /**
   * Student-Only Authorized Result Retrieval: returns ONLY the authenticated student's own
   * published or reissued result. NEVER returns unpublished results, other students' results,
   * or confidential answer keys / marking schemes.
   */
  async getStudentPublishedResult(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      examId: string;
      studentId?: string;
    }
  ): Promise<ExamResultRecordDto> {
    const requestedStudentId = input.studentId || principal.userId;
    if (!requestedStudentId) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'Verified student identity is required.', 400);
    }
    const role = String(principal.role || '').trim().toLowerCase();
    if (
      (role === 'student' || role === 'parent' || role === 'guardian') &&
      principal.userId &&
      requestedStudentId !== principal.userId
    ) {
      throw new CbtLockdownError(
        'FORBIDDEN',
        'Students may only retrieve their own published examination results.',
        403
      );
    }

    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_records
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND exam_id = $3
           AND student_id = $4
           AND workflow_status IN ('published', 'reissued')
         LIMIT 1`,
        [principal.tenantId, input.applicationInstanceId, input.examId, requestedStudentId]
      );
      if (res.rows.length === 0) {
        throw new CbtLockdownError(
          'NOT_FOUND',
          'Published examination result is not available for this candidate.',
          404
        );
      }
      const result = this.mapResultRow(res.rows[0]);
      // Strip internal moderator notes from student view
      return {
        ...result,
        moderatorNotes: null
      };
    });
  }

  async listExamResultsForStaff(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    examId: string
  ): Promise<ExamResultRecordDto[]> {
    this.assertStaffRole(principal, 'list school examination results');
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3
         ORDER BY total_score DESC, created_at ASC`,
        [principal.tenantId, applicationInstanceId, examId]
      );
      return res.rows.map(r => this.mapResultRow(r));
    });
  }

  /**
   * Formal Result Appeal / Re-marking Submission.
   */
  async submitResultAppeal(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      resultRecordId: string;
      reason: string;
    }
  ): Promise<ExamResultAppealDto> {
    if (!input.reason || input.reason.trim().length < 8) {
      throw new CbtLockdownError(
        'VALIDATION_ERROR',
        'A detailed written reason (at least 8 characters) is required to submit a result appeal.',
        400
      );
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, input.resultRecordId]
      );
      if (res.rows.length === 0) {
        throw new CbtLockdownError('NOT_FOUND', 'Examination result record not found.', 404);
      }
      const record = this.mapResultRow(res.rows[0]);
      const role = String(principal.role || '').trim().toLowerCase();
      if (role === 'student' && principal.userId && record.studentId !== principal.userId) {
        throw new CbtLockdownError('FORBIDDEN', 'Students may only appeal their own published results.', 403);
      }
      if (!['published', 'reissued'].includes(record.workflowStatus)) {
        throw new CbtLockdownError('CONFLICT', 'Only published examination results can be appealed.', 409);
      }

      const appealRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.exam_result_appeals (
           tenant_id, application_instance_id, result_record_id, exam_id,
           student_id, reason, status, original_score
         ) VALUES ($1, $2, $3, $4, $5, $6, 'submitted', $7)
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          record.id,
          record.examId,
          record.studentId,
          input.reason.trim(),
          record.totalScore
        ]
      );

      await client.query(
        `UPDATE production.exam_result_records
         SET workflow_status = 'under_appeal', updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [principal.tenantId, input.applicationInstanceId, record.id]
      );

      const a = appealRes.rows[0];
      return {
        id: String(a.id),
        tenantId: String(a.tenant_id),
        applicationInstanceId: String(a.application_instance_id),
        resultRecordId: String(a.result_record_id),
        examId: String(a.exam_id),
        studentId: String(a.student_id),
        reason: String(a.reason),
        status: String(a.status) as ExamResultAppealDto['status'],
        originalScore: Number(a.original_score),
        revisedScore: a.revised_score !== null && a.revised_score !== undefined ? Number(a.revised_score) : null,
        reviewerUserId: a.reviewer_user_id ? String(a.reviewer_user_id) : null,
        resolutionNotes: a.resolution_notes ? String(a.resolution_notes) : null,
        submittedAt: new Date(String(a.submitted_at)).toISOString(),
        resolvedAt: a.resolved_at ? new Date(String(a.resolved_at)).toISOString() : null
      };
    });
  }

  /**
   * Formal Result Appeal Resolution: recalculates deterministic grade, bumps result_version,
   * sets status to 'reissued' (or restores 'published' if dismissed), and appends immutable audit log.
   */
  async resolveResultAppeal(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      appealId: string;
      decision: 'upheld_score_changed' | 'dismissed';
      revisedScore?: number;
      resolutionNotes: string;
    }
  ): Promise<{ appeal: ExamResultAppealDto; result: ExamResultRecordDto }> {
    this.assertStaffRole(principal, 'resolve examination result appeals');
    if (!input.resolutionNotes || input.resolutionNotes.trim().length < 4) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'Written appeal resolution notes are required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const appealRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_appeals
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, input.appealId]
      );
      if (appealRes.rows.length === 0) {
        throw new CbtLockdownError('NOT_FOUND', 'Result appeal not found.', 404);
      }
      const appealRow = appealRes.rows[0];
      if (!['submitted', 'under_review'].includes(String(appealRow.status))) {
        throw new CbtLockdownError('CONFLICT', 'This appeal has already been resolved.', 409);
      }

      const recRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_records
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, appealRow.result_record_id]
      );
      if (recRes.rows.length === 0) {
        throw new CbtLockdownError('NOT_FOUND', 'Associated examination result record not found.', 404);
      }
      const existing = this.mapResultRow(recRes.rows[0]);
      const reviewerId = principal.userId || randomUUID();

      let finalScore = existing.totalScore;
      let nextStatus: ExamResultWorkflowStatus = 'published';
      let nextVersion = existing.resultVersion;
      if (input.decision === 'upheld_score_changed') {
        if (typeof input.revisedScore !== 'number' || !Number.isFinite(input.revisedScore)) {
          throw new CbtLockdownError('VALIDATION_ERROR', 'revisedScore is required when upholding a score change.', 400);
        }
        finalScore = Math.max(0, Math.min(existing.maxScore, Number(input.revisedScore.toFixed(2))));
        nextStatus = 'reissued';
        nextVersion = existing.resultVersion + 1;
      }

      const graded = computeDeterministicGrade({
        totalScore: finalScore,
        maxScore: existing.maxScore
      });
      const newChecksum = hashSha256(
        `${principal.tenantId}:${existing.examId}:${existing.studentId}:${finalScore}:v${nextVersion}`
      );

      const updRec = await client.query<Record<string, unknown>>(
        `UPDATE production.exam_result_records
         SET total_score = $4,
             percentage = $5,
             grade_letter = $6,
             grade_remark = $7,
             passed = $8,
             workflow_status = $9,
             result_version = $10,
             publication_checksum = $11,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          existing.id,
          finalScore,
          graded.percentage,
          graded.gradeLetter,
          graded.remark,
          graded.passed,
          nextStatus,
          nextVersion,
          newChecksum
        ]
      );
      const updatedResult = this.mapResultRow(updRec.rows[0]);

      const updAppeal = await client.query<Record<string, unknown>>(
        `UPDATE production.exam_result_appeals
         SET status = $4,
             revised_score = $5,
             reviewer_user_id = $6,
             resolution_notes = $7,
             resolved_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          appealRow.id,
          input.decision,
          finalScore,
          reviewerId,
          input.resolutionNotes.trim()
        ]
      );

      await client.query(
        `INSERT INTO production.exam_result_score_audit_logs (
           tenant_id, application_instance_id, result_record_id, exam_id, student_id,
           action, previous_total_score, new_total_score, previous_grade, new_grade,
           reason, actor_user_id, actor_role
         ) VALUES ($1, $2, $3, $4, $5, 'appeal_resolution', $6, $7, $8, $9, $10, $11, $12)`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          updatedResult.id,
          updatedResult.examId,
          updatedResult.studentId,
          existing.totalScore,
          updatedResult.totalScore,
          existing.gradeLetter,
          updatedResult.gradeLetter,
          `${input.decision}: ${input.resolutionNotes.trim()}`,
          reviewerId,
          principal.role
        ]
      );

      const a = updAppeal.rows[0];
      return {
        appeal: {
          id: String(a.id),
          tenantId: String(a.tenant_id),
          applicationInstanceId: String(a.application_instance_id),
          resultRecordId: String(a.result_record_id),
          examId: String(a.exam_id),
          studentId: String(a.student_id),
          reason: String(a.reason),
          status: String(a.status) as ExamResultAppealDto['status'],
          originalScore: Number(a.original_score),
          revisedScore: a.revised_score !== null && a.revised_score !== undefined ? Number(a.revised_score) : null,
          reviewerUserId: a.reviewer_user_id ? String(a.reviewer_user_id) : null,
          resolutionNotes: a.resolution_notes ? String(a.resolution_notes) : null,
          submittedAt: new Date(String(a.submitted_at)).toISOString(),
          resolvedAt: a.resolved_at ? new Date(String(a.resolved_at)).toISOString() : null
        },
        result: updatedResult
      };
    });
  }

  async listExamResultAuditLogs(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    examId: string
  ): Promise<ExamResultScoreAuditDto[]> {
    this.assertStaffRole(principal, 'inspect immutable examination score audit logs');
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.exam_result_score_audit_logs
         WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3
         ORDER BY created_at ASC`,
        [principal.tenantId, applicationInstanceId, examId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        applicationInstanceId: String(r.application_instance_id),
        resultRecordId: String(r.result_record_id),
        examId: String(r.exam_id),
        studentId: String(r.student_id),
        action: String(r.action) as ExamResultScoreAuditDto['action'],
        previousTotalScore:
          r.previous_total_score !== null && r.previous_total_score !== undefined
            ? Number(r.previous_total_score)
            : null,
        newTotalScore: Number(r.new_total_score),
        previousGrade: r.previous_grade ? String(r.previous_grade) : null,
        newGrade: String(r.new_grade),
        reason: String(r.reason),
        actorUserId: String(r.actor_user_id),
        actorRole: String(r.actor_role),
        createdAt: new Date(String(r.created_at)).toISOString()
      }));
    });
  }
}
