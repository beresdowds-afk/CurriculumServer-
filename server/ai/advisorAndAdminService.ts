import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { FeatureLifecycleError, FeatureLifecycleService } from '../features/featureLifecycleService';
import type { CentralAiGatewayService } from './gatewayService';
import { resolveGeminiAuthMode } from './modelConfig';
import type { AuthenticatedAiCaller } from './types';
import { AiGatewayError } from './types';

export interface SchoolAiConfiguration {
  tenantId: string;
  applicationInstanceId: string;
  schoolId: string;
  curriculumStandard: 'NERDC' | 'WAEC' | 'NECO' | 'CAMBRIDGE' | 'CUSTOM';
  defaultModelTier: 'fast' | 'standard' | 'reasoning';
  monthlyTokenBudget: number;
  softCapPercent: number;
  requireTeacherReviewForLessonDrafts: boolean;
  enableStudentPolicyTutor: boolean;
  requireParentConsentForMinorTutoring: boolean;
  allowedCapabilities: string[];
  updatedAt: string;
}

export interface PlatformAiProviderConfig {
  providerId: 'GOOGLE_GEMINI';
  displayName: string;
  enabled: boolean;
  defaultFastModel: string;
  defaultStandardModel: string;
  defaultReasoningModel: string;
  fallbackModel: string;
  fallbackEnabled: boolean;
  globalRateLimitRpm: number;
  estimatedCostPer1kInputUsd: number;
  estimatedCostPer1kOutputUsd: number;
  runtimeAuthMode: string;
  updatedAt: string;
}

export class AiAdvisorAndAdminService {
  private readonly featureService: FeatureLifecycleService;

  constructor(
    private readonly pool: DatabasePool,
    private readonly centralAiGateway: CentralAiGatewayService
  ) {
    this.featureService = new FeatureLifecycleService(pool);
  }

  private async ensureActive(client: DatabaseClient, tenantId: string, instanceId: string) {
    try {
      return await this.featureService.assertInstanceFeatureActive(
        client,
        tenantId,
        instanceId,
        'ai_curriculum_advisor'
      );
    } catch (err) {
      if (err instanceof FeatureLifecycleError) {
        throw new AiGatewayError('ENTITLEMENT_DENIED', err.message, err.httpStatus);
      }
      throw err;
    }
  }

