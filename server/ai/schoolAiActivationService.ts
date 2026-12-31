import crypto from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { AiApplicationId, AiCapabilityId } from '../../packages/shared-types/src/aiGatewayContracts';
function isSuperAdminRole(role: string | undefined | null): boolean {
  return role === 'super_admin';
}
import { ALLOWED_GEMINI_MODELS, DEFAULT_FAST_MODEL, DEFAULT_STANDARD_MODEL } from './modelConfig';
import { AiGatewayError } from './types';

export type CommercialSubscriptionStatus =
  | 'active'
  | 'grace_period'
  | 'suspended'
  | 'expired'
  | 'cancelled'
  | 'revoked'
  | 'pending';

export interface SchoolAiActivationInput {
  tenantId: string;
  applicationInstanceId: string;
  schoolId: string;
  applicationId?: Extract<AiApplicationId, 'CURRICULUM_FLOW' | 'SCHOOL_INSTANCE'>;
  allowedCapabilities?: AiCapabilityId[];
  allowedModels?: string[];
  authorizedMonthlyTokenCap: number;
  initialSchoolTokenBudget?: number;
  dailyRequestLimit?: number;
  monthlyRequestLimit?: number;
  maxConcurrentRequests?: number;
  curriculumStandard?: 'NERDC' | 'WAEC' | 'NECO' | 'CAMBRIDGE' | 'CUSTOM';
  subscriptionId?: string | null;
  subscriptionStatus?: CommercialSubscriptionStatus;
  expiresAt?: string;
  idempotencyKey?: string;
  correlationId?: string;
}

export interface SchoolAiActivationResult {
  readonly idempotentReplay: boolean;
  readonly activationStatus: 'active' | 'suspended' | 'revoked';
  readonly tenantId: string;
  readonly applicationInstanceId: string;
  readonly schoolId: string;
  readonly applicationId: Extract<AiApplicationId, 'CURRICULUM_FLOW' | 'SCHOOL_INSTANCE'>;
  readonly entitlementId: string;
  readonly authorizedCommercialTokenCap: number;
  readonly configuredMonthlyTokenBudget: number;
  readonly allowedCapabilities: AiCapabilityId[];
  readonly allowedModels: string[];
  readonly subscriptionId: string | null;
  readonly subscriptionStatus: CommercialSubscriptionStatus;
  readonly activatedAt: string;
  readonly correlationId: string;
}

const DEFAULT_SCHOOL_AI_CAPABILITIES: readonly AiCapabilityId[] = [
  'LESSON_GENERATION',
  'CURRICULUM_CONTENT_GENERATION',
  'SCHOOL_EXAMINATION_GENERATION',
  'SCHOOL_CBT_GENERATION',
  'SCHOOL_QUESTION_BANK_GENERATION',
  'SCHOOL_ASSESSMENT_GENERATION',
  'MARKING_ASSISTANCE'
];

const DEFAULT_CURRICULUM_FLOW_CAPABILITIES: readonly AiCapabilityId[] = [
  'LESSON_GENERATION',
  'CURRICULUM_CONTENT_GENERATION',
  'EXAMINATION_GENERATION',
  'CBT_GENERATION',
  'QUESTION_BANK_GENERATION',
  'ASSESSMENT_SUPPORT',
  'MARKING_ASSISTANCE'
];

/**
 * Authoritative School AI Activation Lifecycle Service.
 *
 * Bridges school provisioning, commercial subscriptions, `tenant_ai_entitlements`,
 * `school_ai_configurations`, and Central AI Gateway enforcement.
 *
 * Guarantees:
 *  - School instances NEVER receive platform Gemini API keys or GCP service-account keys.
 *  - Activation fails closed unless the school instance is provisioned AND holds an active
 *    (or grace-period) commercial subscription.
 *  - Idempotent activation via `idempotencyKey` and composite upserts.
 *  - School-configured `monthlyTokenBudget` is clamped <= `authorizedCommercialTokenCap`.
 *  - Suspension, approved restoration, and revocation are atomically propagated and audited.
 */
export class SchoolAiActivationService {
  constructor(private readonly pool: DatabasePool) {}

  private assertPlatformAuthority(principal: VerifiedTenantPrincipal): void {
    if (!isSuperAdminRole(principal.role)) {
      throw new AiGatewayError(
        'FORBIDDEN',
        'Platform control-plane authority (super_admin) is required to manage school AI activation lifecycle.',
        403
      );
    }
  }

