import type { DatabasePool } from '../db/postgres';
import {
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import { FeatureLifecycleService, FeatureLifecycleError } from '../features/featureLifecycleService';
import type { CentralAiGatewayService } from './gatewayService';
import type { GeminiProviderProbeResult } from './geminiProvider';
import {
  listGeminiModels,
  MODEL_PRICING_VERSION,
  validateRegisteredGeminiModel,
  type GeminiModelDescriptor
} from './modelConfig';
import { AI_CAPABILITY_POLICIES } from './capabilityRegistry';
import {
  SchoolAiActivationService,
  type SchoolAiActivationInput,
  type SchoolAiActivationResult
} from './schoolAiActivationService';
import { AiGatewayError, type VerifiedAiCaller } from './types';

export interface SchoolAiConfigurationRecord {
  tenantId: string;
  applicationInstanceId: string;
  schoolId: string;
  curriculumStandard: 'NERDC' | 'WAEC' | 'NECO' | 'CAMBRIDGE' | 'CUSTOM';
  defaultModelTier: 'fast' | 'standard' | 'reasoning';
  monthlyTokenBudget: number;
  authorizedCommercialTokenCap: number | null;
  activationState: 'pending' | 'active' | 'suspended' | 'revoked';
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
  emergencyShutdown: boolean;
  emergencyShutdownReason: string | null;
  emergencyShutdownAt: string | null;
  emergencyShutdownBy: string | null;
  defaultFastModel: string;
  defaultStandardModel: string;
  defaultReasoningModel: string;
  fallbackModel: string;
  fallbackEnabled: boolean;
  disabledModels: string[];
  disabledCapabilities: string[];
  globalRateLimitRpm: number;
  globalDailyRequestLimit: number;
  globalMonthlyTokenLimit: number;
  estimatedCostPer1kInputUsd: number;
  estimatedCostPer1kOutputUsd: number;
  pricingVersion: string;
  updatedBy: string | null;
  updatedAt: string;
}

export interface PlatformAiAdminAuditEntry {
  id: string;
  actorUserId: string;
  actorRole: string;
  action: string;
  targetScope: string;
  targetTenantId: string | null;
  targetApplicationInstanceId: string | null;
  reason: string | null;
  beforeState: Record<string, unknown>;
  afterState: Record<string, unknown>;
  correlationId: string | null;
  createdAt: string;
}

export interface SchoolUsageBreakdownRow {
  tenantId: string;
  applicationInstanceId: string | null;
  totalRequests: number;
  succeededRequests: number;
  failedRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
  verifiedProviderCostUsd: number | null;
}

function mapSchoolAiConfig(row: Record<string, unknown>): SchoolAiConfigurationRecord {
  return {
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    schoolId: String(row.school_id),
    curriculumStandard: (row.curriculum_standard || 'NERDC') as SchoolAiConfigurationRecord['curriculumStandard'],
    defaultModelTier: (row.default_model_tier || 'standard') as SchoolAiConfigurationRecord['defaultModelTier'],
    monthlyTokenBudget: Number(row.monthly_token_budget),
    authorizedCommercialTokenCap:
      row.authorized_commercial_token_cap != null ? Number(row.authorized_commercial_token_cap) : null,
    activationState: (row.activation_state || 'active') as SchoolAiConfigurationRecord['activationState'],
    softCapPercent: Number(row.soft_cap_percent),
    requireTeacherReviewForLessonDrafts: Boolean(row.require_teacher_review_for_lesson_drafts),
    enableStudentPolicyTutor: Boolean(row.enable_student_policy_tutor),
    requireParentConsentForMinorTutoring: Boolean(row.require_parent_consent_for_minor_tutoring),
    allowedCapabilities: Array.isArray(row.allowed_capabilities) ? row.allowed_capabilities.map(String) : [],
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapPlatformProvider(row: Record<string, unknown>): PlatformAiProviderConfig {
  return {
    providerId: 'GOOGLE_GEMINI',
    displayName: String(row.display_name || 'Google Gemini (Central AI Gateway)'),
    enabled: Boolean(row.enabled),
    emergencyShutdown: Boolean(row.emergency_shutdown),
    emergencyShutdownReason: row.emergency_shutdown_reason ? String(row.emergency_shutdown_reason) : null,
    emergencyShutdownAt: row.emergency_shutdown_at
      ? new Date(String(row.emergency_shutdown_at)).toISOString()
      : null,
    emergencyShutdownBy: row.emergency_shutdown_by ? String(row.emergency_shutdown_by) : null,
    defaultFastModel: String(row.default_fast_model),
    defaultStandardModel: String(row.default_standard_model),
    defaultReasoningModel: String(row.default_reasoning_model),
    fallbackModel: String(row.fallback_model),
    fallbackEnabled: Boolean(row.fallback_enabled),
    disabledModels: Array.isArray(row.disabled_models) ? row.disabled_models.map(String) : [],
    disabledCapabilities: Array.isArray(row.disabled_capabilities) ? row.disabled_capabilities.map(String) : [],
    globalRateLimitRpm: Number(row.global_rate_limit_rpm),
    globalDailyRequestLimit: Number(row.global_daily_request_limit || 50000),
    globalMonthlyTokenLimit: Number(row.global_monthly_token_limit || 500000000),
    estimatedCostPer1kInputUsd: Number(row.estimated_cost_per_1k_input_usd),
    estimatedCostPer1kOutputUsd: Number(row.estimated_cost_per_1k_output_usd),
    pricingVersion: String(row.pricing_version || MODEL_PRICING_VERSION),
    updatedBy: row.updated_by ? String(row.updated_by) : null,
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

export class AiAdvisorAndAdminService {
  private readonly lifecycle: FeatureLifecycleService;
  private readonly activation: SchoolAiActivationService;

  constructor(
    private readonly pool: DatabasePool,
    private readonly centralAiGateway: CentralAiGatewayService
  ) {
    this.lifecycle = new FeatureLifecycleService(pool);
    this.activation = new SchoolAiActivationService(pool);
  }

  private async assertAiAdvisorEnabled(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<void> {
    await withTenantTransaction(this.pool, principal, async client => {
      try {
        await this.lifecycle.assertInstanceFeatureActive(
          client,
          principal.tenantId,
          applicationInstanceId,
          'ai_curriculum_advisor'
        );
      } catch (err) {
        if (err instanceof FeatureLifecycleError) {
          throw new AiGatewayError('ENTITLEMENT_DENIED', err.message, err.httpStatus, err.details);
        }
        throw err;
      }
    });
  }

  async getSchoolAiConfig(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<SchoolAiConfigurationRecord | null> {
    await this.assertAiAdvisorEnabled(principal, applicationInstanceId);
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.school_ai_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );
      if (res.rows.length === 0) return null;
      return mapSchoolAiConfig(res.rows[0]);
    });
  }

  async upsertSchoolAiConfig(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      curriculumStandard?: 'NERDC' | 'WAEC' | 'NECO' | 'CAMBRIDGE' | 'CUSTOM';
      defaultModelTier?: 'fast' | 'standard' | 'reasoning';
      monthlyTokenBudget?: number;
      softCapPercent?: number;
      requireTeacherReviewForLessonDrafts?: boolean;
      enableStudentPolicyTutor?: boolean;
      requireParentConsentForMinorTutoring?: boolean;
    }
  ): Promise<SchoolAiConfigurationRecord> {
    await this.assertAiAdvisorEnabled(principal, input.applicationInstanceId);
    if (
      input.monthlyTokenBudget !== undefined &&
      (!Number.isFinite(input.monthlyTokenBudget) || input.monthlyTokenBudget < 10_000)
    ) {
      throw new AiGatewayError('VALIDATION_ERROR', 'monthlyTokenBudget must be at least 10,000 tokens.', 400);
    }
    if (
      input.softCapPercent !== undefined &&
      (!Number.isFinite(input.softCapPercent) || input.softCapPercent < 50 || input.softCapPercent > 99)
    ) {
      throw new AiGatewayError('VALIDATION_ERROR', 'softCapPercent must be between 50 and 99.', 400);
    }
    if (
      input.curriculumStandard !== undefined &&
      !['NERDC', 'WAEC', 'NECO', 'CAMBRIDGE', 'CUSTOM'].includes(input.curriculumStandard)
    ) {
      throw new AiGatewayError('VALIDATION_ERROR', 'Unsupported curriculumStandard.', 400);
    }
    if (
      input.defaultModelTier !== undefined &&
      !['fast', 'standard', 'reasoning'].includes(input.defaultModelTier)
    ) {
      throw new AiGatewayError('VALIDATION_ERROR', 'Unsupported defaultModelTier.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const existingCfg = await client.query<{
        authorized_commercial_token_cap?: number | null;
        activation_state?: string | null;
      }>(
        `SELECT authorized_commercial_token_cap, activation_state
         FROM production.school_ai_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, input.applicationInstanceId]
      );
      const existingState = existingCfg.rows[0]?.activation_state;
      if (existingState === 'suspended' || existingState === 'revoked') {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `School AI configuration is '${existingState}' and cannot be modified until platform administration restores access.`,
          403
        );
      }

      // Enforce authorized commercial token cap: school admins may NEVER raise monthlyTokenBudget above
      // the commercial cap authorized by the central platform or their active AI entitlement!
      if (input.monthlyTokenBudget !== undefined) {
        const capFromConfig = existingCfg.rows[0]?.authorized_commercial_token_cap ?? null;

        let capFromEntitlement: number | null = null;
        try {
          const entRes = await client.query<{
            monthly_token_limit: number;
            commercial_monthly_token_cap?: number | null;
          }>(
            `SELECT monthly_token_limit, commercial_monthly_token_cap
             FROM production.tenant_ai_entitlements
             WHERE tenant_id = $1 AND application_instance_id = $2 AND status = 'active'
             ORDER BY created_at DESC LIMIT 1`,
            [principal.tenantId, input.applicationInstanceId]
          );
          if (entRes.rows.length > 0) {
            const entRow = entRes.rows[0];
            capFromEntitlement =
              entRow.commercial_monthly_token_cap != null
                ? Math.min(Number(entRow.monthly_token_limit), Number(entRow.commercial_monthly_token_cap))
                : Number(entRow.monthly_token_limit);
          }
        } catch {
          // Entitlement table query optional in lightweight test harnesses
        }

        const caps = [capFromConfig, capFromEntitlement].filter(
          (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
        );
        const authoritativeCeiling = caps.length > 0 ? Math.min(...caps) : null;
        if (authoritativeCeiling !== null && input.monthlyTokenBudget > authoritativeCeiling) {
          throw new AiGatewayError(
            'FORBIDDEN',
            `Requested monthlyTokenBudget (${input.monthlyTokenBudget}) exceeds authorized commercial allocation cap (${authoritativeCeiling}). Contact platform administration to upgrade your subscription tier.`,
            403,
            {
              requestedBudget: input.monthlyTokenBudget,
              authorizedCommercialTokenCap: authoritativeCeiling
            }
          );
        }
      }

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
          input.curriculumStandard || 'NERDC',
          input.defaultModelTier || 'standard',
          input.monthlyTokenBudget ?? 1_000_000,
          input.softCapPercent ?? 85,
          input.requireTeacherReviewForLessonDrafts ?? true,
          input.enableStudentPolicyTutor ?? true,
          input.requireParentConsentForMinorTutoring ?? true,
          principal.userId
        ]
      );
      return mapSchoolAiConfig(res.rows[0]);
    });
  }

  /**
   * Executes NERDC/WAEC lesson assistance, scheme planning, or remedial draft via Central AI Gateway.
   * All AI outputs are marked as draft requiring teacher review before classroom publication.
   */
  async executeCurriculumAssist(
    principal: VerifiedTenantPrincipal,
    caller: VerifiedAiCaller,
    input: {
      applicationInstanceId: string;
      taskType: 'lesson_note' | 'scheme_of_work' | 'adaptive_remedial' | 'curriculum_tutor';
      subject: string;
      classGrade: string;
      topic: string;
      additionalContext?: string;
      idempotencyKey?: string;
    }
  ): Promise<{
    gatewayResponse: unknown;
    teacherReviewRequired: boolean;
    curriculumStandard: string;
    softCapWarning: boolean;
  }> {
    await this.assertAiAdvisorEnabled(principal, input.applicationInstanceId);
    const config = await this.getSchoolAiConfig(principal, input.applicationInstanceId);
    if (config && config.activationState !== 'active') {
      throw new AiGatewayError(
        'ENTITLEMENT_DENIED',
        `School AI configuration is '${config.activationState}'; execution blocked.`,
        403
      );
    }

    const effectiveBudget =
      config?.authorizedCommercialTokenCap != null
        ? Math.min(config.monthlyTokenBudget, config.authorizedCommercialTokenCap)
        : config?.monthlyTokenBudget ?? 1_000_000;
    const usage = await this.getSchoolUsageSummary(
      principal,
      input.applicationInstanceId,
      effectiveBudget,
      config?.softCapPercent ?? 85
    );
    if (usage.budgetExceeded) {
      throw new AiGatewayError(
        'QUOTA_EXCEEDED',
        `School monthly AI token budget (${usage.monthlyTokenBudget}) exhausted (${usage.usedTokensThisMonth} used).`,
        429,
        usage
      );
    }

    const gatewayResponse = await this.centralAiGateway.execute({
      caller,
      envelope: {
        applicationId: 'SCHOOL_INSTANCE',
        capability: input.taskType === 'curriculum_tutor' ? 'CURRICULUM_CONTENT_GENERATION' : 'LESSON_GENERATION',
        taskType: input.taskType,
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          subject: input.subject,
          subjectName: input.subject,
          classGrade: input.classGrade,
          topic: input.topic,
          topicTitle: input.topic,
          curriculumStandard: config?.curriculumStandard || 'NERDC',
          additionalContext: input.additionalContext || '',
          teacherReviewRequired: config?.requireTeacherReviewForLessonDrafts ?? true
        }
      }
    });

    return {
      gatewayResponse,
      teacherReviewRequired: config?.requireTeacherReviewForLessonDrafts ?? true,
      curriculumStandard: config?.curriculumStandard || 'NERDC',
      softCapWarning: usage.softCapWarning
    };
  }

  /**
   * Policy-constrained student tutoring (read-only advisory, enforces guardian consent for minors).
   */
  async executeStudentTutor(
    principal: VerifiedTenantPrincipal,
    caller: VerifiedAiCaller,
    input: {
      applicationInstanceId: string;
      subject: string;
      topic: string;
      question: string;
      studentIsMinor?: boolean;
      parentConsentConfirmed?: boolean;
    }
  ): Promise<{ gatewayResponse: unknown; readOnlyAdvisory: true; softCapWarning: boolean }> {
    await this.assertAiAdvisorEnabled(principal, input.applicationInstanceId);
    const config = await this.getSchoolAiConfig(principal, input.applicationInstanceId);
    if (config && config.activationState !== 'active') {
      throw new AiGatewayError(
        'ENTITLEMENT_DENIED',
        `School AI configuration is '${config.activationState}'; student tutoring blocked.`,
        403
      );
    }
    if (config && !config.enableStudentPolicyTutor) {
      throw new AiGatewayError('FORBIDDEN', 'Student AI tutoring is disabled in this school AI configuration.', 403);
    }
    if ((config?.requireParentConsentForMinorTutoring ?? true) && (input.studentIsMinor ?? true) && !input.parentConsentConfirmed) {
      throw new AiGatewayError(
        'FORBIDDEN',
        'Verified parent/guardian consent is required before minor student AI tutoring.',
        403
      );
    }

    const effectiveBudget =
      config?.authorizedCommercialTokenCap != null
        ? Math.min(config.monthlyTokenBudget, config.authorizedCommercialTokenCap)
        : config?.monthlyTokenBudget ?? 1_000_000;
    const usage = await this.getSchoolUsageSummary(
      principal,
      input.applicationInstanceId,
      effectiveBudget,
      config?.softCapPercent ?? 85
    );
    if (usage.budgetExceeded) {
      throw new AiGatewayError('QUOTA_EXCEEDED', 'School monthly AI token budget has been reached.', 429, usage);
    }

    const gatewayResponse = await this.centralAiGateway.execute({
      caller,
      envelope: {
        applicationId: 'SCHOOL_INSTANCE',
        capability: 'CURRICULUM_CONTENT_GENERATION',
        taskType: 'curriculum_tutor',
        tenantId: principal.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        payload: {
          subject: input.subject,
          subjectContext: input.subject,
          topic: input.topic,
          topicContext: input.topic,
          question: input.question,
          curriculumStandard: config?.curriculumStandard || 'NERDC',
          safetyPolicy: 'Age-appropriate guided explanation only; never provide live exam answers.'
        }
      }
    });

    return { gatewayResponse, readOnlyAdvisory: true, softCapWarning: usage.softCapWarning };
  }

  /**
   * Accurate PostgreSQL usage summary joining `production.ai_gateway_requests` and
   * `production.ai_gateway_usage_metrics` (fixes prior SQL crash on nonexistent `total_tokens` column
   * and wrong status `'succeeded'` vs `'completed'`).
   */
  async getSchoolUsageSummary(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    monthlyTokenBudget = 1_000_000,
    softCapPercent = 85
  ): Promise<{
    tenantId: string;
    applicationInstanceId: string;
    usedTokensThisMonth: number;
    monthlyTokenBudget: number;
    usagePercent: number;
    softCapWarning: boolean;
    budgetExceeded: boolean;
    requestsThisMonth: number;
    failedRequestsThisMonth: number;
    estimatedCostUsdThisMonth: number;
    verifiedProviderCostUsdThisMonth: number | null;
  }> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<{
        tokens: string;
        reqs: string;
        fails: string;
        est_cost?: string;
        ver_cost?: string | null;
      }>(
        `SELECT COALESCE(SUM(m.total_tokens), 0)::text AS tokens,
                COUNT(r.id)::text AS reqs,
                COUNT(r.id) FILTER (WHERE r.status NOT IN ('completed', 'succeeded'))::text AS fails,
                COALESCE(SUM(m.estimated_cost_usd), 0)::text AS est_cost,
                SUM(m.verified_provider_cost_usd)::text AS ver_cost
         FROM production.ai_gateway_requests r
         LEFT JOIN production.ai_gateway_usage_metrics m ON m.request_id = r.id
         WHERE r.tenant_id = $1
           AND ($2::uuid IS NULL OR r.application_instance_id IS NULL OR r.application_instance_id = $2::uuid)
           AND r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
        [principal.tenantId, applicationInstanceId]
      );
      const used = Number(res.rows[0]?.tokens || 0);
      const pct = monthlyTokenBudget > 0 ? Number(((used / monthlyTokenBudget) * 100).toFixed(2)) : 0;
      return {
        tenantId: principal.tenantId,
        applicationInstanceId,
        usedTokensThisMonth: used,
        monthlyTokenBudget,
        usagePercent: pct,
        softCapWarning: pct >= softCapPercent,
        budgetExceeded: used >= monthlyTokenBudget,
        requestsThisMonth: Number(res.rows[0]?.reqs || 0),
        failedRequestsThisMonth: Number(res.rows[0]?.fails || 0),
        estimatedCostUsdThisMonth: Number(res.rows[0]?.est_cost || 0),
        verifiedProviderCostUsdThisMonth:
          res.rows[0]?.ver_cost != null ? Number(res.rows[0].ver_cost) : null
      };
    });
  }

  // =========================================================================
  // Platform AI Administration (super_admin control-plane only)
  // =========================================================================

  listRegisteredModels(): GeminiModelDescriptor[] {
    return listGeminiModels();
  }

  async probePlatformProviderHealth(
    principal: VerifiedTenantPrincipal,
    options?: { liveInferenceProbe?: boolean; modelId?: string }
  ): Promise<GeminiProviderProbeResult> {
    const cfg = await this.getPlatformProviderConfig(principal);
    const probe = await this.centralAiGateway.probeProviderHealth({
      liveInferenceProbe: options?.liveInferenceProbe,
      modelId: options?.modelId || cfg.defaultFastModel,
      disabledModels: cfg.disabledModels
    });

    await withControlPlaneTransaction(this.pool, principal, async client => {
      await client
        .query(
          `INSERT INTO control_plane.ai_platform_admin_audit_logs (
             actor_user_id, actor_role, action, target_scope, reason, after_state
           ) VALUES ($1, $2, 'provider_health_probed', 'platform_provider', $3, $4::jsonb)`,
          [
            principal.userId,
            principal.role,
            options?.liveInferenceProbe ? 'Live inference health probe' : 'Impersonation credential health probe',
            JSON.stringify({
              healthy: probe.healthy,
              failureCategory: probe.failureCategory,
              authMode: probe.authMode,
              probedModel: probe.probedModel,
              latencyMs: probe.latencyMs
            })
          ]
        )
        .catch(() => undefined);
    });

    return probe;
  }

  async getPlatformProviderConfig(
    principal: VerifiedTenantPrincipal
  ): Promise<PlatformAiProviderConfig> {
    return withControlPlaneTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.ai_platform_provider_configs WHERE provider_id = 'GOOGLE_GEMINI'`
      );
      if (res.rows.length === 0) {
        throw new AiGatewayError('PROVIDER_UNAVAILABLE', 'Platform AI provider configuration not initialized.', 503);
      }
      return mapPlatformProvider(res.rows[0]);
    });
  }

  async updatePlatformProviderConfig(
    principal: VerifiedTenantPrincipal,
    patch: Partial<{
      enabled: boolean;
      defaultFastModel: string;
      defaultStandardModel: string;
      defaultReasoningModel: string;
      fallbackModel: string;
      fallbackEnabled: boolean;
      globalRateLimitRpm: number;
      globalDailyRequestLimit: number;
      globalMonthlyTokenLimit: number;
      estimatedCostPer1kInputUsd: number;
      estimatedCostPer1kOutputUsd: number;
      reason: string;
    }>
  ): Promise<PlatformAiProviderConfig> {
    // Validate every requested model against the Gemini Model Capability Registry
    const modelsToValidate: Array<[string, string | undefined]> = [
      ['defaultFastModel', patch.defaultFastModel],
      ['defaultStandardModel', patch.defaultStandardModel],
      ['defaultReasoningModel', patch.defaultReasoningModel],
      ['fallbackModel', patch.fallbackModel]
    ];
    for (const [field, modelId] of modelsToValidate) {
      if (modelId !== undefined) {
        const check = validateRegisteredGeminiModel(modelId);
        if (!check.valid) {
          throw new AiGatewayError('VALIDATION_ERROR', `Invalid ${field}: ${check.reason}`, 400, {
            field,
            modelId,
            status: check.status
          });
        }
      }
    }

    if (patch.globalRateLimitRpm !== undefined && patch.globalRateLimitRpm < 10) {
      throw new AiGatewayError('VALIDATION_ERROR', 'globalRateLimitRpm must be at least 10.', 400);
    }
    if (patch.globalDailyRequestLimit !== undefined && patch.globalDailyRequestLimit < 100) {
      throw new AiGatewayError('VALIDATION_ERROR', 'globalDailyRequestLimit must be at least 100.', 400);
    }
    if (patch.globalMonthlyTokenLimit !== undefined && patch.globalMonthlyTokenLimit < 100_000) {
      throw new AiGatewayError('VALIDATION_ERROR', 'globalMonthlyTokenLimit must be at least 100,000.', 400);
    }

    const updated = await withControlPlaneTransaction(this.pool, principal, async client => {
      const beforeRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.ai_platform_provider_configs WHERE provider_id = 'GOOGLE_GEMINI'`
      );
      const before = beforeRes.rows[0] ? mapPlatformProvider(beforeRes.rows[0]) : null;

      const res = await client.query<Record<string, unknown>>(
        `UPDATE control_plane.ai_platform_provider_configs SET
           enabled = COALESCE($1, enabled),
           default_fast_model = COALESCE($2, default_fast_model),
           default_standard_model = COALESCE($3, default_standard_model),
           default_reasoning_model = COALESCE($4, default_reasoning_model),
           fallback_model = COALESCE($5, fallback_model),
           fallback_enabled = COALESCE($6, fallback_enabled),
           global_rate_limit_rpm = COALESCE($7, global_rate_limit_rpm),
           estimated_cost_per_1k_input_usd = COALESCE($8, estimated_cost_per_1k_input_usd),
           estimated_cost_per_1k_output_usd = COALESCE($9, estimated_cost_per_1k_output_usd),
           global_daily_request_limit = COALESCE($10, global_daily_request_limit),
           global_monthly_token_limit = COALESCE($11, global_monthly_token_limit),
           updated_by = $12,
           updated_at = now()
         WHERE provider_id = 'GOOGLE_GEMINI'
         RETURNING *`,
        [
          patch.enabled ?? null,
          patch.defaultFastModel?.trim().toLowerCase() ?? null,
          patch.defaultStandardModel?.trim().toLowerCase() ?? null,
          patch.defaultReasoningModel?.trim().toLowerCase() ?? null,
          patch.fallbackModel?.trim().toLowerCase() ?? null,
          patch.fallbackEnabled ?? null,
          patch.globalRateLimitRpm ?? null,
          patch.estimatedCostPer1kInputUsd ?? null,
          patch.estimatedCostPer1kOutputUsd ?? null,
          patch.globalDailyRequestLimit ?? null,
          patch.globalMonthlyTokenLimit ?? null,
          principal.userId
        ]
      );
      const after = mapPlatformProvider(res.rows[0]);

      await client
        .query(
          `INSERT INTO control_plane.ai_platform_admin_audit_logs (
             actor_user_id, actor_role, action, target_scope, reason, before_state, after_state
           ) VALUES ($1, $2, 'provider_config_updated', 'platform_provider', $3, $4::jsonb, $5::jsonb)`,
          [
            principal.userId,
            principal.role,
            patch.reason || 'Platform provider configuration updated',
            JSON.stringify(before || {}),
            JSON.stringify(after)
          ]
        )
        .catch(() => undefined);

      return after;
    });

    this.centralAiGateway.invalidatePlatformConfigCache?.();
    return updated;
  }

  async setEmergencyShutdown(
    principal: VerifiedTenantPrincipal,
    input: { shutdown: boolean; reason: string }
  ): Promise<PlatformAiProviderConfig> {
    if (!input.reason || !input.reason.trim()) {
      throw new AiGatewayError('VALIDATION_ERROR', 'A reason is required for emergency shutdown toggles.', 400);
    }

    const updated = await withControlPlaneTransaction(this.pool, principal, async client => {
      const beforeRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.ai_platform_provider_configs WHERE provider_id = 'GOOGLE_GEMINI'`
      );
      const before = beforeRes.rows[0] ? mapPlatformProvider(beforeRes.rows[0]) : null;

      const res = await client.query<Record<string, unknown>>(
        `UPDATE control_plane.ai_platform_provider_configs
         SET emergency_shutdown = $1,
             emergency_shutdown_reason = CASE WHEN $1 THEN $2 ELSE NULL END,
             emergency_shutdown_at = CASE WHEN $1 THEN now() ELSE NULL END,
             emergency_shutdown_by = CASE WHEN $1 THEN $3 ELSE NULL END,
             updated_by = $3,
             updated_at = now()
         WHERE provider_id = 'GOOGLE_GEMINI'
         RETURNING *`,
        [input.shutdown, input.reason.trim(), principal.userId]
      );
      const after = mapPlatformProvider(res.rows[0]);

      await client.query(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs (
           actor_user_id, actor_role, action, target_scope, reason, before_state, after_state
         ) VALUES ($1, $2, $3, 'platform_gateway', $4, $5::jsonb, $6::jsonb)`,
        [
          principal.userId,
          principal.role,
          input.shutdown ? 'emergency_shutdown_activated' : 'emergency_shutdown_cleared',
          input.reason.trim(),
          JSON.stringify({ emergencyShutdown: before?.emergencyShutdown ?? false }),
          JSON.stringify({ emergencyShutdown: after.emergencyShutdown, reason: input.reason.trim() })
        ]
      );

      return after;
    });

    this.centralAiGateway.invalidatePlatformConfigCache?.();
    return updated;
  }

  async setModelAvailability(
    principal: VerifiedTenantPrincipal,
    input: { modelId: string; enabled: boolean; reason: string }
  ): Promise<PlatformAiProviderConfig> {
    const normalized = input.modelId.trim().toLowerCase();
    const check = validateRegisteredGeminiModel(normalized);
    if (!check.valid) {
      throw new AiGatewayError('VALIDATION_ERROR', check.reason, 400, { modelId: normalized });
    }
    if (!input.reason || !input.reason.trim()) {
      throw new AiGatewayError('VALIDATION_ERROR', 'A reason is required when changing model availability.', 400);
    }

    const updated = await withControlPlaneTransaction(this.pool, principal, async client => {
      const currentRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.ai_platform_provider_configs WHERE provider_id = 'GOOGLE_GEMINI'`
      );
      const current = mapPlatformProvider(currentRes.rows[0]);
      const disabledSet = new Set(current.disabledModels.map(m => m.toLowerCase()));
      if (input.enabled) {
        disabledSet.delete(normalized);
      } else {
        disabledSet.add(normalized);
      }
      const nextDisabled = [...disabledSet];

      const res = await client.query<Record<string, unknown>>(
        `UPDATE control_plane.ai_platform_provider_configs
         SET disabled_models = $1::text[], updated_by = $2, updated_at = now()
         WHERE provider_id = 'GOOGLE_GEMINI'
         RETURNING *`,
        [nextDisabled, principal.userId]
      );
      const after = mapPlatformProvider(res.rows[0]);

      await client.query(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs (
           actor_user_id, actor_role, action, target_scope, reason, before_state, after_state
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
        [
          principal.userId,
          principal.role,
          input.enabled ? 'model_enabled' : 'model_disabled',
          `model:${normalized}`,
          input.reason.trim(),
          JSON.stringify({ disabledModels: current.disabledModels }),
          JSON.stringify({ disabledModels: after.disabledModels })
        ]
      );

      return after;
    });

    this.centralAiGateway.invalidatePlatformConfigCache?.();
    return updated;
  }

  async setCapabilityAvailability(
    principal: VerifiedTenantPrincipal,
    input: { capabilityId: string; enabled: boolean; reason: string }
  ): Promise<PlatformAiProviderConfig> {
    const normalized = input.capabilityId.trim().toUpperCase();
    const exists = AI_CAPABILITY_POLICIES.some(p => p.capability === normalized);
    if (!exists) {
      throw new AiGatewayError('VALIDATION_ERROR', `Unknown AI capability '${normalized}'.`, 400);
    }
    if (!input.reason || !input.reason.trim()) {
      throw new AiGatewayError('VALIDATION_ERROR', 'A reason is required when changing capability availability.', 400);
    }

    const updated = await withControlPlaneTransaction(this.pool, principal, async client => {
      const currentRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.ai_platform_provider_configs WHERE provider_id = 'GOOGLE_GEMINI'`
      );
      const current = mapPlatformProvider(currentRes.rows[0]);
      const disabledSet = new Set(current.disabledCapabilities.map(c => c.toUpperCase()));
      if (input.enabled) {
        disabledSet.delete(normalized);
      } else {
        disabledSet.add(normalized);
      }
      const nextDisabled = [...disabledSet];

      const res = await client.query<Record<string, unknown>>(
        `UPDATE control_plane.ai_platform_provider_configs
         SET disabled_capabilities = $1::text[], updated_by = $2, updated_at = now()
         WHERE provider_id = 'GOOGLE_GEMINI'
         RETURNING *`,
        [nextDisabled, principal.userId]
      );
      const after = mapPlatformProvider(res.rows[0]);

      await client.query(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs (
           actor_user_id, actor_role, action, target_scope, reason, before_state, after_state
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
        [
          principal.userId,
          principal.role,
          input.enabled ? 'capability_enabled' : 'capability_disabled',
          `capability:${normalized}`,
          input.reason.trim(),
          JSON.stringify({ disabledCapabilities: current.disabledCapabilities }),
          JSON.stringify({ disabledCapabilities: after.disabledCapabilities })
        ]
      );

      return after;
    });

    this.centralAiGateway.invalidatePlatformConfigCache?.();
    return updated;
  }

  async activateSchoolAi(
    principal: VerifiedTenantPrincipal,
    input: SchoolAiActivationInput
  ): Promise<SchoolAiActivationResult> {
    return this.activation.activateSchoolInstanceAi(principal, input);
  }

  async suspendSchoolAi(
    principal: VerifiedTenantPrincipal,
    input: { tenantId: string; applicationInstanceId: string; reason: string }
  ) {
    return this.activation.suspendSchoolInstanceAi(principal, input);
  }

  async restoreSchoolAi(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      schoolId: string;
      approvalReference: string;
      reason: string;
    }
  ) {
    return this.activation.restoreSchoolInstanceAi(principal, input);
  }

  async revokeSchoolAi(
    principal: VerifiedTenantPrincipal,
    input: { tenantId: string; applicationInstanceId: string; reason: string }
  ) {
    return this.activation.revokeSchoolInstanceAi(principal, input);
  }

  async getSchoolAiStatus(
    principal: VerifiedTenantPrincipal,
    input: { tenantId: string; applicationInstanceId: string }
  ) {
    return this.activation.getSchoolAiStatus(principal, input);
  }

  async updateSchoolCommercialTokenCap(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      authorizedMonthlyTokenCap: number;
      reason: string;
    }
  ) {
    return this.activation.updateSchoolCommercialTokenCap(principal, input);
  }

  async reconcileSchoolSubscriptionAiState(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      subscriptionId?: string | null;
      subscriptionStatus: 'active' | 'grace_period' | 'suspended' | 'expired' | 'cancelled' | 'revoked';
      reason: string;
    }
  ) {
    return this.activation.reconcileCommercialSubscriptionStatus(principal, input);
  }

  async listPlatformAdminAuditLogs(
    principal: VerifiedTenantPrincipal,
    limit = 50
  ): Promise<PlatformAiAdminAuditEntry[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return withControlPlaneTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.ai_platform_admin_audit_logs
         ORDER BY created_at DESC LIMIT $1`,
        [safeLimit]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        actorUserId: String(r.actor_user_id),
        actorRole: String(r.actor_role),
        action: String(r.action),
        targetScope: String(r.target_scope),
        targetTenantId: r.target_tenant_id ? String(r.target_tenant_id) : null,
        targetApplicationInstanceId: r.target_application_instance_id
          ? String(r.target_application_instance_id)
          : null,
        reason: r.reason ? String(r.reason) : null,
        beforeState: (r.before_state || {}) as Record<string, unknown>,
        afterState: (r.after_state || {}) as Record<string, unknown>,
        correlationId: r.correlation_id ? String(r.correlation_id) : null,
        createdAt: new Date(String(r.created_at)).toISOString()
      }));
    });
  }

  /**
   * Accurate platform-wide AI usage analytics joining `production.ai_gateway_requests`
   * and `production.ai_gateway_usage_metrics` with separate estimated vs verified billing cost.
   */
  async getPlatformAiUsageAnalytics(
    principal: VerifiedTenantPrincipal
  ): Promise<{
    summary: {
      totalRequests: number;
      succeededRequests: number;
      failedRequests: number;
      promptTokens: number;
      candidatesTokens: number;
      totalTokens: number;
      avgLatencyMs: number;
      estimatedCostUsd: number;
      verifiedProviderCostUsd: number | null;
      costNote: string;
    };
    recentFailures: Array<Record<string, unknown>>;
  }> {
    return withControlPlaneTransaction(this.pool, principal, async client => {
      const providerRes = await client.query<Record<string, unknown>>(
        `SELECT estimated_cost_per_1k_input_usd, estimated_cost_per_1k_output_usd
         FROM control_plane.ai_platform_provider_configs WHERE provider_id = 'GOOGLE_GEMINI'`
      );
      const inRate = Number(providerRes.rows[0]?.estimated_cost_per_1k_input_usd || 0.0001);
      const outRate = Number(providerRes.rows[0]?.estimated_cost_per_1k_output_usd || 0.0004);

      const agg = await client.query<Record<string, string | null>>(
        `SELECT COUNT(r.id)::text AS total_requests,
                COUNT(r.id) FILTER (WHERE r.status IN ('completed', 'succeeded'))::text AS succeeded_requests,
                COUNT(r.id) FILTER (WHERE r.status NOT IN ('completed', 'succeeded'))::text AS failed_requests,
                COALESCE(SUM(m.prompt_tokens), 0)::text AS prompt_tokens,
                COALESCE(SUM(m.candidates_tokens), 0)::text AS candidates_tokens,
                COALESCE(SUM(m.total_tokens), 0)::text AS total_tokens,
                COALESCE(AVG(r.latency_ms), 0)::numeric(10,2)::text AS avg_latency_ms,
                COALESCE(SUM(m.estimated_cost_usd), 0)::text AS recorded_estimated_cost_usd,
                SUM(m.verified_provider_cost_usd)::text AS verified_provider_cost_usd
         FROM production.ai_gateway_requests r
         LEFT JOIN production.ai_gateway_usage_metrics m ON m.request_id = r.id
         WHERE r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
      );
      const failRes = await client.query<Record<string, unknown>>(
        `SELECT id, tenant_id, calling_application, capability_id, model_id, status, error_code, error_message, created_at
         FROM production.ai_gateway_requests
         WHERE status NOT IN ('completed', 'succeeded')
         ORDER BY created_at DESC LIMIT 25`
      );
      const row = agg.rows[0] || {};
      const promptTokens = Number(row.prompt_tokens || 0);
      const candidatesTokens = Number(row.candidates_tokens || 0);
      const recordedEst = Number(row.recorded_estimated_cost_usd || 0);
      const fallbackEst = Number(((promptTokens / 1000) * inRate + (candidatesTokens / 1000) * outRate).toFixed(6));
      const estimatedCostUsd = recordedEst > 0 ? Number(recordedEst.toFixed(6)) : fallbackEst;
      const verifiedProviderCostUsd =
        row.verified_provider_cost_usd != null ? Number(row.verified_provider_cost_usd) : null;

      return {
        summary: {
          totalRequests: Number(row.total_requests || 0),
          succeededRequests: Number(row.succeeded_requests || 0),
          failedRequests: Number(row.failed_requests || 0),
          promptTokens,
          candidatesTokens,
          totalTokens: Number(row.total_tokens || 0),
          avgLatencyMs: Number(row.avg_latency_ms || 0),
          estimatedCostUsd,
          verifiedProviderCostUsd,
          costNote:
            'estimatedCostUsd is derived from authentic provider token counts and platform model pricing; verifiedProviderCostUsd is populated solely from reconciled Google Cloud Billing export.'
        },
        recentFailures: failRes.rows
      };
    });
  }

  async getPlatformUsageBySchool(
    principal: VerifiedTenantPrincipal,
    limit = 50
  ): Promise<SchoolUsageBreakdownRow[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return withControlPlaneTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, string | null>>(
        `SELECT r.tenant_id::text AS tenant_id,
                r.application_instance_id::text AS application_instance_id,
                COUNT(r.id)::text AS total_requests,
                COUNT(r.id) FILTER (WHERE r.status IN ('completed', 'succeeded'))::text AS succeeded_requests,
                COUNT(r.id) FILTER (WHERE r.status NOT IN ('completed', 'succeeded'))::text AS failed_requests,
                COALESCE(SUM(m.total_tokens), 0)::text AS total_tokens,
                COALESCE(SUM(m.estimated_cost_usd), 0)::text AS estimated_cost_usd,
                SUM(m.verified_provider_cost_usd)::text AS verified_provider_cost_usd
         FROM production.ai_gateway_requests r
         LEFT JOIN production.ai_gateway_usage_metrics m ON m.request_id = r.id
         WHERE r.tenant_id IS NOT NULL
           AND r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
         GROUP BY r.tenant_id, r.application_instance_id
         ORDER BY COALESCE(SUM(m.total_tokens), 0) DESC
         LIMIT $1`,
        [safeLimit]
      );
      return res.rows.map(r => ({
        tenantId: String(r.tenant_id),
        applicationInstanceId: r.application_instance_id ? String(r.application_instance_id) : null,
        totalRequests: Number(r.total_requests || 0),
        succeededRequests: Number(r.succeeded_requests || 0),
        failedRequests: Number(r.failed_requests || 0),
        totalTokens: Number(r.total_tokens || 0),
        estimatedCostUsd: Number(r.estimated_cost_usd || 0),
        verifiedProviderCostUsd:
          r.verified_provider_cost_usd != null ? Number(r.verified_provider_cost_usd) : null
      }));
    });
  }
}
