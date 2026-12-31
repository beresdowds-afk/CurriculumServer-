import { randomUUID } from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { TEST_CONTROL_PLANE_SECRET } from '../db/testSupport';
import type { AuthenticatedAiCaller } from '../ai/types';

process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

export interface MockReusableFeaturesState {
  setConfigs: Array<{ tenantId: string }>;
  instanceFeatureStates: Array<Record<string, unknown>>;
  instanceFeatureEvents: Array<Record<string, unknown>>;
  remedialPolicies: Array<Record<string, unknown>>;
  remedialEvidence: Array<Record<string, unknown>>;
  remedialGaps: Array<Record<string, unknown>>;
  remedialInterventions: Array<Record<string, unknown>>;
  remedialAssignments: Array<Record<string, unknown>>;
  remedialReassessments: Array<Record<string, unknown>>;
  remedialOverrides: Array<Record<string, unknown>>;
  schoolAiConfigs: Array<Record<string, unknown>>;
  aiGatewayRequests: Array<Record<string, unknown>>;
  platformAiProvider: Record<string, unknown>;
  cbtExams: Array<Record<string, unknown>>;
  cbtVariants: Array<Record<string, unknown>>;
  cbtEligibility: Array<Record<string, unknown>>;
  cbtApprovals: Array<Record<string, unknown>>;
  cbtSessions: Array<Record<string, unknown>>;
  cbtAnswers: Array<Record<string, unknown>>;
  cbtIncidents: Array<Record<string, unknown>>;
  cbtInvigilatorActions: Array<Record<string, unknown>>;
  cbtSubmissions: Array<Record<string, unknown>>;
  cbtMarkingRecords: Array<Record<string, unknown>>;
  cbtPublications: Array<Record<string, unknown>>;
  examResultRecords: Array<Record<string, unknown>>;
  examResultScoreAuditLogs: Array<Record<string, unknown>>;
  examResultAppeals: Array<Record<string, unknown>>;
  instanceExamSnapshots: Array<Record<string, unknown>>;
  feeSchedules: Array<Record<string, unknown>>;
  studentInvoices: Array<Record<string, unknown>>;
  invoiceLineItems: Array<Record<string, unknown>>;
  allocationRules: Array<Record<string, unknown>>;
  allocationRuleApprovals: Array<Record<string, unknown>>;
  pspTransactions: Array<Record<string, unknown>>;
  pspSplitDistributions: Array<Record<string, unknown>>;
  webhookEvents: Array<Record<string, unknown>>;
  webhookDeadLetters: Array<Record<string, unknown>>;
  ledgerJournals: Array<Record<string, unknown>>;
  ledgerEntries: Array<Record<string, unknown>>;
  chartOfAccounts: Array<Record<string, unknown>>;
  glJournalEntries: Array<Record<string, unknown>>;
  glJournalLines: Array<Record<string, unknown>>;
  reconciliations: Array<Record<string, unknown>>;
  refunds: Array<Record<string, unknown>>;
  receipts: Array<Record<string, unknown>>;
  guardianBindings: Array<Record<string, unknown>>;
  guardianPermissions: Array<Record<string, unknown>>;
  students: Array<Record<string, unknown>>;
  medicalProfiles: Array<Record<string, unknown>>;
  gateEvents: Array<Record<string, unknown>>;
  authorizedPickups: Array<Record<string, unknown>>;
  logisticsGuardianStudents: Array<Record<string, unknown>>;
  logisticsPickupAuths: Array<Record<string, unknown>>;
  pickupPasses: Array<Record<string, unknown>>;
  emergencyReleases: Array<Record<string, unknown>>;
}

export function buildTestTenantPrincipal(
  tenantId: string,
  userId = '10000000-0000-4000-8000-000000000001',
  role = 'principal'
): VerifiedTenantPrincipal {
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      role,
      appId: 'app_curriculum_flow',
      schoolName: 'Test Academy',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'curriculum_platform',
      storageNamespace: tenantId,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      userId,
      email: `${role}@academy.test`,
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      tokenSignature: 'test-tenant-sig',
      permissions: []
    }
  });
}

export function buildTestPlatformPrincipal(email = 'owner@curriculum-server.test'): VerifiedTenantPrincipal {
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'platform-control-plane',
      role: 'super_admin',
      appId: 'curriculum-server-control-plane',
      schoolName: 'Curriculum Server',
      subscriptionTier: 'platform',
      status: 'ACTIVE',
      databaseName: 'curriculum_platform',
      storageNamespace: 'control-plane',
      issuer: 'CurriculumServer-ControlPlane',
      audience: 'platform-control-plane',
      userId: '99999999-0000-4000-8000-000000000001',
      email,
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      tokenSignature: 'test-platform-sig',
      permissions: ['super_admin']
    }
  });
}

export function buildTestAiCaller(
  tenantId: string,
  applicationInstanceId: string,
  userId = '10000000-0000-4000-8000-000000000001',
  role = 'teacher'
): AuthenticatedAiCaller {
  return {
    callerType: 'tenant_user',
    userId,
    email: `${role}@academy.test`,
    role,
    tenantId,
    applicationInstanceId,
    verifiedPrincipal: buildTestTenantPrincipal(tenantId, userId, role),
    permissions: ['ai.gateway.read', 'ai.curriculum.generate', 'ai.tutor.use', 'remedial.interventions.manage']
  };
}