  async getSchoolAiConfig(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<SchoolAiConfiguration> {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.school_ai_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );
      if (res.rows.length === 0) {
        return {
          tenantId: principal.tenantId,
          applicationInstanceId,
          schoolId: '',
          curriculumStandard: 'NERDC',
          defaultModelTier: 'standard',
          monthlyTokenBudget: 1000000,
          softCapPercent: 85,
          requireTeacherReviewForLessonDrafts: true,
          enableStudentPolicyTutor: true,
          requireParentConsentForMinorTutoring: true,
          allowedCapabilities: ['LESSON_GENERATION', 'CURRICULUM_CONTENT_GENERATION', 'ASSESSMENT_SUPPORT'],
          updatedAt: new Date().toISOString()
        };
      }
      const row = res.rows[0];
      return {
        tenantId: String(row.tenant_id),
        applicationInstanceId: String(row.application_instance_id),
        schoolId: String(row.school_id),
        curriculumStandard: String(row.curriculum_standard) as SchoolAiConfiguration['curriculumStandard'],
        defaultModelTier: String(row.default_model_tier) as SchoolAiConfiguration['defaultModelTier'],
        monthlyTokenBudget: Number(row.monthly_token_budget),
        softCapPercent: Number(row.soft_cap_percent),
        requireTeacherReviewForLessonDrafts: Boolean(row.require_teacher_review_for_lesson_drafts),
        enableStudentPolicyTutor: Boolean(row.enable_student_policy_tutor),
        requireParentConsentForMinorTutoring: Boolean(row.require_parent_consent_for_minor_tutoring),
        allowedCapabilities: Array.isArray(row.allowed_capabilities) ? row.allowed_capabilities.map(String) : [],
        updatedAt: new Date(String(row.updated_at)).toISOString()
      };
    });
  }

  async upsertSchoolAiConfig(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      curriculumStandard: SchoolAiConfiguration['curriculumStandard'];
      defaultModelTier: SchoolAiConfiguration['defaultModelTier'];
      monthlyTokenBudget: number;
      softCapPercent: number;
      requireTeacherReviewForLessonDrafts: boolean;
      enableStudentPolicyTutor: boolean;
      requireParentConsentForMinorTutoring: boolean;
    }
  ): Promise<SchoolAiConfiguration> {
    if (!Number.isInteger(input.monthlyTokenBudget) || input.monthlyTokenBudget < 10000) {
      throw new AiGatewayError('VALIDATION_ERROR', 'monthlyTokenBudget must be an integer >= 10000.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.school_ai_configurations (
           tenant_id, application_instance_id, school_id,
           curriculum_standard, default_model_tier, monthly_token_budget, soft_cap_percent,
           require_teacher_review_for_lesson_drafts, enable_student_policy_tutor,
           require_parent_consent_for_minor_tutoring, updated_by, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           curriculum_standard = EXCLUDED.curriculum_standard,
           default_model_tier = EXCLUDED.default_model_tier,
           monthly_token_budget = EXCLUDED.monthly_token_budget,
           soft_cap_percent = EXCLUDED.soft_cap_percent,
           require_teacher_review_for_lesson_drafts = EXCLUDED.require_teacher_review_for_lesson_drafts,
           enable_student_policy_tutor = EXCLUDED.enable_student_policy_tutor,
           require_parent_consent_for_minor_tutoring = EXCLUDED.require_parent_consent_for_minor_tutoring,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          input.curriculumStandard,
          input.defaultModelTier,
          input.monthlyTokenBudget,
          input.softCapPercent,
          input.requireTeacherReviewForLessonDrafts,
          input.enableStudentPolicyTutor,
          input.requireParentConsentForMinorTutoring,
          principal.userId || null
        ]
      );
      const row = res.rows[0];
      return {
        tenantId: String(row.tenant_id),
        applicationInstanceId: String(row.application_instance_id),
        schoolId: String(row.school_id),
        curriculumStandard: String(row.curriculum_standard) as SchoolAiConfiguration['curriculumStandard'],
        defaultModelTier: String(row.default_model_tier) as SchoolAiConfiguration['defaultModelTier'],
        monthlyTokenBudget: Number(row.monthly_token_budget),
        softCapPercent: Number(row.soft_cap_percent),
        requireTeacherReviewForLessonDrafts: Boolean(row.require_teacher_review_for_lesson_drafts),
        enableStudentPolicyTutor: Boolean(row.enable_student_policy_tutor),
        requireParentConsentForMinorTutoring: Boolean(row.require_parent_consent_for_minor_tutoring),
        allowedCapabilities: Array.isArray(row.allowed_capabilities) ? row.allowed_capabilities.map(String) : [],
        updatedAt: new Date(String(row.updated_at)).toISOString()
      };
    });
  }

  async executeCurriculumAssist(
    principal: VerifiedTenantPrincipal,
    caller: AuthenticatedAiCaller,
    input: {
      applicationInstanceId: string;
      taskType: 'lesson_note' | 'scheme_of_work' | 'curriculum_alignment';
      subject: string;
      classGrade: string;
      topic: string;
      objectives?: string[];
      idempotencyKey?: string;
    }
  ) {
    const config = await this.getSchoolAiConfig(principal, input.applicationInstanceId);
    const usage = await this.getSchoolUsageSummary(principal, input.applicationInstanceId, config.monthlyTokenBudget, config.softCapPercent);
    if (usage.budgetExceeded) {
      throw new AiGatewayError('QUOTA_EXCEEDED', 'School monthly AI Curriculum Advisor token budget exceeded.', 429);
    }

    const mappedTask = input.taskType === 'curriculum_alignment' ? 'scheme_of_work' : input.taskType;
    const capability = mappedTask === 'scheme_of_work' ? 'CURRICULUM_CONTENT_GENERATION' : 'LESSON_GENERATION';
    const response = await this.centralAiGateway.execute({
      caller,
      envelope: {
        applicationId: 'CURRICULUM_FLOW',
        capability,
        taskType: mappedTask,
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          curriculumStandard: config.curriculumStandard,
          subject: input.subject,
          classGrade: input.classGrade,
          topic: input.topic,
          objectives: input.objectives ?? [],
          requestedAnalysis: input.taskType
        }
      }
    });

    return {
      ...response,
      teacherReviewRequired: config.requireTeacherReviewForLessonDrafts,
      curriculumStandard: config.curriculumStandard,
      softCapWarning: usage.softCapWarning
    };
  }

  async executeStudentTutor(
    principal: VerifiedTenantPrincipal,
    caller: AuthenticatedAiCaller,
    input: {
      applicationInstanceId: string;
      subject: string;
      topic: string;
      question: string;
      parentConsentConfirmed?: boolean;
    }
  ) {
    const config = await this.getSchoolAiConfig(principal, input.applicationInstanceId);
    if (!config.enableStudentPolicyTutor) {
      throw new AiGatewayError('FORBIDDEN', 'Student AI Policy Tutor is disabled by school policy.', 403);
    }
    if (config.requireParentConsentForMinorTutoring && input.parentConsentConfirmed !== true) {
      throw new AiGatewayError(
        'FORBIDDEN',
        'Guardian consent verification is required by school policy before student AI tutor access.',
        403
      );
    }
    if (!input.question.trim()) {
      throw new AiGatewayError('VALIDATION_ERROR', 'Student tutor question is required.', 400);
    }

    const response = await this.centralAiGateway.execute({
      caller,
      envelope: {
        applicationId: 'CURRICULUM_FLOW',
        capability: 'ASSESSMENT_SUPPORT',
        taskType: 'curriculum_tutor',
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        payload: {
          curriculumStandard: config.curriculumStandard,
          subject: input.subject,
          topic: input.topic,
          studentQuestion: input.question.trim(),
          pedagogyGuardrail: 'Guide step-by-step understanding aligned strictly to curriculum; do not execute active exam cheating.'
        }
      }
    });

    return {
      ...response,
      readOnlyAdvisory: true,
      curriculumStandard: config.curriculumStandard
    };
  }

  async getSchoolUsageSummary(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    monthlyBudgetOverride?: number,
    softCapPercentOverride?: number
  ): Promise<{
    tokensUsedThisMonth: number;
    monthlyTokenBudget: number;
    softCapWarning: boolean;
    budgetExceeded: boolean;
    requestsCount: number;
    failuresCount: number;
  }> {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, applicationInstanceId);
      const res = await client.query<{ tokens: string; reqs: string; fails: string }>(
        `SELECT
           COALESCE(SUM(total_tokens), 0)::text AS tokens,
           COUNT(*)::text AS reqs,
           COUNT(*) FILTER (WHERE status <> 'succeeded')::text AS fails
         FROM production.ai_gateway_requests
         WHERE tenant_id = $1 AND created_at >= date_trunc('month', now())`,
        [principal.tenantId]
      );
      const tokensUsedThisMonth = Number(res.rows[0]?.tokens || 0);
      const monthlyTokenBudget = monthlyBudgetOverride ?? 1000000;
      const softCapPercent = softCapPercentOverride ?? 85;
      return {
        tokensUsedThisMonth,
        monthlyTokenBudget,
        softCapWarning: tokensUsedThisMonth >= (monthlyTokenBudget * softCapPercent) / 100,
        budgetExceeded: tokensUsedThisMonth >= monthlyTokenBudget,
        requestsCount: Number(res.rows[0]?.reqs || 0),
        failuresCount: Number(res.rows[0]?.fails || 0)
      };
    });
  }

  async getPlatformProviderConfig(principal: VerifiedTenantPrincipal): Promise<PlatformAiProviderConfig> {
    return withControlPlaneTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.ai_platform_provider_configs WHERE provider_id = 'GOOGLE_GEMINI'`
      );
      const authMode = resolveGeminiAuthMode();
      if (res.rows.length === 0) {
        return {
          providerId: 'GOOGLE_GEMINI',
          displayName: 'Google Gemini (Central AI Gateway)',
          enabled: true,
          defaultFastModel: 'gemini-3.1-flash-lite',
          defaultStandardModel: 'gemini-4-hydrogen',
          defaultReasoningModel: 'gemini-4-hydrogen',
          fallbackModel: 'gemini-3.1-flash-lite',
          fallbackEnabled: true,
          globalRateLimitRpm: 600,
          estimatedCostPer1kInputUsd: 0.0001,
          estimatedCostPer1kOutputUsd: 0.0004,
          runtimeAuthMode: authMode,
          updatedAt: new Date().toISOString()
        };
      }
      const row = res.rows[0];
      return {
        providerId: 'GOOGLE_GEMINI',
        displayName: String(row.display_name),
        enabled: Boolean(row.enabled),
        defaultFastModel: String(row.default_fast_model),
        defaultStandardModel: String(row.default_standard_model),
        defaultReasoningModel: String(row.default_reasoning_model),
        fallbackModel: String(row.fallback_model),
        fallbackEnabled: Boolean(row.fallback_enabled),
        globalRateLimitRpm: Number(row.global_rate_limit_rpm),
        estimatedCostPer1kInputUsd: Number(row.estimated_cost_per_1k_input_usd),
        estimatedCostPer1kOutputUsd: Number(row.estimated_cost_per_1k_output_usd),
        runtimeAuthMode: authMode,
        updatedAt: new Date(String(row.updated_at)).toISOString()
      };
    });
  }

  async updatePlatformProviderConfig(
    principal: VerifiedTenantPrincipal,
    patch: Partial<PlatformAiProviderConfig>
  ): Promise<PlatformAiProviderConfig> {
    return withControlPlaneTransaction(this.pool, principal, async client => {
      await client.query(
        `UPDATE control_plane.ai_platform_provider_configs
         SET enabled = COALESCE($1, enabled),
             default_fast_model = COALESCE($2, default_fast_model),
             default_standard_model = COALESCE($3, default_standard_model),
             default_reasoning_model = COALESCE($4, default_reasoning_model),
             fallback_model = COALESCE($5, fallback_model),
             fallback_enabled = COALESCE($6, fallback_enabled),
             global_rate_limit_rpm = COALESCE($7, global_rate_limit_rpm),
             updated_by = $8,
             updated_at = now()
         WHERE provider_id = 'GOOGLE_GEMINI'`,
        [
          patch.enabled ?? null,
          patch.defaultFastModel ?? null,
          patch.defaultStandardModel ?? null,
          patch.defaultReasoningModel ?? null,
          patch.fallbackModel ?? null,
          patch.fallbackEnabled ?? null,
          patch.globalRateLimitRpm ?? null,
          principal.email || principal.userId || 'super_admin'
        ]
      );
      return this.getPlatformProviderConfig(principal);
    });
  }

  async getPlatformAiUsageAnalytics(principal: VerifiedTenantPrincipal) {
    return withControlPlaneTransaction(this.pool, principal, async client => {
      const summary = await client.query<Record<string, unknown>>(
        `SELECT
           COUNT(*)::text AS total_requests,
           COUNT(*) FILTER (WHERE status = 'succeeded')::text AS succeeded_requests,
           COUNT(*) FILTER (WHERE status <> 'succeeded')::text AS failed_requests,
           COALESCE(SUM(prompt_tokens), 0)::text AS prompt_tokens,
           COALESCE(SUM(candidates_tokens), 0)::text AS candidates_tokens,
           COALESCE(SUM(total_tokens), 0)::text AS total_tokens,
           ROUND(COALESCE(AVG(latency_ms), 0), 2)::text AS avg_latency_ms
         FROM production.ai_gateway_requests`
      );
      const failures = await client.query<Record<string, unknown>>(
        `SELECT id, tenant_id, application_id, capability, error_code, error_message, created_at
         FROM production.ai_gateway_requests
         WHERE status <> 'succeeded'
         ORDER BY created_at DESC LIMIT 20`
      );
      return {
        summary: summary.rows[0] || {},
        recentFailures: failures.rows,
        runtimeAuthMode: resolveGeminiAuthMode()
      };
    });
  }
}
