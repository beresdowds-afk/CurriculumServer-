import { randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { FeatureLifecycleError, FeatureLifecycleService } from '../features/featureLifecycleService';
import type { CentralAiGatewayService } from '../ai/gatewayService';
import type { AuthenticatedAiCaller } from '../ai/types';

export class RemedialEngineError extends Error {
  constructor(
    public readonly code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN' | 'FEATURE_NOT_ENABLED',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'RemedialEngineError';
  }
}

export interface RemedialMasteryPolicy {
  masteryThresholdPercent: number;
  maxAttemptsBeforeEscalation: number;
  requireTeacherInterventionApproval: boolean;
  enableAiInterventionDrafts: boolean;
  reassessmentCooldownHours: number;
  allowMasteryOverrideWithAudit: boolean;
}

export interface RemedialLearningGap {
  id: string;
  studentId: string;
  subjectId: string;
  subjectName: string;
  topicId: string;
  topicTitle: string;
  prerequisiteGap: string | null;
  misconceptionSummary: string;
  severity: 'low' | 'moderate' | 'high' | 'critical';
  masteryStatus: string;
  baselinePercentage: number;
  latestPercentage: number;
  attemptCount: number;
  detectedAt: string;
  updatedAt: string;
}

export interface RemedialIntervention {
  id: string;
  gapId: string;
  studentId: string;
  title: string;
  strategySummary: string;
  practiceTasks: Array<{ title: string; instructions: string; targetMinutes?: number }>;
  aiGenerated: boolean;
  aiRequestId: string | null;
  approvalStatus: 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'superseded';
  createdBy: string;
  reviewedBy: string | null;
  reviewNotes: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface RemedialAssignment {
  id: string;
  interventionId: string;
  gapId: string;
  studentId: string;
  status: 'assigned' | 'in_progress' | 'completed' | 'overdue';
  dueAt: string | null;
  submissionNotes: string | null;
  completedAt: string | null;
  createdAt: string;
}

const DEFAULT_POLICY: RemedialMasteryPolicy = {
  masteryThresholdPercent: 70,
  maxAttemptsBeforeEscalation: 3,
  requireTeacherInterventionApproval: true,
  enableAiInterventionDrafts: true,
  reassessmentCooldownHours: 12,
  allowMasteryOverrideWithAudit: true
};

function classifySeverity(percentage: number): 'low' | 'moderate' | 'high' | 'critical' {
  if (percentage < 40) return 'critical';
  if (percentage < 55) return 'high';
  if (percentage < 65) return 'moderate';
  return 'low';
}

export class AdaptiveRemedialService {
  private readonly featureService: FeatureLifecycleService;

  constructor(
    private readonly pool: DatabasePool,
    private readonly centralAiGateway?: CentralAiGatewayService
  ) {
    this.featureService = new FeatureLifecycleService(pool);
  }

  private async ensureActive(client: DatabaseClient, tenantId: string, instanceId: string) {
    try {
      return await this.featureService.assertInstanceFeatureActive(
        client,
        tenantId,
        instanceId,
        'adaptive_remedial_engine'
      );
    } catch (err) {
      if (err instanceof FeatureLifecycleError) {
        throw new RemedialEngineError('FEATURE_NOT_ENABLED', err.message, err.httpStatus);
      }
      throw err;
    }
  }

  private async getPolicyTx(
    client: DatabaseClient,
    tenantId: string,
    instanceId: string
  ): Promise<RemedialMasteryPolicy> {
    const res = await client.query<Record<string, unknown>>(
      `SELECT * FROM production.remedial_mastery_policies WHERE tenant_id = $1 AND application_instance_id = $2`,
      [tenantId, instanceId]
    );
    if (res.rows.length === 0) return DEFAULT_POLICY;
    const row = res.rows[0];
    return {
      masteryThresholdPercent: Number(row.mastery_threshold_percent),
      maxAttemptsBeforeEscalation: Number(row.max_attempts_before_escalation),
      requireTeacherInterventionApproval: Boolean(row.require_teacher_intervention_approval),
      enableAiInterventionDrafts: Boolean(row.enable_ai_intervention_drafts),
      reassessmentCooldownHours: Number(row.reassessment_cooldown_hours),
      allowMasteryOverrideWithAudit: Boolean(row.allow_mastery_override_with_audit)
    };
  }

  async getPolicy(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<RemedialMasteryPolicy> {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      return this.getPolicyTx(client, principal.tenantId, applicationInstanceId);
    });
  }

  async upsertPolicy(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      policy: Partial<RemedialMasteryPolicy>;
    }
  ): Promise<RemedialMasteryPolicy> {
    const threshold = input.policy.masteryThresholdPercent ?? DEFAULT_POLICY.masteryThresholdPercent;
    const maxAttempts = input.policy.maxAttemptsBeforeEscalation ?? DEFAULT_POLICY.maxAttemptsBeforeEscalation;
    const cooldown = input.policy.reassessmentCooldownHours ?? DEFAULT_POLICY.reassessmentCooldownHours;
    if (threshold < 40 || threshold > 100) {
      throw new RemedialEngineError('VALIDATION_ERROR', 'Mastery threshold must be between 40 and 100.', 400);
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
      throw new RemedialEngineError('VALIDATION_ERROR', 'Max attempts before escalation must be between 1 and 10.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      await client.query(
        `INSERT INTO production.remedial_mastery_policies (
           tenant_id, application_instance_id, school_id,
           mastery_threshold_percent, max_attempts_before_escalation,
           require_teacher_intervention_approval, enable_ai_intervention_drafts,
           reassessment_cooldown_hours, allow_mastery_override_with_audit, updated_by, updated_at
         ) VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8, $9, now())
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           mastery_threshold_percent = EXCLUDED.mastery_threshold_percent,
           max_attempts_before_escalation = EXCLUDED.max_attempts_before_escalation,
           enable_ai_intervention_drafts = EXCLUDED.enable_ai_intervention_drafts,
           reassessment_cooldown_hours = EXCLUDED.reassessment_cooldown_hours,
           allow_mastery_override_with_audit = EXCLUDED.allow_mastery_override_with_audit,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          threshold,
          maxAttempts,
          input.policy.enableAiInterventionDrafts ?? true,
          cooldown,
          input.policy.allowMasteryOverrideWithAudit ?? true,
          principal.userId || null
        ]
      );
      return this.getPolicyTx(client, principal.tenantId, input.applicationInstanceId);
    });
  }

  async recordStudentEvidence(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      studentId: string;
      subjectId: string;
      subjectName: string;
      topicId: string;
      topicTitle: string;
      sourceType: 'manual_assessment' | 'assignment' | 'quiz' | 'classwork' | 'diagnostic' | 'external_import';
      sourceRefId?: string;
      scoreObtained: number;
      maxScore: number;
      misconceptionTags?: string[];
      prerequisiteGap?: string;
      teacherNotes?: string;
    }
  ): Promise<{ evidenceId: string; percentage: number; gapDetected: boolean; gap: RemedialLearningGap | null }> {
    if (!input.studentId || !input.subjectId || !input.topicId || input.maxScore <= 0 || input.scoreObtained < 0 || input.scoreObtained > input.maxScore) {
      throw new RemedialEngineError('VALIDATION_ERROR', 'Valid studentId, subjectId, topicId, and bounded scores are required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const policy = await this.getPolicyTx(client, principal.tenantId, input.applicationInstanceId);

      const evRes = await client.query<{ id: string; percentage: string }>(
        `INSERT INTO production.remedial_student_evidence (
           tenant_id, application_instance_id, school_id, student_id,
           subject_id, subject_name, topic_id, topic_title,
           source_type, source_ref_id, score_obtained, max_score,
           misconception_tags, teacher_notes, recorded_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], $14, $15)
         RETURNING id, percentage::text`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          input.studentId,
          input.subjectId,
          input.subjectName,
          input.topicId,
          input.topicTitle,
          input.sourceType,
          input.sourceRefId ?? null,
          input.scoreObtained,
          input.maxScore,
          input.misconceptionTags ?? [],
          input.teacherNotes ?? null,
          principal.userId || randomUUID()
        ]
      );
      const evidenceId = evRes.rows[0].id;
      const percentage = Number(evRes.rows[0].percentage);
      const gapDetected = percentage < policy.masteryThresholdPercent;

      if (!gapDetected) {
        return { evidenceId, percentage, gapDetected: false, gap: null };
      }

      const severity = classifySeverity(percentage);
      const tagsLabel = (input.misconceptionTags || []).join(', ');
      const misconceptionSummary = tagsLabel
        ? `Scored ${percentage}% (< ${policy.masteryThresholdPercent}% mastery threshold). Key misconceptions: ${tagsLabel}.`
        : `Scored ${percentage}% (< ${policy.masteryThresholdPercent}% mastery threshold) on ${input.topicTitle}.`;

      const gapRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.remedial_learning_gaps (
           tenant_id, application_instance_id, school_id, student_id,
           subject_id, subject_name, topic_id, topic_title,
           prerequisite_gap, misconception_summary, severity, mastery_status,
           baseline_percentage, latest_percentage, attempt_count, evidence_ids
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'gap_detected', $12, $12, 1, ARRAY[$13::uuid])
         ON CONFLICT (tenant_id, application_instance_id, student_id, subject_id, topic_id) DO UPDATE SET
           prerequisite_gap = COALESCE(EXCLUDED.prerequisite_gap, production.remedial_learning_gaps.prerequisite_gap),
           misconception_summary = EXCLUDED.misconception_summary,
           severity = EXCLUDED.severity,
           latest_percentage = EXCLUDED.latest_percentage,
           evidence_ids = array_append(production.remedial_learning_gaps.evidence_ids, $13::uuid),
           updated_at = now()
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          input.studentId,
          input.subjectId,
          input.subjectName,
          input.topicId,
          input.topicTitle,
          input.prerequisiteGap ?? null,
          misconceptionSummary,
          severity,
          percentage,
          evidenceId
        ]
      );

      return {
        evidenceId,
        percentage,
        gapDetected: true,
        gap: mapGapRow(gapRes.rows[0])
      };
    });
  }

  async listGaps(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    filters?: { studentId?: string; masteryStatus?: string }
  ): Promise<RemedialLearningGap[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.remedial_learning_gaps
         WHERE tenant_id = $1 AND application_instance_id = $2
           AND ($3::uuid IS NULL OR student_id = $3)
           AND ($4::text IS NULL OR mastery_status = $4)
         ORDER BY updated_at DESC`,
        [principal.tenantId, applicationInstanceId, filters?.studentId ?? null, filters?.masteryStatus ?? null]
      );
      return res.rows.map(mapGapRow);
    });
  }

  async draftIntervention(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      gapId: string;
      useAi: boolean;
      aiCaller?: AuthenticatedAiCaller;
      manualTitle?: string;
      manualStrategySummary?: string;
      manualPracticeTasks?: Array<{ title: string; instructions: string; targetMinutes?: number }>;
    }
  ): Promise<RemedialIntervention> {
    let aiGenerated = false;
    let aiRequestId: string | null = null;
    let title = input.manualTitle?.trim() || '';
    let strategySummary = input.manualStrategySummary?.trim() || '';
    let practiceTasks = input.manualPracticeTasks || [];

    const gap = await withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const policy = await this.getPolicyTx(client, principal.tenantId, input.applicationInstanceId);
      if (input.useAi && !policy.enableAiInterventionDrafts) {
        throw new RemedialEngineError('FORBIDDEN', 'AI intervention drafting is disabled by school remedial policy.', 403);
      }
      const gapRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.remedial_learning_gaps WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [principal.tenantId, input.applicationInstanceId, input.gapId]
      );
      if (gapRes.rows.length === 0) {
        throw new RemedialEngineError('NOT_FOUND', 'Learning gap was not found.', 404);
      }
      return mapGapRow(gapRes.rows[0]);
    });

    if (input.useAi) {
      if (!this.centralAiGateway || !input.aiCaller) {
        throw new RemedialEngineError(
          'CONFLICT',
          'Central AI Gateway is not configured for adaptive remedial drafting.',
          503
        );
      }
      // Execute exclusively through Central AI Gateway (fails closed if GEMINI_API_KEY/ADC missing)
      const aiResponse = await this.centralAiGateway.execute<{
        title?: string;
        strategySummary?: string;
        practiceTasks?: Array<{ title: string; instructions: string; targetMinutes?: number }>;
        rawText?: string;
      }>({
        caller: input.aiCaller,
        envelope: {
          applicationId: 'CURRICULUM_FLOW',
          capability: 'ASSESSMENT_SUPPORT',
          taskType: 'adaptive_remedial',
          tenantId: principal.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          payload: {
            subjectName: gap.subjectName,
            topicTitle: gap.topicTitle,
            prerequisiteGap: gap.prerequisiteGap,
            misconceptionSummary: gap.misconceptionSummary,
            latestPercentage: gap.latestPercentage,
            severity: gap.severity
          }
        }
      });
      aiGenerated = true;
      aiRequestId = aiResponse.requestId;
      title = aiResponse.data?.title || `Remedial Plan: ${gap.topicTitle}`;
      strategySummary = aiResponse.data?.strategySummary || (aiResponse.data?.rawText ?? 'Targeted remedial intervention');
      practiceTasks = Array.isArray(aiResponse.data?.practiceTasks) ? aiResponse.data.practiceTasks : [];
    } else if (!title || !strategySummary) {
      throw new RemedialEngineError('VALIDATION_ERROR', 'Manual intervention title and strategySummary are required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.remedial_interventions (
           tenant_id, application_instance_id, school_id, gap_id, student_id,
           title, strategy_summary, practice_tasks, ai_generated, ai_request_id,
           approval_status, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, 'pending_approval', $11)
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          gap.id,
          gap.studentId,
          title,
          strategySummary,
          JSON.stringify(practiceTasks),
          aiGenerated,
          aiRequestId,
          principal.userId || randomUUID()
        ]
      );
      await client.query(
        `UPDATE production.remedial_learning_gaps
         SET mastery_status = CASE WHEN mastery_status = 'gap_detected' THEN 'intervention_drafted' ELSE mastery_status END,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, gap.id]
      );
      return mapInterventionRow(res.rows[0]);
    });
  }

  async reviewIntervention(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      interventionId: string;
      decision: 'approve' | 'reject';
      editedTitle?: string;
      editedStrategySummary?: string;
      reviewNotes?: string;
    }
  ): Promise<RemedialIntervention> {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const nextStatus = input.decision === 'approve' ? 'approved' : 'rejected';
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.remedial_interventions
         SET approval_status = $1,
             title = COALESCE($2, title),
             strategy_summary = COALESCE($3, strategy_summary),
             reviewed_by = $4,
             review_notes = $5,
             reviewed_at = now(),
             updated_at = now()
         WHERE tenant_id = $6 AND application_instance_id = $7 AND id = $8
         RETURNING *`,
        [
          nextStatus,
          input.editedTitle?.trim() || null,
          input.editedStrategySummary?.trim() || null,
          principal.userId || randomUUID(),
          input.reviewNotes ?? null,
          principal.tenantId,
          input.applicationInstanceId,
          input.interventionId
        ]
      );
      if (res.rows.length === 0) {
        throw new RemedialEngineError('NOT_FOUND', 'Remedial intervention was not found.', 404);
      }
      return mapInterventionRow(res.rows[0]);
    });
  }

  async assignIntervention(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      interventionId: string;
      dueAt?: string;
    }
  ): Promise<RemedialAssignment> {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const intRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.remedial_interventions
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [principal.tenantId, input.applicationInstanceId, input.interventionId]
      );
      if (intRes.rows.length === 0) {
        throw new RemedialEngineError('NOT_FOUND', 'Intervention not found.', 404);
      }
      const intervention = mapInterventionRow(intRes.rows[0]);
      if (intervention.approvalStatus !== 'approved') {
        throw new RemedialEngineError(
          'CONFLICT',
          'Teachers must approve an intervention before assigning it to a student.',
          409
        );
      }
      const assignRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.remedial_assignments (
           tenant_id, application_instance_id, school_id, intervention_id,
           gap_id, student_id, assigned_by, status, due_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'assigned', $8::timestamptz)
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          intervention.id,
          intervention.gapId,
          intervention.studentId,
          principal.userId || randomUUID(),
          input.dueAt ?? null
        ]
      );
      await client.query(
        `UPDATE production.remedial_learning_gaps
         SET mastery_status = 'in_progress', updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, intervention.gapId]
      );
      return mapAssignmentRow(assignRes.rows[0]);
    });
  }

  async completeAssignment(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      assignmentId: string;
      submissionNotes?: string;
    }
  ): Promise<RemedialAssignment> {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.remedial_assignments
         SET status = 'completed',
             submission_notes = COALESCE($1, submission_notes),
             completed_at = now(),
             updated_at = now()
         WHERE tenant_id = $2 AND application_instance_id = $3 AND id = $4
         RETURNING *`,
        [input.submissionNotes ?? null, principal.tenantId, input.applicationInstanceId, input.assignmentId]
      );
      if (res.rows.length === 0) {
        throw new RemedialEngineError('NOT_FOUND', 'Remedial assignment not found.', 404);
      }
      const assignment = mapAssignmentRow(res.rows[0]);
      await client.query(
        `UPDATE production.remedial_learning_gaps
         SET mastery_status = 'awaiting_reassessment', updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND mastery_status = 'in_progress'`,
        [principal.tenantId, assignment.gapId]
      );
      return assignment;
    });
  }

  async recordReassessment(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      gapId: string;
      assignmentId?: string;
      scoreObtained: number;
      maxScore: number;
      evaluatorNotes?: string;
    }
  ): Promise<{ reassessmentId: string; percentage: number; passedMastery: boolean; nextGapStatus: string }> {
    if (input.maxScore <= 0 || input.scoreObtained < 0 || input.scoreObtained > input.maxScore) {
      throw new RemedialEngineError('VALIDATION_ERROR', 'Valid bounded reassessment scores are required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const policy = await this.getPolicyTx(client, principal.tenantId, input.applicationInstanceId);

      const gapRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.remedial_learning_gaps
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, input.gapId]
      );
      if (gapRes.rows.length === 0) {
        throw new RemedialEngineError('NOT_FOUND', 'Learning gap not found.', 404);
      }
      const gap = mapGapRow(gapRes.rows[0]);
      const attemptNumber = gap.attemptCount + 1;
      const percentage = Number(((input.scoreObtained / input.maxScore) * 100).toFixed(2));
      const passedMastery = percentage >= policy.masteryThresholdPercent;
      const escalated = !passedMastery && attemptNumber >= policy.maxAttemptsBeforeEscalation;
      const nextGapStatus = passedMastery ? 'mastered' : escalated ? 'escalated' : 'in_progress';

      const reRes = await client.query<{ id: string }>(
        `INSERT INTO production.remedial_reassessments (
           tenant_id, application_instance_id, school_id, gap_id, assignment_id,
           student_id, attempt_number, score_obtained, max_score,
           passed_mastery, escalated, evaluator_notes, recorded_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          gap.id,
          input.assignmentId ?? null,
          gap.studentId,
          attemptNumber,
          input.scoreObtained,
          input.maxScore,
          passedMastery,
          escalated,
          input.evaluatorNotes ?? null,
          principal.userId || randomUUID()
        ]
      );

      await client.query(
        `UPDATE production.remedial_learning_gaps
         SET attempt_count = $1,
             latest_percentage = $2,
             mastery_status = $3,
             severity = $4,
             updated_at = now()
         WHERE tenant_id = $5 AND id = $6`,
        [attemptNumber, percentage, nextGapStatus, classifySeverity(percentage), principal.tenantId, gap.id]
      );

      return {
        reassessmentId: reRes.rows[0].id,
        percentage,
        passedMastery,
        nextGapStatus
      };
    });
  }

  async overrideMastery(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      gapId: string;
      newStatus: 'mastered' | 'escalated' | 'in_progress';
      justification: string;
    }
  ): Promise<RemedialLearningGap> {
    if (!input.justification || input.justification.trim().length < 5) {
      throw new RemedialEngineError('VALIDATION_ERROR', 'Audit justification of at least 5 characters is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const policy = await this.getPolicyTx(client, principal.tenantId, input.applicationInstanceId);
      if (!policy.allowMasteryOverrideWithAudit) {
        throw new RemedialEngineError('FORBIDDEN', 'Mastery progression overrides are disabled by policy.', 403);
      }
      const gapRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.remedial_learning_gaps
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId, input.gapId]
      );
      if (gapRes.rows.length === 0) {
        throw new RemedialEngineError('NOT_FOUND', 'Learning gap not found.', 404);
      }
      const prevStatus = String(gapRes.rows[0].mastery_status);
      const studentId = String(gapRes.rows[0].student_id);

      await client.query(
        `INSERT INTO production.remedial_mastery_overrides (
           tenant_id, application_instance_id, gap_id, student_id,
           previous_status, new_status, justification, overridden_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.gapId,
          studentId,
          prevStatus,
          input.newStatus,
          input.justification.trim(),
          principal.userId || randomUUID()
        ]
      );

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.remedial_learning_gaps
         SET mastery_status = $1, updated_at = now()
         WHERE tenant_id = $2 AND id = $3
         RETURNING *`,
        [input.newStatus === 'mastered' ? 'overridden' : input.newStatus, principal.tenantId, input.gapId]
      );
      return mapGapRow(updated.rows[0]);
    });
  }

  async getAnalytics(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<{
    totalGaps: number;
    byStatus: Record<string, number>;
    bySeverity: Record<string, number>;
    averageBaselinePercent: number;
    averageLatestPercent: number;
    interventionsPendingApproval: number;
  }> {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const gapsRes = await client.query<Record<string, unknown>>(
        `SELECT mastery_status, severity, baseline_percentage, latest_percentage
         FROM production.remedial_learning_gaps
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );
      const pendingRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM production.remedial_interventions
         WHERE tenant_id = $1 AND application_instance_id = $2 AND approval_status = 'pending_approval'`,
        [principal.tenantId, applicationInstanceId]
      );

      const byStatus: Record<string, number> = {};
      const bySeverity: Record<string, number> = {};
      let sumBase = 0;
      let sumLatest = 0;
      for (const row of gapsRes.rows) {
        const st = String(row.mastery_status);
        const sv = String(row.severity);
        byStatus[st] = (byStatus[st] || 0) + 1;
        bySeverity[sv] = (bySeverity[sv] || 0) + 1;
        sumBase += Number(row.baseline_percentage || 0);
        sumLatest += Number(row.latest_percentage || 0);
      }
      const totalGaps = gapsRes.rows.length;
      return {
        totalGaps,
        byStatus,
        bySeverity,
        averageBaselinePercent: totalGaps > 0 ? Number((sumBase / totalGaps).toFixed(2)) : 0,
        averageLatestPercent: totalGaps > 0 ? Number((sumLatest / totalGaps).toFixed(2)) : 0,
        interventionsPendingApproval: Number(pendingRes.rows[0]?.cnt || 0)
      };
    });
  }
}

function mapGapRow(row: Record<string, unknown>): RemedialLearningGap {
  return {
    id: String(row.id),
    studentId: String(row.student_id),
    subjectId: String(row.subject_id),
    subjectName: String(row.subject_name),
    topicId: String(row.topic_id),
    topicTitle: String(row.topic_title),
    prerequisiteGap: row.prerequisite_gap ? String(row.prerequisite_gap) : null,
    misconceptionSummary: String(row.misconception_summary),
    severity: row.severity as RemedialLearningGap['severity'],
    masteryStatus: String(row.mastery_status),
    baselinePercentage: Number(row.baseline_percentage),
    latestPercentage: Number(row.latest_percentage),
    attemptCount: Number(row.attempt_count || 0),
    detectedAt: new Date(String(row.detected_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapInterventionRow(row: Record<string, unknown>): RemedialIntervention {
  return {
    id: String(row.id),
    gapId: String(row.gap_id),
    studentId: String(row.student_id),
    title: String(row.title),
    strategySummary: String(row.strategy_summary),
    practiceTasks: Array.isArray(row.practice_tasks) ? row.practice_tasks : [],
    aiGenerated: Boolean(row.ai_generated),
    aiRequestId: row.ai_request_id ? String(row.ai_request_id) : null,
    approvalStatus: row.approval_status as RemedialIntervention['approvalStatus'],
    createdBy: String(row.created_by),
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewNotes: row.review_notes ? String(row.review_notes) : null,
    reviewedAt: row.reviewed_at ? new Date(String(row.reviewed_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

function mapAssignmentRow(row: Record<string, unknown>): RemedialAssignment {
  return {
    id: String(row.id),
    interventionId: String(row.intervention_id),
    gapId: String(row.gap_id),
    studentId: String(row.student_id),
    status: row.status as RemedialAssignment['status'],
    dueAt: row.due_at ? new Date(String(row.due_at)).toISOString() : null,
    submissionNotes: row.submission_notes ? String(row.submission_notes) : null,
    completedAt: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}