export function createMockReusableFeaturesPool(): {
  pool: DatabasePool;
  state: MockReusableFeaturesState;
} {
  const state: MockReusableFeaturesState = {
    setConfigs: [],
    instanceFeatureStates: [],
    instanceFeatureEvents: [],
    remedialPolicies: [],
    remedialEvidence: [],
    remedialGaps: [],
    remedialInterventions: [],
    remedialAssignments: [],
    remedialReassessments: [],
    remedialOverrides: [],
    schoolAiConfigs: [],
    aiGatewayRequests: [],
    platformAiProvider: {
      provider_id: 'GOOGLE_GEMINI',
      display_name: 'Google Gemini (Central AI Gateway)',
      enabled: true,
      default_fast_model: 'gemini-3.1-flash-lite',
      default_standard_model: 'gemini-4-hydrogen',
      default_reasoning_model: 'gemini-4-hydrogen',
      fallback_model: 'gemini-3.1-flash-lite',
      fallback_enabled: true,
      global_rate_limit_rpm: 600,
      estimated_cost_per_1k_input_usd: 0.0001,
      estimated_cost_per_1k_output_usd: 0.0004,
      updated_at: new Date()
    },
    cbtExams: [],
    cbtVariants: [],
    cbtEligibility: [],
    cbtApprovals: [],
    cbtSessions: [],
    cbtAnswers: [],
    cbtIncidents: [],
    cbtInvigilatorActions: [],
    cbtSubmissions: [],
    cbtMarkingRecords: [],
    cbtPublications: [],
    examResultRecords: [],
    examResultScoreAuditLogs: [],
    examResultAppeals: [],
    instanceExamSnapshots: [],
    feeSchedules: [],
    studentInvoices: [],
    invoiceLineItems: [],
    allocationRules: [],
    allocationRuleApprovals: [],
    pspTransactions: [],
    pspSplitDistributions: [],
    webhookEvents: [],
    webhookDeadLetters: [],
    ledgerJournals: [],
    ledgerEntries: [],
    chartOfAccounts: [],
    glJournalEntries: [],
    glJournalLines: [],
    reconciliations: [],
    refunds: [],
    receipts: [],
    guardianBindings: [],
    guardianPermissions: [],
    students: [],
    medicalProfiles: [],
    gateEvents: [],
    authorizedPickups: [],
    logisticsGuardianStudents: [],
    logisticsPickupAuths: [],
    pickupPasses: [],
    emergencyReleases: []
  };

  const qr = <R extends QueryResultRow>(rows: R[], command = 'SELECT', rowCount = rows.length): QueryResult<R> => ({
    rows,
    rowCount,
    command,
    oid: 0,
    fields: []
  });

  const query = async <R extends QueryResultRow = QueryResultRow>(
    rawSql: string,
    values: unknown[] = []
  ): Promise<QueryResult<R>> => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return qr<R>([], sql, 0);
    }
    if (sql.startsWith("SELECT set_config('app.tenant_id'")) {
      state.setConfigs.push({ tenantId: String(values[0] || '') });
      return qr<R>([], 'SELECT', 1);
    }

    // ---- Readiness table check ----
    if (sql.includes('SELECT to_regclass(tbl)::text AS regclass FROM unnest($1::text[])')) {
      const tbls = (values[0] as string[]) || [];
      return qr<R>(tbls.map(tbl => ({ regclass: tbl })) as unknown as R[]);
    }

    // ---- Feature Lifecycle ----
    if (sql.includes('FROM production.instance_feature_states WHERE tenant_id = $1 AND application_instance_id = $2 AND feature_id = $3')) {
      const row = state.instanceFeatureStates.find(
        r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.feature_id === values[2]
      );
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.instance_feature_states WHERE tenant_id = $1 AND application_instance_id = $2')) {
      const rows = state.instanceFeatureStates
        .filter(r => r.tenant_id === values[0] && r.application_instance_id === values[1])
        .sort((a, b) => String(a.feature_id).localeCompare(String(b.feature_id)));
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.instance_feature_states')) {
      const idx = state.instanceFeatureStates.findIndex(
        r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.feature_id === values[2]
      );
      const existing = idx >= 0 ? state.instanceFeatureStates[idx] : null;
      const nextState = String(values[6]);
      const rec = {
        tenant_id: values[0],
        application_instance_id: values[1],
        feature_id: values[2],
        school_id: values[3],
        template_id: values[4],
        template_version: values[5],
        lifecycle_state: nextState,
        entitled: Boolean(values[7]),
        enabled: Boolean(values[8]),
        config_json: typeof values[9] === 'string' ? JSON.parse(values[9]) : values[9],
        config_version: Number(values[10]),
        dependency_snapshot: values[11],
        readiness_evidence: values[12],
        degraded_reason: values[13],
        suspended_reason: values[14],
        retention_policy_on_disable: 'preserve_tenant_data_read_locked',
        installed_at: existing?.installed_at ?? (['installed', 'configured', 'entitled', 'enabled', 'operational', 'degraded'].includes(nextState) ? new Date() : null),
        configured_at: ['configured', 'enabled', 'operational'].includes(nextState) ? new Date() : (existing?.configured_at ?? null),
        activated_at: ['enabled', 'operational'].includes(nextState) ? new Date() : (existing?.activated_at ?? null),
        updated_at: new Date()
      };
      if (idx >= 0) state.instanceFeatureStates[idx] = rec;
      else state.instanceFeatureStates.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.instance_feature_events')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        feature_id: values[2],
        from_state: values[3],
        to_state: values[4],
        action: values[5],
        actor_user_id: values[6],
        reason: values[7],
        metadata: typeof values[8] === 'string' ? JSON.parse(values[8]) : (values[8] || {}),
        created_at: new Date()
      };
      state.instanceFeatureEvents.unshift(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('FROM production.instance_feature_events')) {
      const rows = state.instanceFeatureEvents.filter(
        e => e.tenant_id === values[0] && e.application_instance_id === values[1] && (!values[2] || e.feature_id === values[2])
      );
      return qr<R>(rows as unknown as R[]);
    }

    // ---- Adaptive Remedial Engine ----
    if (sql.includes('FROM production.remedial_mastery_policies')) {
      const row = state.remedialPolicies.find(r => r.tenant_id === values[0] && r.application_instance_id === values[1]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.remedial_mastery_policies')) {
      const idx = state.remedialPolicies.findIndex(r => r.tenant_id === values[0] && r.application_instance_id === values[1]);
      const rec = {
        tenant_id: values[0],
        application_instance_id: values[1],
        school_id: values[2],
        mastery_threshold_percent: Number(values[3]),
        max_attempts_before_escalation: Number(values[4]),
        require_teacher_intervention_approval: true,
        enable_ai_intervention_drafts: Boolean(values[5]),
        reassessment_cooldown_hours: Number(values[6]),
        allow_mastery_override_with_audit: Boolean(values[7]),
        updated_by: values[8],
        updated_at: new Date()
      };
      if (idx >= 0) state.remedialPolicies[idx] = rec;
      else state.remedialPolicies.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.remedial_student_evidence')) {
      const scoreObtained = Number(values[10]);
      const maxScore = Number(values[11]);
      const pct = Number(((scoreObtained / maxScore) * 100).toFixed(2));
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        school_id: values[2],
        student_id: values[3],
        subject_id: values[4],
        subject_name: values[5],
        topic_id: values[6],
        topic_title: values[7],
        source_type: values[8],
        source_ref_id: values[9],
        score_obtained: scoreObtained,
        max_score: maxScore,
        percentage: String(pct),
        misconception_tags: values[12],
        teacher_notes: values[13],
        recorded_by: values[14]
      };
      state.remedialEvidence.push(rec);
      return qr<R>([{ id: rec.id, percentage: rec.percentage } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.remedial_learning_gaps')) {
      const idx = state.remedialGaps.findIndex(
        g => g.tenant_id === values[0] && g.application_instance_id === values[1] &&
          g.student_id === values[3] && g.subject_id === values[4] && g.topic_id === values[6]
      );
      if (idx >= 0) {
        const g = state.remedialGaps[idx];
        g.prerequisite_gap = values[8] ?? g.prerequisite_gap;
        g.misconception_summary = values[9];
        g.severity = values[10];
        g.latest_percentage = Number(values[11]);
        g.evidence_ids = [...(Array.isArray(g.evidence_ids) ? g.evidence_ids : []), values[12]];
        g.updated_at = new Date();
        return qr<R>([g as unknown as R], 'INSERT', 1);
      }
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        school_id: values[2],
        student_id: values[3],
        subject_id: values[4],
        subject_name: values[5],
        topic_id: values[6],
        topic_title: values[7],
        prerequisite_gap: values[8],
        misconception_summary: values[9],
        severity: values[10],
        mastery_status: 'gap_detected',
        baseline_percentage: Number(values[11]),
        latest_percentage: Number(values[11]),
        attempt_count: 1,
        evidence_ids: [values[12]],
        detected_at: new Date(),
        updated_at: new Date()
      };
      state.remedialGaps.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('FROM production.remedial_learning_gaps WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3')) {
      const g = state.remedialGaps.find(r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.id === values[2]);
      return qr<R>((g ? [g] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.remedial_learning_gaps')) {
      const rows = state.remedialGaps.filter(g => {
        if (g.tenant_id !== values[0] || g.application_instance_id !== values[1]) return false;
        if (values.length > 2 && values[2] && g.student_id !== values[2]) return false;
        if (values.length > 3 && values[3] && g.mastery_status !== values[3]) return false;
        return true;
      });
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.remedial_interventions')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        school_id: values[2],
        gap_id: values[3],
        student_id: values[4],
        title: values[5],
        strategy_summary: values[6],
        practice_tasks: typeof values[7] === 'string' ? JSON.parse(values[7]) : values[7],
        ai_generated: Boolean(values[8]),
        ai_request_id: values[9],
        approval_status: 'pending_approval',
        created_by: values[10],
        reviewed_by: null,
        review_notes: null,
        reviewed_at: null,
        created_at: new Date()
      };
      state.remedialInterventions.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('UPDATE production.remedial_interventions SET approval_status = $1')) {
      const rec = state.remedialInterventions.find(
        i => i.tenant_id === values[5] && i.application_instance_id === values[6] && i.id === values[7]
      );
      if (!rec) return qr<R>([], 'UPDATE', 0);
      rec.approval_status = values[0];
      if (values[1]) rec.title = values[1];
      if (values[2]) rec.strategy_summary = values[2];
      rec.reviewed_by = values[3];
      rec.review_notes = values[4];
      rec.reviewed_at = new Date();
      return qr<R>([rec as unknown as R], 'UPDATE', 1);
    }
    if (sql.includes('FROM production.remedial_interventions WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3')) {
      const rec = state.remedialInterventions.find(i => i.tenant_id === values[0] && i.application_instance_id === values[1] && i.id === values[2]);
      return qr<R>((rec ? [rec] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.remedial_interventions')) {
      const cnt = state.remedialInterventions.filter(
        i => i.tenant_id === values[0] && i.application_instance_id === values[1] && i.approval_status === 'pending_approval'
      ).length;
      return qr<R>([{ cnt: String(cnt) } as unknown as R]);
    }
    if (sql.startsWith('INSERT INTO production.remedial_assignments')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        school_id: values[2],
        intervention_id: values[3],
        gap_id: values[4],
        student_id: values[5],
        assigned_by: values[6],
        status: 'assigned',
        due_at: values[7],
        submission_notes: null,
        completed_at: null,
        created_at: new Date()
      };
      state.remedialAssignments.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('UPDATE production.remedial_assignments SET status = \'completed\'')) {
      const rec = state.remedialAssignments.find(
        a => a.tenant_id === values[1] && a.application_instance_id === values[2] && a.id === values[3]
      );
      if (!rec) return qr<R>([], 'UPDATE', 0);
      rec.status = 'completed';
      if (values[0]) rec.submission_notes = values[0];
      rec.completed_at = new Date();
      return qr<R>([rec as unknown as R], 'UPDATE', 1);
    }
    if (sql.startsWith('INSERT INTO production.remedial_reassessments')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        school_id: values[2],
        gap_id: values[3],
        assignment_id: values[4],
        student_id: values[5],
        attempt_number: values[6],
        score_obtained: values[7],
        max_score: values[8],
        passed_mastery: values[9],
        escalated: values[10],
        evaluator_notes: values[11],
        recorded_by: values[12]
      };
      state.remedialReassessments.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.remedial_mastery_overrides')) {
      state.remedialOverrides.push({
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        gap_id: values[2],
        student_id: values[3],
        previous_status: values[4],
        new_status: values[5],
        justification: values[6],
        overridden_by: values[7]
      });
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.startsWith('UPDATE production.remedial_learning_gaps SET mastery_status = CASE')) {
      const g = state.remedialGaps.find(r => r.tenant_id === values[0] && r.id === values[1]);
      if (g && g.mastery_status === 'gap_detected') g.mastery_status = 'intervention_drafted';
      return qr<R>([], 'UPDATE', g ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.remedial_learning_gaps SET mastery_status = \'in_progress\'')) {
      const g = state.remedialGaps.find(r => r.tenant_id === values[0] && r.id === values[1]);
      if (g) g.mastery_status = 'in_progress';
      return qr<R>([], 'UPDATE', g ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.remedial_learning_gaps SET mastery_status = \'awaiting_reassessment\'')) {
      const g = state.remedialGaps.find(r => r.tenant_id === values[0] && r.id === values[1]);
      if (g && g.mastery_status === 'in_progress') g.mastery_status = 'awaiting_reassessment';
      return qr<R>([], 'UPDATE', g ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.remedial_learning_gaps SET attempt_count =')) {
      const g = state.remedialGaps.find(r => r.tenant_id === values[4] && r.id === values[5]);
      if (g) {
        g.attempt_count = Number(values[0]);
        g.latest_percentage = Number(values[1]);
        g.mastery_status = String(values[2]);
        g.severity = String(values[3]);
      }
      return qr<R>([], 'UPDATE', g ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.remedial_learning_gaps SET mastery_status = $1')) {
      const g = state.remedialGaps.find(r => r.tenant_id === values[1] && r.id === values[2]);
      if (!g) return qr<R>([], 'UPDATE', 0);
      g.mastery_status = String(values[0]);
      return qr<R>([g as unknown as R], 'UPDATE', 1);
    }

    // ---- AI Advisor & Platform Admin ----
    if (sql.includes('FROM production.school_ai_configurations')) {
      const row = state.schoolAiConfigs.find(c => c.tenant_id === values[0] && c.application_instance_id === values[1]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.school_ai_configurations')) {
      const idx = state.schoolAiConfigs.findIndex(c => c.tenant_id === values[0] && c.application_instance_id === values[1]);
      const rec = {
        tenant_id: values[0],
        application_instance_id: values[1],
        school_id: values[2],
        curriculum_standard: values[3],
        default_model_tier: values[4],
        monthly_token_budget: Number(values[5]),
        soft_cap_percent: Number(values[6]),
        require_teacher_review_for_lesson_drafts: Boolean(values[7]),
        enable_student_policy_tutor: Boolean(values[8]),
        require_parent_consent_for_minor_tutoring: Boolean(values[9]),
        allowed_capabilities: ['LESSON_GENERATION', 'CURRICULUM_CONTENT_GENERATION', 'ASSESSMENT_SUPPORT'],
        updated_by: values[10],
        updated_at: new Date()
      };
      if (idx >= 0) state.schoolAiConfigs[idx] = rec;
      else state.schoolAiConfigs.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (
      sql.includes('FROM production.ai_gateway_requests') &&
      (sql.includes('WHERE r.tenant_id = $1') || sql.includes('WHERE tenant_id = $1'))
    ) {
      const rows = state.aiGatewayRequests.filter(r => r.tenant_id === values[0]);
      const tokens = rows.reduce((s, r) => s + Number(r.total_tokens || 0), 0);
      const fails = rows.filter(r => r.status !== 'completed' && r.status !== 'succeeded').length;
      return qr<R>([{ tokens: String(tokens), reqs: String(rows.length), fails: String(fails), est_cost: '0', ver_cost: null } as unknown as R]);
    }
    if (sql.includes('FROM control_plane.ai_platform_provider_configs')) {
      return qr<R>([state.platformAiProvider as unknown as R]);
    }
    if (sql.startsWith('UPDATE control_plane.ai_platform_provider_configs SET')) {
      if (values[0] !== null) state.platformAiProvider.enabled = values[0];
      if (values[1] !== null) state.platformAiProvider.default_fast_model = values[1];
      if (values[2] !== null) state.platformAiProvider.default_standard_model = values[2];
      if (values[3] !== null) state.platformAiProvider.default_reasoning_model = values[3];
      if (values[4] !== null) state.platformAiProvider.fallback_model = values[4];
      if (values[5] !== null) state.platformAiProvider.fallback_enabled = values[5];
      if (values[6] !== null) state.platformAiProvider.global_rate_limit_rpm = values[6];
      state.platformAiProvider.updated_at = new Date();
      return qr<R>([state.platformAiProvider as unknown as R], 'UPDATE', 1);
    }
    if (sql.startsWith('INSERT INTO control_plane.ai_platform_admin_audit_logs')) {
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.includes('FROM production.ai_gateway_requests') && sql.includes('total_requests')) {
      const rows = state.aiGatewayRequests;
      const succ = rows.filter(r => r.status === 'completed' || r.status === 'succeeded').length;
      return qr<R>([{
        total_requests: String(rows.length),
        succeeded_requests: String(succ),
        failed_requests: String(rows.length - succ),
        prompt_tokens: String(rows.reduce((s, r) => s + Number(r.prompt_tokens || 0), 0)),
        candidates_tokens: String(rows.reduce((s, r) => s + Number(r.candidates_tokens || 0), 0)),
        total_tokens: String(rows.reduce((s, r) => s + Number(r.total_tokens || 0), 0)),
        avg_latency_ms: '120.00',
        recorded_estimated_cost_usd: '0',
        verified_provider_cost_usd: null
      } as unknown as R]);
    }
    if (
      sql.includes('FROM production.ai_gateway_requests') &&
      (sql.includes("WHERE status NOT IN ('completed', 'succeeded')") || sql.includes("WHERE status <> 'succeeded'"))
    ) {
      return qr<R>(state.aiGatewayRequests.filter(r => r.status !== 'completed' && r.status !== 'succeeded') as unknown as R[]);
    }

    // ---- Secure CBT Lockdown ----
    if (sql.startsWith('INSERT INTO production.cbt_exams')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        school_id: values[2],
        title: values[3],
        subject_id: values[4],
        subject_name: values[5],
        class_id: values[6],
        academic_session: values[7],
        term: values[8],
        duration_minutes: Number(values[9]),
        total_marks: Number(values[10]),
        pass_mark: Number(values[11]),
        scheduled_start_at: values[12],
        scheduled_end_at: values[13],
        status: 'pending_dual_approval',
        lockdown_policy: typeof values[14] === 'string' ? JSON.parse(values[14]) : values[14],
        requires_dual_approval: Boolean(values[15]),
        created_by: values[16],
        exam_configuration_id: values[17] ?? null,
        exam_snapshot_id: values[18] ?? null,
        snapshot_sha256: values[19] ?? null,
        source_mode: values[20] ?? 'legacy_inline'
      };
      state.cbtExams.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.cbt_exam_variants')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        exam_id: values[1],
        variant_code: 'V1',
        question_payload: typeof values[2] === 'string' ? JSON.parse(values[2]) : values[2],
        answer_key_hash: values[3],
        created_at: new Date()
      };
      state.cbtVariants.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.cbt_exam_eligibility')) {
      const exists = state.cbtEligibility.some(e => e.tenant_id === values[0] && e.exam_id === values[1] && e.student_id === values[2]);
      if (!exists) {
        state.cbtEligibility.push({
          tenant_id: values[0],
          exam_id: values[1],
          student_id: values[2],
          eligible: true,
          accommodations_extra_minutes: 0
        });
      }
      return qr<R>([], 'INSERT', exists ? 0 : 1);
    }
    if (sql.includes('FROM production.cbt_exams WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3')) {
      const row = state.cbtExams.find(e => e.tenant_id === values[0] && e.application_instance_id === values[1] && e.id === values[2]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes("FROM production.cbt_exams WHERE tenant_id = $1 AND application_instance_id = $2 AND status IN ('published', 'in_progress', 'closed')")) {
      return qr<R>(
        state.cbtExams.filter(
          e =>
            e.tenant_id === values[0] &&
            e.application_instance_id === values[1] &&
            ['published', 'in_progress', 'closed'].includes(String(e.status))
        ) as unknown as R[]
      );
    }
    if (sql.includes('FROM production.cbt_exams WHERE tenant_id = $1 AND application_instance_id = $2')) {
      return qr<R>(state.cbtExams.filter(e => e.tenant_id === values[0] && e.application_instance_id === values[1]) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.cbt_exam_approvals')) {
      const exists = state.cbtApprovals.some(
        a => a.tenant_id === values[0] && a.exam_id === values[1] && a.approver_user_id === values[2]
      );
      if (!exists) {
        state.cbtApprovals.push({
          id: randomUUID(),
          tenant_id: values[0],
          exam_id: values[1],
          approver_user_id: values[2],
          approver_role: values[3],
          decision: 'approved',
          notes: values[4]
        });
      }
      return qr<R>([], 'INSERT', exists ? 0 : 1);
    }
    if (sql.includes('FROM production.cbt_exam_approvals')) {
      const cnt = state.cbtApprovals.filter(
        a => a.tenant_id === values[0] && a.exam_id === values[1] && a.decision === 'approved'
      ).length;
      return qr<R>([{ cnt: String(cnt) } as unknown as R]);
    }
    if (sql.startsWith('UPDATE production.cbt_exams SET status = $1')) {
      const ex = state.cbtExams.find(e => e.tenant_id === values[2] && e.id === values[3]);
      if (ex) ex.status = values[0];
      return qr<R>([], 'UPDATE', ex ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.cbt_exams SET status = 'cancelled'")) {
      const ex = state.cbtExams.find(e => e.tenant_id === values[1] && e.id === values[2]);
      if (ex) { ex.status = 'cancelled'; ex.cancelled_reason = values[0]; }
      return qr<R>([], 'UPDATE', ex ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.cbt_exams SET status = 'in_progress'")) {
      const ex = state.cbtExams.find(e => e.tenant_id === values[0] && e.id === values[1] && e.status === 'published');
      if (ex) ex.status = 'in_progress';
      return qr<R>([], 'UPDATE', ex ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.cbt_exams SET status = 'closed'")) {
      const ex = state.cbtExams.find(e => e.tenant_id === values[0] && e.id === values[1]);
      if (ex) ex.status = 'closed';
      return qr<R>([], 'UPDATE', ex ? 1 : 0);
    }
    if (sql.includes('FROM production.cbt_exam_eligibility')) {
      const row = state.cbtEligibility.find(e => e.tenant_id === values[0] && e.exam_id === values[1] && e.student_id === values[2]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes("FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND exam_id = $2 AND student_id = $3 AND status IN ('active', 'paused')")) {
      const rows = state.cbtSessions.filter(
        s => s.tenant_id === values[0] && s.exam_id === values[1] && s.student_id === values[2] && ['active', 'paused'].includes(String(s.status))
      );
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes('FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND exam_id = $2 AND student_id = $3')) {
      const rows = state.cbtSessions
        .filter(s => s.tenant_id === values[0] && s.exam_id === values[1] && s.student_id === values[2])
        .sort((a, b) => new Date(String(b.started_at || 0)).getTime() - new Date(String(a.started_at || 0)).getTime());
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes('FROM production.instance_exam_snapshots')) {
      const rows = state.instanceExamSnapshots.filter(
        s =>
          s.tenant_id === values[0] &&
          s.application_instance_id === values[1] &&
          (s.id === values[2] || s.exam_configuration_id === values[2]) &&
          s.publication_status === 'published'
      );
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes('FROM production.cbt_candidate_sessions WHERE tenant_id = $1 AND id = $2')) {
      const row = state.cbtSessions.find(s => s.tenant_id === values[0] && s.id === values[1]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.cbt_candidate_sessions')) {
      const rows = state.cbtSessions.filter(
        s => s.tenant_id === values[0] && s.application_instance_id === values[1] && (!values[2] || s.exam_id === values[2])
      );
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes('FROM production.cbt_exam_variants WHERE tenant_id = $1 AND exam_id = $2')) {
      const row = state.cbtVariants.find(v => v.tenant_id === values[0] && v.exam_id === values[1]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.cbt_exam_variants WHERE tenant_id = $1 AND id = $2')) {
      const row = state.cbtVariants.find(v => v.tenant_id === values[0] && v.id === values[1]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.cbt_candidate_sessions')) {
      const rec = {
        tenant_id: values[0],
        id: values[1],
        application_instance_id: values[2],
        exam_id: values[3],
        student_id: values[4],
        variant_id: values[5],
        session_token_hash: values[6],
        device_fingerprint_hash: values[7],
        kiosk_mode_attested: values[8],
        status: 'active',
        started_at: new Date(),
        server_deadline_at: new Date(String(values[9])),
        last_heartbeat_at: new Date(),
        reconnect_count: 0,
        violation_count: 0,
        flagged_for_review: false,
        terminated_reason: null as string | null,
        submitted_at: null as Date | null
      };
      state.cbtSessions.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('UPDATE production.cbt_candidate_sessions SET reconnect_count =')) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[0] && x.id === values[1]);
      if (s) { s.reconnect_count = Number(s.reconnect_count) + 1; s.last_heartbeat_at = new Date(); }
      return qr<R>((s ? [s] : []) as unknown as R[], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.cbt_candidate_sessions SET last_heartbeat_at =')) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[0] && x.id === values[1]);
      if (s) s.last_heartbeat_at = new Date();
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.cbt_candidate_sessions SET violation_count =')) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[4] && x.id === values[5]);
      if (s) {
        s.violation_count = Number(values[0]);
        s.flagged_for_review = s.flagged_for_review || Boolean(values[1]);
        s.status = String(values[2]);
        if (values[3]) s.terminated_reason = 'Exceeded maximum lockdown violation threshold';
      }
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.cbt_candidate_sessions SET status = 'paused'")) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[0] && x.id === values[1]);
      if (s) s.status = 'paused';
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.cbt_candidate_sessions SET status = 'active'")) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[0] && x.id === values[1]);
      if (s) s.status = 'active';
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.cbt_candidate_sessions SET server_deadline_at =')) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[1] && x.id === values[2]);
      if (s) s.server_deadline_at = new Date(new Date(String(s.server_deadline_at)).getTime() + Number(values[0]) * 60_000);
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.cbt_candidate_sessions SET flagged_for_review = true')) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[0] && x.id === values[1]);
      if (s) s.flagged_for_review = true;
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.cbt_candidate_sessions SET status = 'terminated'")) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[1] && x.id === values[2]);
      if (s) { s.status = 'terminated'; s.terminated_reason = String(values[0]); }
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.cbt_candidate_sessions SET status = $1, submitted_at =')) {
      const s = state.cbtSessions.find(x => x.tenant_id === values[1] && x.id === values[2]);
      if (s) { s.status = String(values[0]); s.submitted_at = new Date(); }
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith('INSERT INTO production.cbt_candidate_answers')) {
      const idx = state.cbtAnswers.findIndex(
        a => a.tenant_id === values[0] && a.session_id === values[1] && a.question_id === values[2]
      );
      const rec = {
        tenant_id: values[0],
        session_id: values[1],
        question_id: values[2],
        selected_option: values[3],
        written_response: values[4],
        flagged_by_student: values[5],
        client_sequence: Math.max(idx >= 0 ? Number(state.cbtAnswers[idx].client_sequence) : 0, Number(values[6] || 0)),
        saved_at: new Date()
      };
      if (idx >= 0) state.cbtAnswers[idx] = rec;
      else state.cbtAnswers.push(rec);
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.includes('FROM production.cbt_candidate_answers')) {
      return qr<R>(state.cbtAnswers.filter(a => a.tenant_id === values[0] && a.session_id === values[1]) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.cbt_lockdown_incidents')) {
      state.cbtIncidents.push({
        id: randomUUID(),
        tenant_id: values[0],
        session_id: values[1],
        exam_id: values[2],
        student_id: values[3],
        event_type: values[4],
        severity: values[5],
        details: typeof values[6] === 'string' ? JSON.parse(values[6]) : values[6]
      });
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.cbt_invigilator_actions')) {
      state.cbtInvigilatorActions.push({
        id: randomUUID(),
        tenant_id: values[0],
        session_id: values[1],
        exam_id: values[2],
        actor_user_id: values[3],
        action_type: values[4],
        extra_minutes: values[5],
        reason: values[6]
      });
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.includes('FROM production.cbt_submissions WHERE tenant_id = $1 AND session_id = $2')) {
      const row = state.cbtSubmissions.find(s => s.tenant_id === values[0] && s.session_id === values[1]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.cbt_submissions WHERE tenant_id = $1 AND exam_id = $2 AND id = $3')) {
      const row = state.cbtSubmissions.find(s => s.tenant_id === values[0] && s.exam_id === values[1] && s.id === values[2]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('SELECT count(*)::text AS cnt FROM production.cbt_submissions')) {
      const cnt = state.cbtSubmissions.filter(s => s.tenant_id === values[0] && s.exam_id === values[1]).length;
      return qr<R>([{ cnt: String(cnt) } as unknown as R]);
    }
    if (sql.startsWith('INSERT INTO production.cbt_submissions')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        session_id: values[1],
        exam_id: values[2],
        student_id: values[3],
        idempotency_key: values[4],
        submission_mode: values[5],
        objective_score: Number(values[6]),
        subjective_score: 0,
        total_score: Number(values[6]),
        answer_snapshot: typeof values[7] === 'string' ? JSON.parse(values[7]) : values[7],
        receipt_hash: values[8]
      };
      state.cbtSubmissions.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.cbt_marking_records')) {
      const idx = state.cbtMarkingRecords.findIndex(m => m.tenant_id === values[0] && m.submission_id === values[1]);
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        submission_id: values[1],
        exam_id: values[2],
        student_id: values[3],
        marker_user_id: values[4],
        subjective_awarded: Number(values[5]),
        moderated_score: Number(values[6]),
        status: 'approved',
        rubric_notes: values[7]
      };
      if (idx >= 0) state.cbtMarkingRecords[idx] = rec;
      else state.cbtMarkingRecords.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('UPDATE production.cbt_submissions SET subjective_score =')) {
      const s = state.cbtSubmissions.find(x => x.tenant_id === values[2] && x.id === values[3]);
      if (s) { s.subjective_score = Number(values[0]); s.total_score = Number(values[1]); }
      return qr<R>([], 'UPDATE', s ? 1 : 0);
    }
    if (sql.startsWith('INSERT INTO production.cbt_result_publications')) {
      const idx = state.cbtPublications.findIndex(p => p.tenant_id === values[0] && p.exam_id === values[1]);
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        exam_id: values[1],
        published_by: values[2],
        candidate_count: Number(values[3]),
        publication_checksum: values[4]
      };
      if (idx >= 0) state.cbtPublications[idx] = rec;
      else state.cbtPublications.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }

    // ---- Staged Exam Results, Immutable Audit Trail & Appeals (Migration 097) ----
    if (sql.includes("SELECT COUNT(*)::text AS cnt FROM production.exam_result_records WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3 AND workflow_status IN ('draft', 'marked', 'moderated')")) {
      const cnt = state.examResultRecords.filter(
        r =>
          r.tenant_id === values[0] &&
          r.application_instance_id === values[1] &&
          r.exam_id === values[2] &&
          ['draft', 'marked', 'moderated'].includes(String(r.workflow_status))
      ).length;
      return qr<R>([{ cnt: String(cnt) } as unknown as R]);
    }
    if (sql.includes("FROM production.exam_result_records WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3 AND workflow_status IN ('marked', 'moderated')")) {
      const rows = state.examResultRecords.filter(
        r =>
          r.tenant_id === values[0] &&
          r.application_instance_id === values[1] &&
          r.exam_id === values[2] &&
          ['marked', 'moderated'].includes(String(r.workflow_status))
      );
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes("FROM production.exam_result_records WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3 AND workflow_status = 'approved'")) {
      const rows = state.examResultRecords.filter(
        r =>
          r.tenant_id === values[0] &&
          r.application_instance_id === values[1] &&
          r.exam_id === values[2] &&
          r.workflow_status === 'approved'
      );
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes("FROM production.exam_result_records WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3 AND student_id = $4 AND workflow_status IN ('published', 'reissued')")) {
      const row = state.examResultRecords.find(
        r =>
          r.tenant_id === values[0] &&
          r.application_instance_id === values[1] &&
          r.exam_id === values[2] &&
          r.student_id === values[3] &&
          ['published', 'reissued'].includes(String(r.workflow_status))
      );
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.exam_result_records WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3')) {
      const row = state.examResultRecords.find(
        r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.id === values[2]
      );
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.exam_result_records WHERE tenant_id = $1 AND exam_id = $2 AND student_id = $3')) {
      const row = state.examResultRecords.find(
        r => r.tenant_id === values[0] && r.exam_id === values[1] && r.student_id === values[2]
      );
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.exam_result_records WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3')) {
      const rows = state.examResultRecords
        .filter(r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.exam_id === values[2])
        .sort((a, b) => Number(b.total_score || 0) - Number(a.total_score || 0));
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.exam_result_records')) {
      const idx = state.examResultRecords.findIndex(
        r => r.tenant_id === values[0] && r.exam_id === values[3] && r.student_id === values[7]
      );
      const now = new Date();
      const existing = idx >= 0 ? state.examResultRecords[idx] : null;
      const rec = {
        id: existing ? existing.id : randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        application_instance_id: values[2],
        exam_id: values[3],
        exam_configuration_id: values[4],
        exam_snapshot_id: values[5],
        session_id: values[6],
        student_id: values[7],
        student_name: values[8],
        student_email: values[9],
        objective_score: Number(values[10]),
        subjective_score: Number(values[11]),
        moderation_adjustment: 0,
        total_score: Number(values[12]),
        max_score: Number(values[13]),
        percentage: Number(values[14]),
        grade_letter: values[15],
        grade_remark: values[16],
        passed: Boolean(values[17]),
        rubric_breakdown: typeof values[18] === 'string' ? JSON.parse(values[18]) : values[18],
        examiner_notes: values[19],
        moderator_notes: existing?.moderator_notes ?? null,
        workflow_status: 'marked',
        marked_by: values[20],
        marked_at: now,
        moderated_by: existing?.moderated_by ?? null,
        moderated_at: existing?.moderated_at ?? null,
        approved_by: existing?.approved_by ?? null,
        approved_at: existing?.approved_at ?? null,
        published_by: existing?.published_by ?? null,
        published_at: existing?.published_at ?? null,
        result_version: Number(existing?.result_version || 1),
        publication_checksum: existing?.publication_checksum ?? null,
        created_at: existing?.created_at ?? now,
        updated_at: now
      };
      if (idx >= 0) state.examResultRecords[idx] = rec;
      else state.examResultRecords.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('UPDATE production.exam_result_records SET moderation_adjustment = $4')) {
      const rec = state.examResultRecords.find(
        r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.id === values[2]
      );
      if (rec) {
        rec.moderation_adjustment = Number(values[3]);
        rec.total_score = Number(values[4]);
        rec.percentage = Number(values[5]);
        rec.grade_letter = values[6];
        rec.grade_remark = values[7];
        rec.passed = Boolean(values[8]);
        rec.moderator_notes = values[9];
        rec.workflow_status = 'moderated';
        rec.moderated_by = values[10];
        rec.moderated_at = new Date();
        rec.updated_at = new Date();
      }
      return qr<R>((rec ? [rec] : []) as unknown as R[], 'UPDATE', rec ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.exam_result_records SET workflow_status = 'approved'")) {
      const rec = state.examResultRecords.find(
        r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.id === values[2]
      );
      if (rec) {
        rec.workflow_status = 'approved';
        rec.approved_by = values[3];
        rec.approved_at = new Date();
        rec.updated_at = new Date();
      }
      return qr<R>((rec ? [rec] : []) as unknown as R[], 'UPDATE', rec ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.exam_result_records SET workflow_status = 'published'")) {
      const rec = state.examResultRecords.find(
        r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.id === values[2]
      );
      if (rec) {
        rec.workflow_status = 'published';
        rec.published_by = values[3];
        rec.published_at = new Date();
        rec.publication_checksum = values[4];
        rec.updated_at = new Date();
      }
      return qr<R>((rec ? [rec] : []) as unknown as R[], 'UPDATE', rec ? 1 : 0);
    }
    if (sql.startsWith("UPDATE production.exam_result_records SET workflow_status = 'under_appeal'")) {
      const rec = state.examResultRecords.find(
        r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.id === values[2]
      );
      if (rec) {
        rec.workflow_status = 'under_appeal';
        rec.updated_at = new Date();
      }
      return qr<R>((rec ? [rec] : []) as unknown as R[], 'UPDATE', rec ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.exam_result_records SET total_score = $4')) {
      const rec = state.examResultRecords.find(
        r => r.tenant_id === values[0] && r.application_instance_id === values[1] && r.id === values[2]
      );
      if (rec) {
        rec.total_score = Number(values[3]);
        rec.percentage = Number(values[4]);
        rec.grade_letter = values[5];
        rec.grade_remark = values[6];
        rec.passed = Boolean(values[7]);
        rec.workflow_status = values[8];
        rec.result_version = Number(values[9]);
        rec.publication_checksum = values[10];
        rec.updated_at = new Date();
      }
      return qr<R>((rec ? [rec] : []) as unknown as R[], 'UPDATE', rec ? 1 : 0);
    }
    if (sql.startsWith('INSERT INTO production.exam_result_score_audit_logs')) {
      const isFixedAction = !sql.includes('VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)');
      const actionMatch = sql.match(/'(moderation_adjustment|approval|publication|appeal_resolution)'/);
      const rec = isFixedAction
        ? {
            id: randomUUID(),
            tenant_id: values[0],
            application_instance_id: values[1],
            result_record_id: values[2],
            exam_id: values[3],
            student_id: values[4],
            action: actionMatch ? actionMatch[1] : 'manual_score_update',
            previous_total_score: values[5],
            new_total_score: values[6],
            previous_grade: values[7],
            new_grade: values[8],
            reason: values[9],
            actor_user_id: values[10],
            actor_role: values[11],
            created_at: new Date()
          }
        : {
            id: randomUUID(),
            tenant_id: values[0],
            application_instance_id: values[1],
            result_record_id: values[2],
            exam_id: values[3],
            student_id: values[4],
            action: values[5],
            previous_total_score: values[6],
            new_total_score: values[7],
            previous_grade: values[8],
            new_grade: values[9],
            reason: values[10],
            actor_user_id: values[11],
            actor_role: values[12],
            created_at: new Date()
          };
      state.examResultScoreAuditLogs.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('FROM production.exam_result_score_audit_logs WHERE tenant_id = $1 AND application_instance_id = $2 AND exam_id = $3')) {
      const rows = state.examResultScoreAuditLogs.filter(
        l => l.tenant_id === values[0] && l.application_instance_id === values[1] && l.exam_id === values[2]
      );
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.exam_result_appeals')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        application_instance_id: values[1],
        result_record_id: values[2],
        exam_id: values[3],
        student_id: values[4],
        reason: values[5],
        status: 'submitted',
        original_score: Number(values[6]),
        revised_score: null as number | null,
        reviewer_user_id: null as string | null,
        resolution_notes: null as string | null,
        submitted_at: new Date(),
        resolved_at: null as Date | null
      };
      state.examResultAppeals.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('FROM production.exam_result_appeals WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3')) {
      const row = state.examResultAppeals.find(
        a => a.tenant_id === values[0] && a.application_instance_id === values[1] && a.id === values[2]
      );
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.startsWith('UPDATE production.exam_result_appeals SET status = $4')) {
      const a = state.examResultAppeals.find(
        x => x.tenant_id === values[0] && x.application_instance_id === values[1] && x.id === values[2]
      );
      if (a) {
        a.status = values[3];
        a.revised_score = Number(values[4]);
        a.reviewer_user_id = values[5];
        a.resolution_notes = values[6];
        a.resolved_at = new Date();
      }
      return qr<R>((a ? [a] : []) as unknown as R[], 'UPDATE', a ? 1 : 0);
    }

    // ---- Bursary PSP Multi-Split ----
    if (sql.startsWith('INSERT INTO school_finance.fee_schedules')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        fee_policy_id: values[2],
        title: values[3],
        total_amount_minor: Number(values[9])
      };
      state.feeSchedules.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO school_finance.student_invoices')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        student_id: values[2],
        fee_schedule_id: values[3],
        invoice_number: values[4],
        academic_session: values[5],
        term: values[6],
        currency: values[7],
        gross_amount_minor: Number(values[8]),
        net_amount_minor: Number(values[8]),
        paid_amount_minor: 0,
        status: 'issued',
        due_date: values[9],
        issued_at: new Date()
      };
      state.studentInvoices.push(rec);
      return qr<R>([{ id: rec.id, net_amount_minor: String(rec.net_amount_minor) } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO school_finance.invoice_line_items')) {
      state.invoiceLineItems.push({ tenant_id: values[0], school_id: values[1], invoice_id: values[2], item_code: values[3] });
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.includes('FROM school_finance.student_invoices WHERE tenant_id = $1 AND school_id = $2 AND id = $3')) {
      const inv = state.studentInvoices.find(i => i.tenant_id === values[0] && i.school_id === values[1] && i.id === values[2]);
      return qr<R>((inv ? [inv] : []) as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.student_invoices WHERE tenant_id = $1 AND student_id = $2')) {
      return qr<R>(state.studentInvoices.filter(i => i.tenant_id === values[0] && i.student_id === values[1]) as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.student_invoices')) {
      return qr<R>(state.studentInvoices.filter(i => i.tenant_id === values[0] && (!values[1] || i.school_id === values[1])) as unknown as R[]);
    }
    if (sql.startsWith('UPDATE school_finance.student_invoices SET paid_amount_minor = paid_amount_minor + $1')) {
      const inv = state.studentInvoices.find(i => i.tenant_id === values[1] && i.id === values[2]);
      if (inv) {
        inv.paid_amount_minor = Number(inv.paid_amount_minor) + Number(values[0]);
        inv.status = Number(inv.paid_amount_minor) >= Number(inv.net_amount_minor) ? 'paid' : 'partially_paid';
      }
      return qr<R>((inv ? [{ net_amount_minor: String(inv.net_amount_minor), paid_amount_minor: String(inv.paid_amount_minor) }] : []) as unknown as R[], 'UPDATE', inv ? 1 : 0);
    }
    if (sql.startsWith('UPDATE school_finance.student_invoices SET paid_amount_minor = GREATEST')) {
      const inv = state.studentInvoices.find(i => i.tenant_id === values[1] && i.id === values[2]);
      if (inv) {
        inv.paid_amount_minor = Math.max(0, Number(inv.paid_amount_minor) - Number(values[0]));
        inv.status = inv.paid_amount_minor === 0 ? 'refunded' : 'partially_paid';
      }
      return qr<R>([], 'UPDATE', inv ? 1 : 0);
    }
    if (sql.startsWith('INSERT INTO school_finance.allocation_rules')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        rule_name: values[2],
        provider: values[3],
        split_mode: values[4],
        beneficiaries: typeof values[5] === 'string' ? JSON.parse(values[5]) : values[5],
        external_split_supported: Boolean(values[6]),
        status: 'pending_proprietor_approval',
        created_by: values[7],
        created_at: new Date()
      };
      state.allocationRules.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('FROM school_finance.allocation_rules WHERE tenant_id = $1 AND school_id = $2 AND id = $3')) {
      const row = state.allocationRules.find(r => r.tenant_id === values[0] && r.school_id === values[1] && r.id === values[2]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.allocation_rules')) {
      return qr<R>(state.allocationRules.filter(r => r.tenant_id === values[0] && (!values[1] || r.school_id === values[1])) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO school_finance.allocation_rule_approvals')) {
      state.allocationRuleApprovals.push({
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        rule_id: values[2],
        decision: values[3],
        approved_by: values[4],
        notes: values[5]
      });
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.startsWith('UPDATE school_finance.allocation_rules SET status = $1')) {
      const r = state.allocationRules.find(x => x.tenant_id === values[1] && x.id === values[2]);
      if (r) r.status = String(values[0]);
      return qr<R>([], 'UPDATE', r ? 1 : 0);
    }
    if (sql.includes('FROM school_finance.psp_transactions WHERE tenant_id = $1 AND school_id = $2 AND idempotency_key = $3')) {
      const row = state.pspTransactions.find(t => t.tenant_id === values[0] && t.school_id === values[1] && t.idempotency_key === values[2]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.psp_transactions WHERE tenant_id = $1 AND school_id = $2 AND id = $3')) {
      const row = state.pspTransactions.find(t => t.tenant_id === values[0] && t.school_id === values[1] && t.id === values[2]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.psp_transactions WHERE provider = $1 AND reference = $2')) {
      const row = state.pspTransactions.find(t => t.provider === values[0] && t.reference === values[1]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.psp_transactions WHERE tenant_id = $1 AND reference = $2')) {
      const row = state.pspTransactions.find(t => t.tenant_id === values[0] && t.reference === values[1]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.includes('SELECT COALESCE(SUM(amount_minor), 0)::text AS expected FROM school_finance.psp_transactions')) {
      const total = state.pspTransactions
        .filter(t => t.tenant_id === values[0] && t.school_id === values[1] && t.provider === values[2] && t.status === 'succeeded')
        .reduce((s, t) => s + Number(t.amount_minor || 0), 0);
      return qr<R>([{ expected: String(total) } as unknown as R]);
    }
    if (sql.includes('FROM school_finance.psp_transactions')) {
      return qr<R>(state.pspTransactions.filter(t => t.tenant_id === values[0] && (!values[1] || t.school_id === values[1])) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO school_finance.psp_transactions')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        invoice_id: values[2],
        student_id: values[3],
        allocation_rule_id: values[4],
        provider: values[5],
        reference: values[6],
        idempotency_key: values[7],
        currency: values[8],
        amount_minor: Number(values[9]),
        provider_authorization_url: values[10],
        provider_access_code: values[11],
        split_execution_mode: values[12],
        status: 'initialized',
        initiated_by: values[13],
        created_at: new Date()
      };
      state.pspTransactions.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith("UPDATE school_finance.psp_transactions SET status = 'succeeded'")) {
      const t = state.pspTransactions.find(
        x => x.tenant_id === values[0] && x.id === values[1] && (x.status === 'initialized' || x.status === 'pending')
      );
      if (t) {
        t.status = 'succeeded';
        return qr<R>([{ id: t.id } as unknown as R], 'UPDATE', 1);
      }
      return qr<R>([], 'UPDATE', 0);
    }
    if (sql.startsWith('UPDATE school_finance.psp_transactions SET status = CASE WHEN $1 >= amount_minor')) {
      const t = state.pspTransactions.find(x => x.tenant_id === values[1] && x.id === values[2]);
      if (t && Number(values[0]) >= Number(t.amount_minor)) t.status = 'refunded';
      return qr<R>([], 'UPDATE', t ? 1 : 0);
    }
    if (sql.startsWith('INSERT INTO school_finance.psp_split_distributions')) {
      state.pspSplitDistributions.push({
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        transaction_id: values[2],
        beneficiary_code: values[3],
        beneficiary_name: values[4],
        subaccount_code: values[5],
        share_bps: Number(values[6]),
        allocated_minor: Number(values[7]),
        execution_channel: values[8]
      });
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.includes('FROM school_finance.psp_split_distributions')) {
      const rows = state.pspSplitDistributions.filter(s => s.tenant_id === values[0] && s.transaction_id === values[1]);
      return qr<R>(rows.map(r => ({ beneficiary_code: r.beneficiary_code, allocated_minor: String(r.allocated_minor) })) as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.webhook_events WHERE tenant_id = $1 AND provider = $2 AND external_event_id = $3')) {
      const row = state.webhookEvents.find(w => w.tenant_id === values[0] && w.provider === values[1] && w.external_event_id === values[2]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO school_finance.webhook_events')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        provider: values[2],
        external_event_id: values[3],
        event_type: values[4],
        reference: values[5],
        signature_verified: true,
        payload: typeof values[6] === 'string' ? JSON.parse(values[6]) : values[6],
        processing_status: 'received'
      };
      state.webhookEvents.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith("UPDATE school_finance.webhook_events SET processing_status = 'dead_lettered'")) {
      const ev = state.webhookEvents.find(w => w.tenant_id === values[0] && w.id === values[1]);
      if (ev) ev.processing_status = 'dead_lettered';
      return qr<R>([], 'UPDATE', ev ? 1 : 0);
    }
    if (sql.startsWith("UPDATE school_finance.webhook_events SET processing_status = 'processed'")) {
      const ev = state.webhookEvents.find(w => w.tenant_id === values[0] && w.id === values[1]);
      if (ev) ev.processing_status = 'processed';
      return qr<R>([], 'UPDATE', ev ? 1 : 0);
    }
    if (sql.startsWith('INSERT INTO school_finance.webhook_dead_letters')) {
      state.webhookDeadLetters.push({
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        webhook_event_id: values[2],
        provider: values[3],
        failure_reason: 'Referenced transaction was not found',
        retry_count: 0,
        resolved: false,
        resolved_at: null,
        created_at: new Date()
      });
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.includes('FROM school_finance.webhook_dead_letters dl JOIN school_finance.webhook_events we') && sql.includes('WHERE dl.tenant_id = $1 AND dl.id = $2')) {
      const dl = state.webhookDeadLetters.find(d => d.tenant_id === values[0] && d.id === values[1]);
      if (!dl) return qr<R>([]);
      const ev = state.webhookEvents.find(e => e.id === dl.webhook_event_id);
      return qr<R>([{ ...dl, reference: ev?.reference } as unknown as R]);
    }
    if (sql.includes('FROM school_finance.webhook_dead_letters')) {
      return qr<R>(state.webhookDeadLetters.filter(d => d.tenant_id === values[0]) as unknown as R[]);
    }
    if (sql.startsWith('UPDATE school_finance.webhook_dead_letters SET resolved = true')) {
      const dl = state.webhookDeadLetters.find(d => d.tenant_id === values[1] && d.id === values[2]);
      if (dl) { dl.resolved = true; dl.resolved_by = values[0]; dl.resolved_at = new Date(); dl.retry_count = Number(dl.retry_count) + 1; }
      return qr<R>([], 'UPDATE', dl ? 1 : 0);
    }
    if (sql.startsWith('UPDATE school_finance.webhook_dead_letters SET retry_count = retry_count + 1')) {
      const dl = state.webhookDeadLetters.find(d => d.tenant_id === values[0] && d.id === values[1]);
      if (dl) dl.retry_count = Number(dl.retry_count) + 1;
      return qr<R>([], 'UPDATE', dl ? 1 : 0);
    }
    if (sql.startsWith('INSERT INTO school_finance.ledger_journals')) {
      const dup = state.ledgerJournals.some(
        j => j.tenant_id === values[0] && j.school_id === values[1] && j.source_type === values[2] && j.source_id === values[3]
      );
      if (dup) return qr<R>([], 'INSERT', 0);
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        source_type: values[2],
        source_id: values[3],
        description: values[4],
        currency: values[5],
        total_debit_minor: Number(values[6]),
        total_credit_minor: Number(values[7]),
        posted_by: values[8],
        posted_at: new Date()
      };
      state.ledgerJournals.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('FROM school_finance.ledger_journals') && sql.includes('LEFT JOIN school_finance.journal_entries')) {
      const matching = state.ledgerJournals
        .filter(j => j.tenant_id === values[0] && (!values[1] || j.school_id === values[1]))
        .map(lj => {
          const gl = state.glJournalEntries.find(
            je => je.tenant_id === lj.tenant_id && je.school_id === lj.school_id && String(je.source_reference_id) === String(lj.id)
          );
          return {
            ...lj,
            total_debit_minor: String(lj.total_debit_minor ?? 0),
            gl_id: gl?.id ?? null,
            gl_debit_minor: gl ? String(gl.total_debit_minor ?? 0) : null
          };
        });
      const filtered = sql.includes('je.id IS NULL') ? matching.filter(r => !r.gl_id) : matching;
      return qr<R>(filtered as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.ledger_journals')) {
      return qr<R>(state.ledgerJournals.filter(j => j.tenant_id === values[0] && (!values[1] || j.school_id === values[1])) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO school_finance.ledger_entries')) {
      state.ledgerEntries.push({
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        journal_id: values[2],
        account_code: values[3],
        account_name: values[4],
        entry_side: values[5],
        amount_minor: Number(values[6]),
        currency: values[7],
        student_id: values[8],
        beneficiary_code: values[9]
      });
      return qr<R>([], 'INSERT', 1);
    }
    if (sql.includes('FROM school_finance.ledger_entries')) {
      const rows = state.ledgerEntries
        .filter(e => e.tenant_id === values[0] && e.journal_id === values[1])
        .map(e => ({ ...e, amount_minor: String(e.amount_minor ?? 0) }));
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.journal_entries') && sql.includes('source_reference_id = $4')) {
      const found = state.glJournalEntries.find(
        j => j.tenant_id === values[0] && j.school_id === values[1] && j.source_type === values[2] && j.source_reference_id === values[3]
      );
      return qr<R>((found ? [{ id: found.id }] : []) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO school_finance.chart_of_accounts')) {
      let existing = state.chartOfAccounts.find(
        a => a.tenant_id === values[0] && a.school_id === values[1] && a.account_code === values[2]
      );
      if (!existing) {
        existing = {
          id: randomUUID(),
          tenant_id: values[0],
          school_id: values[1],
          account_code: values[2],
          account_name: values[3],
          account_type: values[4],
          normal_balance: values[5],
          currency: values[6],
          active: true,
          created_at: new Date()
        };
        state.chartOfAccounts.push(existing);
      }
      return qr<R>([existing as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('FROM school_finance.chart_of_accounts a') && sql.includes('LEFT JOIN school_finance.journal_lines')) {
      const accts = state.chartOfAccounts.filter(a => a.tenant_id === values[0] && a.school_id === values[1]);
      const rows = accts.map(a => {
        const lines = state.glJournalLines.filter(l => l.tenant_id === values[0] && l.school_id === values[1] && l.account_id === a.id);
        return {
          account_id: a.id,
          account_code: a.account_code,
          account_name: a.account_name,
          account_type: a.account_type,
          normal_balance: a.normal_balance,
          total_debit_minor: String(lines.reduce((s, l) => s + Number(l.debit_minor || 0), 0)),
          total_credit_minor: String(lines.reduce((s, l) => s + Number(l.credit_minor || 0), 0))
        };
      });
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.chart_of_accounts') && sql.includes('ANY($3::uuid[])')) {
      const ids = Array.isArray(values[2]) ? values[2] : [];
      const rows = state.chartOfAccounts.filter(
        a => a.tenant_id === values[0] && a.school_id === values[1] && ids.includes(a.id)
      );
      return qr<R>(rows.map(r => ({ id: r.id })) as unknown as R[]);
    }
    if (sql.includes('FROM school_finance.chart_of_accounts')) {
      const rows = state.chartOfAccounts.filter(a => a.tenant_id === values[0] && a.school_id === values[1]);
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO school_finance.journal_entries')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        journal_number: values[2],
        entry_date: values[3],
        description: values[4],
        source_type: values[5],
        source_reference_id: values[6],
        reverses_journal_id: values[7],
        total_debit_minor: Number(values[8]),
        total_credit_minor: Number(values[9]),
        currency: values[10],
        posted_by: values[11],
        posted_at: new Date()
      };
      state.glJournalEntries.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO school_finance.journal_lines')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        journal_entry_id: values[2],
        account_id: values[3],
        debit_minor: Number(values[4]),
        credit_minor: Number(values[5]),
        memo: values[6]
      };
      state.glJournalLines.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO school_finance.settlement_reconciliations')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        provider: values[2],
        expected_minor: Number(values[5]),
        settled_minor: Number(values[6]),
        status: values[7]
      };
      state.reconciliations.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('SUM(amount_minor)') && sql.includes('FROM school_finance.refunds_and_reversals')) {
      const sum = state.refunds
        .filter(r => r.tenant_id === values[0] && r.transaction_id === values[1] && r.status !== 'failed')
        .reduce((acc, r) => acc + Number(r.amount_minor || 0), 0);
      return qr<R>([{ refunded_total: String(sum) } as unknown as R]);
    }
    if (sql.startsWith('INSERT INTO school_finance.refunds_and_reversals')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        transaction_id: values[2],
        amount_minor: Number(values[3]),
        reason: values[4],
        provider_refund_ref: values[5],
        status: 'settled'
      };
      state.refunds.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO school_finance.official_receipts')) {
      const dup = state.receipts.some(r => r.tenant_id === values[0] && r.transaction_id === values[2]);
      if (!dup) {
        state.receipts.push({
          id: randomUUID(),
          tenant_id: values[0],
          school_id: values[1],
          transaction_id: values[2],
          invoice_id: values[3],
          student_id: values[4],
          receipt_number: values[5],
          verification_hash: values[6],
          amount_minor: Number(values[7]),
          currency: values[8],
          issued_at: new Date()
        });
      }
      return qr<R>([], 'INSERT', dup ? 0 : 1);
    }
    if (sql.includes('FROM school_finance.official_receipts')) {
      return qr<R>(state.receipts.filter(r => r.tenant_id === values[0] && (!values[1] || r.school_id === values[1])) as unknown as R[]);
    }

    // ---- Parent-Ward Security Hub ----
    if (sql.startsWith('INSERT INTO production.guardian_identity_bindings')) {
      const idx = state.guardianBindings.findIndex(
        b => b.tenant_id === values[0] && b.user_id === values[3] && b.guardian_id === values[2]
      );
      const rec = {
        id: idx >= 0 ? state.guardianBindings[idx].id : randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        guardian_id: values[2],
        user_id: values[3],
        verification_method: values[4],
        verification_status: 'verified',
        verified_by: values[5],
        verified_at: new Date(),
        revoked_at: null
      };
      if (idx >= 0) state.guardianBindings[idx] = rec;
      else state.guardianBindings.push(rec);
      return qr<R>([{ id: rec.id, verification_status: 'verified' } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith("UPDATE production.guardian_identity_bindings SET verification_status = 'revoked'")) {
      const b = state.guardianBindings.find(x => x.tenant_id === values[0] && x.id === values[1]);
      if (!b) return qr<R>([], 'UPDATE', 0);
      b.verification_status = 'revoked';
      b.revoked_at = new Date();
      return qr<R>([{ id: b.id } as unknown as R], 'UPDATE', 1);
    }
    if (sql.startsWith('INSERT INTO production.guardian_ward_permissions')) {
      const idx = state.guardianPermissions.findIndex(
        p => p.tenant_id === values[0] && p.guardian_id === values[1] && p.student_id === values[2]
      );
      const rec = {
        tenant_id: values[0],
        guardian_id: values[1],
        student_id: values[2],
        can_view_academics: Boolean(values[3]),
        can_view_attendance: Boolean(values[4]),
        can_view_behavior: Boolean(values[5]),
        can_view_medical_summary: Boolean(values[6]),
        can_view_finance: Boolean(values[7]),
        can_receive_communications: Boolean(values[8]),
        can_manage_consent: Boolean(values[9]),
        can_authorize_pickup: Boolean(values[10]),
        can_trigger_emergency_contact: Boolean(values[11]),
        relationship_status: String(values[12]),
        valid_from: new Date(Date.now() - 60000),
        valid_until: values[13] ? new Date(String(values[13])) : null
      };
      if (idx >= 0) state.guardianPermissions[idx] = rec;
      else state.guardianPermissions.push(rec);
      return qr<R>([rec as unknown as R], 'INSERT', 1);
    }
    if (
      sql.includes('FROM production.guardian_identity_bindings gib') &&
      sql.includes('JOIN production.guardian_ward_permissions gwp') &&
      sql.includes('JOIN production.students s')
    ) {
      const rows = state.guardianBindings
        .filter(gib => gib.tenant_id === values[0] && gib.user_id === values[1] && gib.verification_status === 'verified')
        .flatMap(gib => {
          return state.guardianPermissions
            .filter(gwp =>
              gwp.tenant_id === gib.tenant_id &&
              gwp.guardian_id === gib.guardian_id &&
              gwp.relationship_status === 'active' &&
              (!values[2] || gwp.student_id === values[2])
            )
            .map(gwp => {
              const s = state.students.find(st => st.tenant_id === gwp.tenant_id && st.id === gwp.student_id);
              if (!s) return null;
              return {
                ...gwp,
                school_id: gib.school_id,
                verification_method: gib.verification_method,
                first_name: s.first_name,
                last_name: s.last_name,
                admission_number: s.admission_number
              };
            })
            .filter(Boolean);
        });
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes('SELECT gwp.can_authorize_pickup, gwp.relationship_status FROM production.guardian_identity_bindings gib')) {
      const byUser = sql.includes('AND gib.user_id = $2');
      const rows = state.guardianBindings
        .filter(gib =>
          gib.tenant_id === values[0] &&
          gib.verification_status === 'verified' &&
          (byUser ? gib.user_id === values[1] && gib.guardian_id === values[2] : gib.guardian_id === values[1])
        )
        .flatMap(gib =>
          state.guardianPermissions.filter(
            gwp => gwp.tenant_id === gib.tenant_id && gwp.guardian_id === gib.guardian_id &&
              gwp.student_id === (byUser ? values[3] : values[2])
          )
        );
      return qr<R>(rows as unknown as R[]);
    }
    if (sql.includes('FROM production.student_medical_profiles')) {
      const m = state.medicalProfiles.find(x => x.tenant_id === values[0] && x.student_id === values[1]);
      return qr<R>((m ? [m] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.logistics_gate_events')) {
      return qr<R>(state.gateEvents.filter(e => e.tenant_id === values[0] && e.student_id === values[1]) as unknown as R[]);
    }
    if (sql.includes('FROM production.guardian_authorized_pickups')) {
      return qr<R>(state.authorizedPickups.filter(d => d.tenant_id === values[0] && d.guardian_id === values[1] && d.student_id === values[2] && d.status === 'active') as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.guardian_authorized_pickups')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        guardian_id: values[2],
        student_id: values[3],
        delegate_full_name: values[4],
        delegate_relationship: values[5],
        delegate_phone: values[6],
        id_document_type: values[7],
        id_document_last4: values[8],
        valid_until: values[9],
        status: 'active'
      };
      state.authorizedPickups.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.includes('FROM production.logistics_pickup_passes WHERE tenant_id = $1 AND school_id = $2 AND idempotency_key = $3')) {
      const p = state.pickupPasses.find(x => x.tenant_id === values[0] && x.school_id === values[1] && x.idempotency_key === values[2]);
      return qr<R>((p ? [p] : []) as unknown as R[]);
    }
    if (sql.includes('FROM production.logistics_pickup_authorizations pa')) {
      return qr<R>([]);
    }
    if (sql.includes('FROM production.logistics_guardian_students')) {
      const row = state.logisticsGuardianStudents.find(x => x.tenant_id === values[0] && x.school_id === values[1] && x.guardian_id === values[2] && x.student_id === values[3]);
      return qr<R>((row ? [row] : []) as unknown as R[]);
    }
    if (sql.startsWith('INSERT INTO production.logistics_guardian_students')) {
      const rec = { id: randomUUID(), tenant_id: values[0], school_id: values[1], guardian_id: values[2], student_id: values[3] };
      state.logisticsGuardianStudents.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.logistics_pickup_authorizations')) {
      const rec = { id: randomUUID(), tenant_id: values[0], school_id: values[1], guardian_student_id: values[2] };
      state.logisticsPickupAuths.push(rec);
      return qr<R>([{ id: rec.id } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.logistics_pickup_passes')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        idempotency_key: values[2],
        pickup_authorization_id: values[3],
        token_hash: values[4],
        pin_hash: values[5],
        expires_at: new Date(String(values[6])),
        max_uses: Number(values[7]),
        use_count: 0,
        failed_pin_attempts: 0,
        locked_until: null as Date | null,
        revoked_at: null as Date | null,
        created_by: values[8]
      };
      state.pickupPasses.push(rec);
      return qr<R>([{ id: rec.id, expires_at: rec.expires_at } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('UPDATE production.logistics_pickup_passes SET revoked_at = now()')) {
      const p = state.pickupPasses.find(x => x.tenant_id === values[1] && x.id === values[2] && !x.revoked_at);
      if (!p) return qr<R>([], 'UPDATE', 0);
      p.revoked_at = new Date();
      p.revoked_by = values[0];
      return qr<R>([{ id: p.id } as unknown as R], 'UPDATE', 1);
    }
    if (sql.includes('FROM production.logistics_pickup_passes p JOIN production.logistics_pickup_authorizations pa')) {
      const tokenBuf = values[1] as Buffer;
      const p = state.pickupPasses.find(
        x => x.tenant_id === values[0] && Buffer.isBuffer(x.token_hash) && Buffer.compare(x.token_hash, tokenBuf) === 0
      );
      if (!p) return qr<R>([]);
      const pa = state.logisticsPickupAuths.find(a => a.id === p.pickup_authorization_id);
      const gs = state.logisticsGuardianStudents.find(g => g.id === pa?.guardian_student_id);
      return qr<R>([{ ...p, guardian_id: gs?.guardian_id, student_id: gs?.student_id } as unknown as R]);
    }
    if (sql.startsWith('UPDATE production.logistics_pickup_passes SET failed_pin_attempts =')) {
      const p = state.pickupPasses.find(x => x.tenant_id === values[2] && x.id === values[3]);
      if (p) {
        p.failed_pin_attempts = Number(values[0]);
        if (Number(p.failed_pin_attempts) >= Number(values[1])) p.locked_until = new Date(Date.now() + 15 * 60_000);
      }
      return qr<R>([], 'UPDATE', p ? 1 : 0);
    }
    if (sql.startsWith('UPDATE production.logistics_pickup_passes SET use_count = use_count + 1')) {
      const p = state.pickupPasses.find(x => x.tenant_id === values[0] && x.id === values[1] && Number(x.use_count) < Number(x.max_uses));
      if (!p) return qr<R>([], 'UPDATE', 0);
      p.use_count = Number(p.use_count) + 1;
      return qr<R>([{ use_count: p.use_count } as unknown as R], 'UPDATE', 1);
    }
    if (sql.startsWith('INSERT INTO production.logistics_gate_events')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        gate_location_id: values[2],
        student_id: values[3],
        guardian_id: values[4],
        pickup_pass_id: values[5],
        actor_user_id: values[6],
        direction: 'exit',
        outcome: 'authorized',
        reason_code: 'pickup_pass_verified',
        correlation_id: values[7],
        occurred_at: new Date()
      };
      state.gateEvents.push(rec);
      return qr<R>([{ id: rec.id, occurred_at: rec.occurred_at } as unknown as R], 'INSERT', 1);
    }
    if (sql.startsWith('INSERT INTO production.pickup_emergency_releases')) {
      const rec = {
        id: randomUUID(),
        tenant_id: values[0],
        school_id: values[1],
        student_id: values[2],
        requested_by_name: values[3],
        requested_by_phone: values[4],
        relationship_claim: values[5],
        gate_officer_user_id: values[6],
        authorizing_admin_user_id: values[7],
        justification: values[8],
        released_at: new Date()
      };
      state.emergencyReleases.push(rec);
      return qr<R>([{ id: rec.id, released_at: rec.released_at } as unknown as R], 'INSERT', 1);
    }

    throw new Error(`Unhandled SQL in reusableFeaturesTestHelpers mock pool: ${sql}`);
  };

  const client = {
    query: query as DatabaseClient['query'],
    release: () => {}
  };

  const pool: DatabasePool = {
    query: query as DatabasePool['query'],
    connect: async () => client as unknown as Awaited<ReturnType<DatabasePool['connect']>>,
    end: async () => {},
    on: (() => pool) as DatabasePool['on']
  };

  return { pool, state };
}
