import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { FeatureLifecycleError, FeatureLifecycleService } from '../features/featureLifecycleService';
import type { SecureCbtLockdownConfigSettings } from '../../packages/shared-types/src/reusableFeatures';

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
      | 'SECRET_UNAVAILABLE',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'CbtLockdownError';
  }
}

export interface CbtQuestionSpec {
  id: string;
  prompt: string;
  questionType: 'objective' | 'subjective';
  options?: string[];
  correctOption?: string;
  marks: number;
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
      questions: CbtQuestionSpec[];
      eligibleStudentIds: string[];
      requiresDualApproval?: boolean;
    }
  ) {
    if (!input.title.trim() || !Array.isArray(input.questions) || input.questions.length === 0) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'Exam title and at least one question are required.', 400);
    }
    const startMs = Date.parse(input.scheduledStartAt);
    const endMs = Date.parse(input.scheduledEndAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'scheduledEndAt must be strictly after scheduledStartAt.', 400);
    }
    const totalMarks = input.questions.reduce((sum, q) => sum + Number(q.marks || 0), 0);
    if (totalMarks <= 0) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'Total exam marks must be positive.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const examRes = await client.query<Record<string, any>>(
        `INSERT INTO production.cbt_exams (
           tenant_id, application_instance_id, school_id, title,
           subject_id, subject_name, class_id, academic_session, term,
           duration_minutes, total_marks, pass_mark, scheduled_start_at, scheduled_end_at,
           status, lockdown_policy, requires_dual_approval, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::timestamptz,
                   'pending_dual_approval', $15::jsonb, $16, $17)
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          input.title.trim(),
          input.subjectId,
          input.subjectName,
          input.classId ?? null,
          input.academicSession,
          input.term,
          input.durationMinutes,
          totalMarks,
          input.passMark,
          new Date(startMs).toISOString(),
          new Date(endMs).toISOString(),
          JSON.stringify(cfg),
          input.requiresDualApproval ?? cfg.requireDualReleaseApproval ?? true,
          principal.userId || randomUUID()
        ]
      );
      const examId = String(examRes.rows[0].id);

      const sanitizedQuestions = input.questions.map(q => ({
        id: q.id,
        prompt: q.prompt,
        questionType: q.questionType,
        options: q.options ?? [],
        marks: q.marks,
        correctOption: q.correctOption ?? null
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
        durationMinutes: input.durationMinutes,
        eligibleCount: input.eligibleStudentIds.length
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
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const examRes = await client.query<Record<string, any>>(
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
    const fingerprintHash = hashSha256(input.deviceFingerprint.trim());

    const result = await withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const examRes = await client.query<Record<string, any>>(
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
      const startWindow = new Date(exam.scheduled_start_at).getTime();
      const endWindow = new Date(exam.scheduled_end_at).getTime();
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

      const existingRes = await client.query<Record<string, any>>(
        `SELECT * FROM production.cbt_candidate_sessions
         WHERE tenant_id = $1 AND exam_id = $2 AND student_id = $3 AND status IN ('active', 'paused')
         FOR UPDATE`,
        [principal.tenantId, input.examId, input.studentId]
      );

      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];
        if (existing.device_fingerprint_hash !== fingerprintHash) {
          return {
            __conflict: true as const,
            existingSessionId: String(existing.id)
          };
        }

        const reconnectRes = await client.query<Record<string, any>>(
          `UPDATE production.cbt_candidate_sessions
           SET reconnect_count = reconnect_count + 1, last_heartbeat_at = now()
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [principal.tenantId, existing.id]
        );
        const deadlineSec = Math.floor(new Date(reconnectRes.rows[0].server_deadline_at).getTime() / 1000);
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
          serverDeadlineAt: new Date(reconnectRes.rows[0].server_deadline_at).toISOString(),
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
        marks: q.marks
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
        serverDeadlineAt: serverDeadline.toISOString(),
        questions,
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
      const sessRes = await client.query<Record<string, any>>(
        `SELECT * FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, input.sessionId]
      );
      if (sessRes.rows.length === 0) throw new CbtLockdownError('NOT_FOUND', 'CBT session not found.', 404);
      const sess = sessRes.rows[0];
      if (sess.status !== 'active') {
        throw new CbtLockdownError('SESSION_LOCKED', `Session is '${sess.status}' and cannot save answers.`, 409);
      }
      const deadlineWithGrace =
        new Date(sess.server_deadline_at).getTime() + (cfg.graceSubmitWindowSeconds || 60) * 1000;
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
    return withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const sessRes = await client.query<Record<string, any>>(
        `SELECT * FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, input.sessionId]
      );
      if (sessRes.rows.length === 0) throw new CbtLockdownError('NOT_FOUND', 'CBT session not found.', 404);
      const sess = sessRes.rows[0];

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
    if (!input.reason || input.reason.trim().length < 3) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'Invigilator reason is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const sessRes = await client.query<Record<string, any>>(
        `SELECT * FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, input.sessionId]
      );
      if (sessRes.rows.length === 0) throw new CbtLockdownError('NOT_FOUND', 'CBT session not found.', 404);
      const sess = sessRes.rows[0];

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
      idempotencyKey: string;
      submissionMode?: 'candidate_submit' | 'timer_expired' | 'invigilator_force_submit';
    }
  ) {
    if (!input.idempotencyKey.trim()) {
      throw new CbtLockdownError('VALIDATION_ERROR', 'idempotencyKey is required for CBT submission.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const existingSub = await client.query<Record<string, any>>(
        `SELECT * FROM production.cbt_submissions
         WHERE tenant_id = $1 AND session_id = $2`,
        [principal.tenantId, input.sessionId]
      );
      if (existingSub.rows.length > 0) {
        const sub = existingSub.rows[0];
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

      const sessRes = await client.query<Record<string, any>>(
        `SELECT * FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, input.sessionId]
      );
      if (sessRes.rows.length === 0) throw new CbtLockdownError('NOT_FOUND', 'CBT session not found.', 404);
      const sess = sessRes.rows[0];
      if (!['active', 'paused'].includes(String(sess.status)) && input.submissionMode !== 'invigilator_force_submit') {
        throw new CbtLockdownError('SESSION_LOCKED', `Session is '${sess.status}' and cannot be submitted.`, 409);
      }

      const deadlineWithGrace =
        new Date(sess.server_deadline_at).getTime() + (cfg.graceSubmitWindowSeconds || 60) * 1000;
      if (Date.now() > deadlineWithGrace && input.submissionMode === 'candidate_submit') {
        throw new CbtLockdownError('DEADLINE_EXPIRED', 'Server deadline + grace period expired.', 409);
      }

      const answersRes = await client.query<Record<string, any>>(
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
          if (q.questionType === 'objective' && q.correctOption) {
            const ans = answerMap.get(q.id);
            if (ans?.selected_option && ans.selected_option === q.correctOption) {
              objectiveScore += Number(q.marks || 0);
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
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, any>>(
        `SELECT id, title, subject_id, subject_name, academic_session, term,
                duration_minutes, total_marks, pass_mark, scheduled_start_at, scheduled_end_at, status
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
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, any>>(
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
}