  private async verifyProvisionedInstanceAndSubscription(
    client: DatabaseClient,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      schoolId: string;
      explicitSubscriptionId?: string | null;
      explicitSubscriptionStatus?: CommercialSubscriptionStatus;
    }
  ): Promise<{
    subscriptionId: string | null;
    subscriptionStatus: CommercialSubscriptionStatus;
    subscriptionEndsAt: string | null;
  }> {
    // 1. Verify application instance is provisioned and belongs to tenant
    const instRes = await client.query<{ id: string; status: string; tenant_id: string }>(
      `SELECT id, status, tenant_id
       FROM production.application_instances
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [input.tenantId, input.applicationInstanceId]
    );
    if (instRes.rows.length === 0) {
      throw new AiGatewayError(
        'ENTITLEMENT_DENIED',
        `School application instance '${input.applicationInstanceId}' is not provisioned under tenant '${input.tenantId}'.`,
        404,
        { tenantId: input.tenantId, applicationInstanceId: input.applicationInstanceId }
      );
    }
    const instStatus = String(instRes.rows[0].status || '').toLowerCase();
    if (['failed', 'deprovisioned', 'terminated', 'suspended', 'revoked'].includes(instStatus)) {
      throw new AiGatewayError(
        'ENTITLEMENT_DENIED',
        `Cannot activate AI for school instance in status '${instStatus}'.`,
        409,
        { instanceStatus: instStatus }
      );
    }

    // 2. Verify active commercial subscription from billing.subscriptions (or verified caller override in tests/control-plane)
    let subId = input.explicitSubscriptionId ?? null;
    let subStatus: CommercialSubscriptionStatus | null = input.explicitSubscriptionStatus ?? null;
    let subEndsAt: string | null = null;

    if (!subStatus) {
      const subRes = await client.query<{
        id: string;
        status: CommercialSubscriptionStatus;
        ends_at: string;
      }>(
        `SELECT id, status, ends_at
         FROM billing.subscriptions
         WHERE tenant_id = $1
           AND ($2::uuid IS NULL OR application_instance_id IS NULL OR application_instance_id = $2)
         ORDER BY created_at DESC
         LIMIT 1`,
        [input.tenantId, input.applicationInstanceId]
      );
      if (subRes.rows.length > 0) {
        subId = subRes.rows[0].id;
        subStatus = subRes.rows[0].status;
        subEndsAt = subRes.rows[0].ends_at ? new Date(subRes.rows[0].ends_at).toISOString() : null;
      }
    }

    if (!subStatus) {
      throw new AiGatewayError(
        'ENTITLEMENT_DENIED',
        'Cannot activate AI: no verified commercial subscription found for this school.',
        403,
        { tenantId: input.tenantId, reason: 'missing_subscription' }
      );
    }

    if (subStatus !== 'active' && subStatus !== 'grace_period') {
      throw new AiGatewayError(
        'ENTITLEMENT_DENIED',
        `Cannot activate AI while commercial subscription status is '${subStatus}'.`,
        403,
        { subscriptionId: subId, subscriptionStatus: subStatus }
      );
    }

    if (subEndsAt && new Date(subEndsAt).getTime() <= Date.now()) {
      throw new AiGatewayError(
        'ENTITLEMENT_DENIED',
        'Cannot activate AI: school commercial subscription has expired.',
        403,
        { subscriptionId: subId, subscriptionEndsAt: subEndsAt }
      );
    }

    return {
      subscriptionId: subId,
      subscriptionStatus: subStatus,
      subscriptionEndsAt: subEndsAt
    };
  }

  /**
   * Idempotently activates Central AI Gateway access for a provisioned school instance.
   */
  async activateSchoolInstanceAi(
    principal: VerifiedTenantPrincipal,
    input: SchoolAiActivationInput
  ): Promise<SchoolAiActivationResult> {
    this.assertPlatformAuthority(principal);

    if (!input.tenantId || !input.applicationInstanceId || !input.schoolId) {
      throw new AiGatewayError(
        'VALIDATION_ERROR',
        'tenantId, applicationInstanceId, and schoolId are required for school AI activation.',
        400
      );
    }
    if (!Number.isFinite(input.authorizedMonthlyTokenCap) || input.authorizedMonthlyTokenCap < 10_000) {
      throw new AiGatewayError(
        'VALIDATION_ERROR',
        'authorizedMonthlyTokenCap must be at least 10,000 tokens.',
        400
      );
    }

    const applicationId = input.applicationId || 'SCHOOL_INSTANCE';
    const correlationId = input.correlationId || crypto.randomUUID();
    const requestedModels =
      input.allowedModels && input.allowedModels.length > 0
        ? input.allowedModels.map(m => m.trim().toLowerCase())
        : [DEFAULT_STANDARD_MODEL, DEFAULT_FAST_MODEL];

    for (const m of requestedModels) {
      if (!ALLOWED_GEMINI_MODELS.has(m)) {
        throw new AiGatewayError(
          'VALIDATION_ERROR',
          `Model '${m}' is not in the approved Gemini Model Registry.`,
          400,
          { modelId: m }
        );
      }
    }

    const allowedCapabilities: AiCapabilityId[] =
      input.allowedCapabilities && input.allowedCapabilities.length > 0
        ? [...new Set(input.allowedCapabilities)]
        : [
            ...(applicationId === 'CURRICULUM_FLOW'
              ? DEFAULT_CURRICULUM_FLOW_CAPABILITIES
              : DEFAULT_SCHOOL_AI_CAPABILITIES)
          ];

    const authorizedCap = Math.floor(input.authorizedMonthlyTokenCap);
    const configuredBudget = Math.min(
      authorizedCap,
      Math.max(10_000, Math.floor(input.initialSchoolTokenBudget ?? authorizedCap))
    );

    return withControlPlaneTransaction(this.pool, principal, async client => {
      // Idempotency check
      if (input.idempotencyKey) {
        const replayRes = await client.query<{ metadata: Record<string, unknown> }>(
          `SELECT metadata
           FROM production.school_ai_activation_events
           WHERE tenant_id = $1 AND application_instance_id = $2 AND action = 'activate' AND idempotency_key = $3
           LIMIT 1`,
          [input.tenantId, input.applicationInstanceId, input.idempotencyKey]
        );
        if (replayRes.rows.length > 0 && replayRes.rows[0].metadata?.result) {
          return {
            ...(replayRes.rows[0].metadata.result as SchoolAiActivationResult),
            idempotentReplay: true
          };
        }
      }

      const sub = await this.verifyProvisionedInstanceAndSubscription(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        schoolId: input.schoolId,
        explicitSubscriptionId: input.subscriptionId,
        explicitSubscriptionStatus: input.subscriptionStatus
      });

      const expiresAt =
        input.expiresAt ||
        sub.subscriptionEndsAt ||
        new Date(Date.now() + 365 * 24 * 60 * 60_000).toISOString();

      // Upsert tenant AI entitlement (check existing active/suspended row for same tenant+instance+app)
      const existingEnt = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM production.tenant_ai_entitlements
         WHERE tenant_id = $1 AND application_instance_id = $2 AND application_id = $3
         ORDER BY created_at DESC LIMIT 1`,
        [input.tenantId, input.applicationInstanceId, applicationId]
      );

      let entitlementId: string;
      const previousStatus = existingEnt.rows[0]?.status ?? null;

      if (existingEnt.rows.length > 0 && existingEnt.rows[0].status !== 'revoked') {
        entitlementId = existingEnt.rows[0].id;
        await client.query(
          `UPDATE production.tenant_ai_entitlements
           SET status = 'active',
               activation_status = 'active',
               allowed_capabilities = $2::jsonb,
               allowed_models = $3::jsonb,
               daily_request_limit = $4,
               monthly_request_limit = $5,
               monthly_token_limit = $6,
               commercial_monthly_token_cap = $6,
               commercial_subscription_id = $7,
               commercial_subscription_status = $8,
               max_concurrent_requests = $9,
               expires_at = $10::timestamptz,
               activated_at = COALESCE(activated_at, now()),
               activated_by = $11,
               suspended_at = NULL,
               suspended_by = NULL,
               suspension_reason = NULL,
               updated_at = now()
           WHERE id = $1`,
          [
            entitlementId,
            JSON.stringify(allowedCapabilities),
            JSON.stringify(requestedModels),
            Math.max(1, input.dailyRequestLimit ?? 500),
            Math.max(1, input.monthlyRequestLimit ?? 10_000),
            authorizedCap,
            sub.subscriptionId,
            sub.subscriptionStatus,
            Math.max(1, input.maxConcurrentRequests ?? 5),
            expiresAt,
            principal.userId
          ]
        );
      } else {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO production.tenant_ai_entitlements (
             tenant_id, application_instance_id, application_id, status,
             allowed_capabilities, allowed_models, daily_request_limit, monthly_request_limit,
             monthly_token_limit, commercial_monthly_token_cap, commercial_subscription_id,
             commercial_subscription_status, activation_status, max_concurrent_requests,
             expires_at, created_by, activated_at, activated_by
           ) VALUES (
             $1, $2, $3, 'active',
             $4::jsonb, $5::jsonb, $6, $7,
             $8, $8, $9,
             $10, 'active', $11,
             $12::timestamptz, $13, now(), $13
           )
           RETURNING id`,
          [
            input.tenantId,
            input.applicationInstanceId,
            applicationId,
            JSON.stringify(allowedCapabilities),
            JSON.stringify(requestedModels),
            Math.max(1, input.dailyRequestLimit ?? 500),
            Math.max(1, input.monthlyRequestLimit ?? 10_000),
            authorizedCap,
            sub.subscriptionId,
            sub.subscriptionStatus,
            Math.max(1, input.maxConcurrentRequests ?? 5),
            expiresAt,
            principal.userId
          ]
        );
        entitlementId = ins.rows[0].id;
      }

      // Initialize / reconcile school_ai_configurations with commercial cap enforcement
      await client.query(
        `INSERT INTO production.school_ai_configurations (
           tenant_id, application_instance_id, school_id,
           curriculum_standard, default_model_tier, monthly_token_budget,
           authorized_commercial_token_cap, activation_state, activation_correlation_id,
           soft_cap_percent, require_teacher_review_for_lesson_drafts,
           enable_student_policy_tutor, require_parent_consent_for_minor_tutoring,
           allowed_capabilities, updated_by, updated_at
         ) VALUES (
           $1, $2, $3,
           $4, 'standard', $5,
           $6, 'active', $7,
           85, true,
           true, true,
           $8::text[], NULL, now()
         )
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           authorized_commercial_token_cap = EXCLUDED.authorized_commercial_token_cap,
           monthly_token_budget = LEAST(production.school_ai_configurations.monthly_token_budget, EXCLUDED.authorized_commercial_token_cap),
           activation_state = 'active',
           activation_correlation_id = EXCLUDED.activation_correlation_id,
           allowed_capabilities = EXCLUDED.allowed_capabilities,
           updated_at = now()`,
        [
          input.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          input.curriculumStandard || 'NERDC',
          configuredBudget,
          authorizedCap,
          correlationId,
          allowedCapabilities
        ]
      );

      const activatedAt = new Date().toISOString();
      const result: SchoolAiActivationResult = {
        idempotentReplay: false,
        activationStatus: 'active',
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        schoolId: input.schoolId,
        applicationId,
        entitlementId,
        authorizedCommercialTokenCap: authorizedCap,
        configuredMonthlyTokenBudget: configuredBudget,
        allowedCapabilities,
        allowedModels: requestedModels,
        subscriptionId: sub.subscriptionId,
        subscriptionStatus: sub.subscriptionStatus,
        activatedAt,
        correlationId
      };

      await client.query(
        `INSERT INTO production.school_ai_activation_events (
           tenant_id, application_instance_id, school_id, action, previous_status, new_status,
           subscription_id, subscription_status, authorized_monthly_token_cap,
           actor_user_id, actor_role, reason, idempotency_key, correlation_id, metadata
         ) VALUES (
           $1, $2, $3, 'activate', $4, 'active',
           $5, $6, $7,
           $8, $9, 'Provisioned school AI activation', $10, $11, $12::jsonb
         )`,
        [
          input.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          previousStatus,
          sub.subscriptionId,
          sub.subscriptionStatus,
          authorizedCap,
          principal.userId,
          principal.role,
          input.idempotencyKey ?? null,
          correlationId,
          JSON.stringify({ result })
        ]
      );

      await client.query(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs (
           actor_user_id, actor_role, action, target_scope,
           target_tenant_id, target_application_instance_id, reason,
           before_state, after_state, correlation_id
         ) VALUES (
           $1, $2, 'school_ai_activated', 'school_instance',
           $3, $4, 'School instance Central AI Gateway activation',
           $5::jsonb, $6::jsonb, $7
         )`,
        [
          principal.userId,
          principal.role,
          input.tenantId,
          input.applicationInstanceId,
          JSON.stringify({ previousStatus }),
          JSON.stringify({
            entitlementId,
            authorizedCommercialTokenCap: authorizedCap,
            allowedModels: requestedModels,
            subscriptionStatus: sub.subscriptionStatus
          }),
          correlationId
        ]
      );

      return result;
    });
  }

  /**
   * Immediately suspends AI access for a school instance (entitlement + config + audit).
   */
  async suspendSchoolInstanceAi(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      reason: string;
      subscriptionStatus?: CommercialSubscriptionStatus;
      correlationId?: string;
    }
  ): Promise<{ tenantId: string; applicationInstanceId: string; status: 'suspended'; reason: string }> {
    this.assertPlatformAuthority(principal);
    if (!input.reason || !input.reason.trim()) {
      throw new AiGatewayError('VALIDATION_ERROR', 'A suspension reason is required.', 400);
    }
    const correlationId = input.correlationId || crypto.randomUUID();

    return withControlPlaneTransaction(this.pool, principal, async client => {
      await client.query(
        `UPDATE production.tenant_ai_entitlements
         SET status = 'suspended',
             activation_status = 'suspended',
             commercial_subscription_status = COALESCE($3, commercial_subscription_status),
             suspended_at = now(),
             suspended_by = $4,
             suspension_reason = $5,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND status <> 'revoked'`,
        [
          input.tenantId,
          input.applicationInstanceId,
          input.subscriptionStatus ?? null,
          principal.userId,
          input.reason.trim()
        ]
      );

      await client.query(
        `UPDATE production.school_ai_configurations
         SET activation_state = 'suspended', updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [input.tenantId, input.applicationInstanceId]
      );

      await client.query(
        `INSERT INTO production.school_ai_activation_events (
           tenant_id, application_instance_id, action, previous_status, new_status,
           subscription_status, actor_user_id, actor_role, reason, correlation_id
         ) VALUES ($1, $2, 'suspend', 'active', 'suspended', $3, $4, $5, $6, $7)`,
        [
          input.tenantId,
          input.applicationInstanceId,
          input.subscriptionStatus ?? null,
          principal.userId,
          principal.role,
          input.reason.trim(),
          correlationId
        ]
      );

      await client.query(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs (
           actor_user_id, actor_role, action, target_scope,
           target_tenant_id, target_application_instance_id, reason,
           before_state, after_state, correlation_id
         ) VALUES (
           $1, $2, 'school_ai_suspended', 'school_instance',
           $3, $4, $5, '{"status":"active"}'::jsonb, '{"status":"suspended"}'::jsonb, $6
         )`,
        [
          principal.userId,
          principal.role,
          input.tenantId,
          input.applicationInstanceId,
          input.reason.trim(),
          correlationId
        ]
      );

      return {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        status: 'suspended',
        reason: input.reason.trim()
      };
    });
  }

  /**
   * Restores a suspended school instance's AI access after explicit approval and re-verifying
   * that its commercial subscription is active.
   */
  async restoreSchoolInstanceAi(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      schoolId: string;
      approvalReference: string;
      reason: string;
      subscriptionStatus?: CommercialSubscriptionStatus;
      correlationId?: string;
    }
  ): Promise<{ tenantId: string; applicationInstanceId: string; status: 'active'; approvalReference: string }> {
    this.assertPlatformAuthority(principal);
    if (!input.approvalReference || !input.approvalReference.trim()) {
      throw new AiGatewayError(
        'VALIDATION_ERROR',
        'Explicit approvalReference is required to restore suspended school AI access.',
        400
      );
    }
    const correlationId = input.correlationId || crypto.randomUUID();

    return withControlPlaneTransaction(this.pool, principal, async client => {
      const sub = await this.verifyProvisionedInstanceAndSubscription(client, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        schoolId: input.schoolId,
        explicitSubscriptionStatus: input.subscriptionStatus
      });

      const updated = await client.query<{ id: string }>(
        `UPDATE production.tenant_ai_entitlements
         SET status = 'active',
             activation_status = 'active',
             commercial_subscription_status = $3,
             suspended_at = NULL,
             suspended_by = NULL,
             suspension_reason = NULL,
             restoration_approved_by = $4,
             restoration_approved_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND status = 'suspended'
         RETURNING id`,
        [input.tenantId, input.applicationInstanceId, sub.subscriptionStatus, principal.userId]
      );

      if (updated.rows.length === 0) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          'No suspended AI entitlement exists to restore for this school instance (revoked entitlements require fresh activation).',
          409
        );
      }

      await client.query(
        `UPDATE production.school_ai_configurations
         SET activation_state = 'active', updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [input.tenantId, input.applicationInstanceId]
      );

      await client.query(
        `INSERT INTO production.school_ai_activation_events (
           tenant_id, application_instance_id, school_id, action, previous_status, new_status,
           subscription_status, actor_user_id, actor_role, reason, correlation_id, metadata
         ) VALUES ($1, $2, $3, 'restore', 'suspended', 'active', $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          input.tenantId,
          input.applicationInstanceId,
          input.schoolId,
          sub.subscriptionStatus,
          principal.userId,
          principal.role,
          input.reason || 'Approved restoration',
          correlationId,
          JSON.stringify({ approvalReference: input.approvalReference.trim() })
        ]
      );

      await client.query(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs (
           actor_user_id, actor_role, action, target_scope,
           target_tenant_id, target_application_instance_id, reason,
           before_state, after_state, correlation_id
         ) VALUES (
           $1, $2, 'school_ai_restored', 'school_instance',
           $3, $4, $5, '{"status":"suspended"}'::jsonb, $6::jsonb, $7
         )`,
        [
          principal.userId,
          principal.role,
          input.tenantId,
          input.applicationInstanceId,
          input.reason || 'Approved restoration',
          JSON.stringify({ status: 'active', approvalReference: input.approvalReference.trim() }),
          correlationId
        ]
      );

      return {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        status: 'active',
        approvalReference: input.approvalReference.trim()
      };
    });
  }

  /**
   * Permanently revokes AI entitlement for a school instance (e.g., subscription cancellation
   * or deprovisioning) while preserving historical usage & audit logs.
   */
  async revokeSchoolInstanceAi(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      reason: string;
      correlationId?: string;
    }
  ): Promise<{ tenantId: string; applicationInstanceId: string; status: 'revoked' }> {
    this.assertPlatformAuthority(principal);
    if (!input.reason || !input.reason.trim()) {
      throw new AiGatewayError('VALIDATION_ERROR', 'A revocation reason is required.', 400);
    }
    const correlationId = input.correlationId || crypto.randomUUID();

    return withControlPlaneTransaction(this.pool, principal, async client => {
      await client.query(
        `UPDATE production.tenant_ai_entitlements
         SET status = 'revoked',
             activation_status = 'revoked',
             commercial_subscription_status = 'revoked',
             revoked_at = now(),
             revoked_by = $3,
             revocation_reason = $4,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND status <> 'revoked'`,
        [input.tenantId, input.applicationInstanceId, principal.userId, input.reason.trim()]
      );

      await client.query(
        `UPDATE production.school_ai_configurations
         SET activation_state = 'revoked', updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [input.tenantId, input.applicationInstanceId]
      );

      await client.query(
        `INSERT INTO production.school_ai_activation_events (
           tenant_id, application_instance_id, action, previous_status, new_status,
           subscription_status, actor_user_id, actor_role, reason, correlation_id
         ) VALUES ($1, $2, 'revoke', 'active', 'revoked', 'revoked', $3, $4, $5, $6)`,
        [
          input.tenantId,
          input.applicationInstanceId,
          principal.userId,
          principal.role,
          input.reason.trim(),
          correlationId
        ]
      );

      await client.query(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs (
           actor_user_id, actor_role, action, target_scope,
           target_tenant_id, target_application_instance_id, reason,
           before_state, after_state, correlation_id
         ) VALUES (
           $1, $2, 'school_ai_revoked', 'school_instance',
           $3, $4, $5, '{"status":"active"}'::jsonb, '{"status":"revoked"}'::jsonb, $6
         )`,
        [
          principal.userId,
          principal.role,
          input.tenantId,
          input.applicationInstanceId,
          input.reason.trim(),
          correlationId
        ]
      );

      return {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        status: 'revoked'
      };
    });
  }

  /**
   * Inspects authoritative AI entitlement, school budget configuration, and recent activation events
   * for a specific provisioned school instance (platform control-plane only).
   */
  async getSchoolAiStatus(
    principal: VerifiedTenantPrincipal,
    input: { tenantId: string; applicationInstanceId: string }
  ): Promise<{
    tenantId: string;
    applicationInstanceId: string;
    entitlement: Record<string, unknown> | null;
    schoolConfiguration: Record<string, unknown> | null;
    recentEvents: Array<Record<string, unknown>>;
  }> {
    this.assertPlatformAuthority(principal);
    return withControlPlaneTransaction(this.pool, principal, async client => {
      const entRes = await client.query<Record<string, unknown>>(
        `SELECT id, application_id, status, activation_status, commercial_subscription_id,
                commercial_subscription_status, allowed_capabilities, allowed_models,
                daily_request_limit, monthly_request_limit, monthly_token_limit,
                commercial_monthly_token_cap, max_concurrent_requests, expires_at, updated_at
         FROM production.tenant_ai_entitlements
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at DESC LIMIT 1`,
        [input.tenantId, input.applicationInstanceId]
      );
      const cfgRes = await client.query<Record<string, unknown>>(
        `SELECT school_id, curriculum_standard, default_model_tier, monthly_token_budget,
                authorized_commercial_token_cap, activation_state, soft_cap_percent,
                require_teacher_review_for_lesson_drafts, enable_student_policy_tutor,
                require_parent_consent_for_minor_tutoring, updated_at
         FROM production.school_ai_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2
         LIMIT 1`,
        [input.tenantId, input.applicationInstanceId]
      );
      const evtRes = await client.query<Record<string, unknown>>(
        `SELECT id, action, previous_status, new_status, subscription_status,
                authorized_monthly_token_cap, actor_user_id, reason, correlation_id, created_at
         FROM production.school_ai_activation_events
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at DESC LIMIT 15`,
        [input.tenantId, input.applicationInstanceId]
      );
      return {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        entitlement: entRes.rows[0] || null,
        schoolConfiguration: cfgRes.rows[0] || null,
        recentEvents: evtRes.rows
      };
    });
  }

  /**
   * Adjusts a school's platform-authorized commercial monthly token cap, immediately clamping
   * tenant_ai_entitlements and school_ai_configurations budgets so local configs can never exceed
   * the commercial tier ceiling, with immutable control-plane audit logging.
   */
  async updateSchoolCommercialTokenCap(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      authorizedMonthlyTokenCap: number;
      reason: string;
      correlationId?: string;
    }
  ): Promise<{
    tenantId: string;
    applicationInstanceId: string;
    previousCommercialTokenCap: number | null;
    authorizedCommercialTokenCap: number;
    effectiveSchoolBudget: number | null;
  }> {
    this.assertPlatformAuthority(principal);
    if (!Number.isFinite(input.authorizedMonthlyTokenCap) || input.authorizedMonthlyTokenCap < 10_000) {
      throw new AiGatewayError(
        'VALIDATION_ERROR',
        'authorizedMonthlyTokenCap must be a finite integer >= 10,000 tokens.',
        400
      );
    }
    if (!input.reason || !input.reason.trim()) {
      throw new AiGatewayError('VALIDATION_ERROR', 'A governance reason is required when updating commercial token caps.', 400);
    }

    const cap = Math.floor(input.authorizedMonthlyTokenCap);
    const correlationId = input.correlationId || crypto.randomUUID();

    return withControlPlaneTransaction(this.pool, principal, async client => {
      const entRes = await client.query<{
        id: string;
        status: string;
        monthly_token_limit: number;
        commercial_monthly_token_cap: number | null;
      }>(
        `SELECT id, status, monthly_token_limit, commercial_monthly_token_cap
         FROM production.tenant_ai_entitlements
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at DESC LIMIT 1`,
        [input.tenantId, input.applicationInstanceId]
      );
      if (entRes.rows.length === 0) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          'No AI entitlement exists for this school instance.',
          404
        );
      }

      const prevCap = entRes.rows[0].commercial_monthly_token_cap;
      await client.query(
        `UPDATE production.tenant_ai_entitlements
         SET commercial_monthly_token_cap = $3,
             monthly_token_limit = LEAST(monthly_token_limit, $3),
             updated_at = now()
         WHERE id = $1 AND tenant_id = $2`,
        [entRes.rows[0].id, input.tenantId, cap]
      );

      const cfgRes = await client.query<{ monthly_token_budget: number }>(
        `UPDATE production.school_ai_configurations
         SET authorized_commercial_token_cap = $3,
             monthly_token_budget = LEAST(monthly_token_budget, $3),
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2
         RETURNING monthly_token_budget`,
        [input.tenantId, input.applicationInstanceId, cap]
      );
      const effectiveSchoolBudget =
        cfgRes.rows[0]?.monthly_token_budget != null ? Number(cfgRes.rows[0].monthly_token_budget) : null;

      await client.query(
        `INSERT INTO production.school_ai_activation_events (
           tenant_id, application_instance_id, action, previous_status, new_status,
           authorized_monthly_token_cap, actor_user_id, actor_role, reason, correlation_id
         ) VALUES ($1, $2, 'reconcile', $3, $3, $4, $5, $6, $7, $8)`,
        [
          input.tenantId,
          input.applicationInstanceId,
          entRes.rows[0].status,
          cap,
          principal.userId,
          principal.role,
          input.reason.trim(),
          correlationId
        ]
      );

      await client.query(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs (
           actor_user_id, actor_role, action, target_scope,
           target_tenant_id, target_application_instance_id, reason,
           before_state, after_state, correlation_id
         ) VALUES (
           $1, $2, 'school_commercial_cap_updated', 'school_instance',
           $3, $4, $5, $6::jsonb, $7::jsonb, $8
         )`,
        [
          principal.userId,
          principal.role,
          input.tenantId,
          input.applicationInstanceId,
          input.reason.trim(),
          JSON.stringify({ commercialMonthlyTokenCap: prevCap }),
          JSON.stringify({ commercialMonthlyTokenCap: cap, effectiveSchoolBudget }),
          correlationId
        ]
      );

      return {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        previousCommercialTokenCap: prevCap,
        authorizedCommercialTokenCap: cap,
        effectiveSchoolBudget
      };
    });
  }

  /**
   * Synchronizes commercial subscription lifecycle transitions into school AI entitlements.
   * Non-eligible statuses ('suspended', 'expired', 'cancelled', 'revoked') immediately terminate
   * live AI access; returning to 'active' updates commercial status without bypassing explicit
   * restoration approval if the school was previously suspended.
   */
  async reconcileCommercialSubscriptionStatus(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      subscriptionId?: string | null;
      subscriptionStatus: 'active' | 'grace_period' | 'suspended' | 'expired' | 'cancelled' | 'revoked';
      reason: string;
      correlationId?: string;
    }
  ): Promise<{
    tenantId: string;
    applicationInstanceId: string;
    subscriptionStatus: string;
    resultingAiStatus: 'active' | 'suspended' | 'revoked' | 'unchanged';
  }> {
    this.assertPlatformAuthority(principal);
    if (!input.reason || !input.reason.trim()) {
      throw new AiGatewayError('VALIDATION_ERROR', 'A reconciliation reason is required.', 400);
    }

    if (input.subscriptionStatus === 'revoked' || input.subscriptionStatus === 'cancelled') {
      await this.revokeSchoolInstanceAi(principal, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        reason: `Commercial subscription ${input.subscriptionStatus}: ${input.reason.trim()}`,
        correlationId: input.correlationId
      });
      return {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        subscriptionStatus: input.subscriptionStatus,
        resultingAiStatus: 'revoked'
      };
    }

    if (input.subscriptionStatus === 'suspended' || input.subscriptionStatus === 'expired') {
      await this.suspendSchoolInstanceAi(principal, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        reason: `Commercial subscription ${input.subscriptionStatus}: ${input.reason.trim()}`,
        correlationId: input.correlationId
      });
      return {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        subscriptionStatus: input.subscriptionStatus,
        resultingAiStatus: 'suspended'
      };
    }

    // Active or grace_period: sync commercial_subscription_status without auto-restoring suspended entitlements
    const correlationId = input.correlationId || crypto.randomUUID();
    return withControlPlaneTransaction(this.pool, principal, async client => {
      const updated = await client.query<{ status: string }>(
        `UPDATE production.tenant_ai_entitlements
         SET commercial_subscription_status = $3,
             commercial_subscription_id = COALESCE($4::uuid, commercial_subscription_id),
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2
         RETURNING status`,
        [input.tenantId, input.applicationInstanceId, input.subscriptionStatus, input.subscriptionId ?? null]
      );
      const currentStatus = (updated.rows[0]?.status || 'unchanged') as
        | 'active'
        | 'suspended'
        | 'revoked'
        | 'unchanged';

      await client.query(
        `INSERT INTO production.school_ai_activation_events (
           tenant_id, application_instance_id, action, previous_status, new_status,
           subscription_id, subscription_status, actor_user_id, actor_role, reason, correlation_id
         ) VALUES ($1, $2, 'reconcile', $3, $3, $4::uuid, $5, $6, $7, $8, $9)`,
        [
          input.tenantId,
          input.applicationInstanceId,
          currentStatus,
          input.subscriptionId ?? null,
          input.subscriptionStatus,
          principal.userId,
          principal.role,
          input.reason.trim(),
          correlationId
        ]
      );

      return {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        subscriptionStatus: input.subscriptionStatus,
        resultingAiStatus: currentStatus
      };
    });
  }
}
