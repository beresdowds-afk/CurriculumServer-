import crypto from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type {
  AiApplicationId,
  AiCapabilityId,
  AiGatewayResponseEnvelope
} from '../../packages/shared-types/src/aiGatewayContracts';
import { isProductionRuntime, MODEL_PRICING_VERSION } from './modelConfig';
import type { PlatformRoutingGovernanceConfig } from './router';
import {
  AiGatewayError,
  type AiGatewayAuditEventRecord,
  AiGatewayRequestRecord,
  AiGatewayStore,
  AiGatewayUsageRecord,
  AiQuotaReservationResult,
  ReleaseAiQuotaInput,
  ReserveAiQuotaInput,
  SchoolAiBudgetConfigRecord,
  SettleAiQuotaInput,
  TenantAiEntitlementRecord
} from './types';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function asUuidOrNull(value?: string | null): string | null {
  if (!value) return null;
  return UUID_REGEX.test(value) ? value : null;
}

export function getUtcBillingPeriod(date: Date = new Date()): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function getUtcBillingDay(date: Date = new Date()): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Redacts sensitive tokens, credentials, and raw emails from audit/request metadata before persistence.
 */
export function sanitizeMetadataForPersistence(
  input?: Record<string, unknown>
): Record<string, unknown> {
  if (!input) return {};
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (/secret|token|apikey|api_key|password|authorization|privatekey|credential/i.test(k)) {
      result[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      result[k] = v
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
        .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
        .replace(/ya29\.[0-9A-Za-z_-]+/g, '[REDACTED_ACCESS_TOKEN]');
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      result[k] = sanitizeMetadataForPersistence(v as Record<string, unknown>);
    } else {
      result[k] = v;
    }
  }
  return result;
}

/**
 * PostgreSQL-backed durable store for Central AI Gateway requests, usage metrics,
 * audit events, tenant entitlements, platform provider config, and concurrency-safe
 * quota reservations. Executes strictly inside verified RLS transaction contexts.
 */
export class PostgresAiGatewayStore implements AiGatewayStore {
  constructor(
    private readonly pool: DatabasePool,
    private readonly principal: VerifiedTenantPrincipal
  ) {}

  private async runScoped<T>(fn: (client: DatabaseClient) => Promise<T>): Promise<T> {
    if (this.principal.role === 'super_admin' || this.principal.tenantId === 'platform-control-plane') {
      return withControlPlaneTransaction(this.pool, this.principal, fn);
    }
    return withTenantTransaction(this.pool, this.principal, fn);
  }

  async createRequest(record: Omit<AiGatewayRequestRecord, 'id'>): Promise<string> {
    return this.runScoped(async client => {
      const sanitizedMeta = sanitizeMetadataForPersistence(record.requestMetadata);
      const res = await client.query<{ id: string }>(
        `INSERT INTO production.ai_gateway_requests (
           correlation_id, idempotency_key, tenant_id, application_instance_id,
           calling_application, capability_id, task_type, actor_user_id, actor_role,
           provider_id, model_id, routing_strategy, status, attempt_count, latency_ms,
           error_code, error_message, request_metadata
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14, $15,
           $16, $17, $18::jsonb
         )
         RETURNING id`,
        [
          record.correlationId,
          record.idempotencyKey ?? null,
          asUuidOrNull(record.tenantId),
          asUuidOrNull(record.applicationInstanceId),
          record.callingApplication,
          record.capabilityId,
          record.taskType,
          record.actorUserId,
          record.actorRole,
          record.providerId,
          record.modelId,
          record.routingStrategy,
          record.status,
          record.attemptCount,
          record.latencyMs,
          record.errorCode ?? null,
          record.errorMessage ?? null,
          JSON.stringify(sanitizedMeta)
        ]
      );
      return res.rows[0].id;
    });
  }

  async completeRequest(
    requestId: string,
    update: {
      status: AiGatewayRequestRecord['status'];
      attemptCount: number;
      latencyMs: number;
      errorCode?: string | null;
      errorMessage?: string | null;
      modelId?: string;
      responseEnvelope?: AiGatewayResponseEnvelope<unknown>;
    }
  ): Promise<void> {
    await this.runScoped(async client => {
      await client.query(
        `UPDATE production.ai_gateway_requests
         SET status = $2,
             attempt_count = $3,
             latency_ms = $4,
             error_code = $5,
             error_message = $6,
             model_id = COALESCE($8, model_id),
             request_metadata = CASE
               WHEN $7::jsonb IS NOT NULL
                 THEN jsonb_set(COALESCE(request_metadata, '{}'::jsonb), '{cachedResponseEnvelope}', $7::jsonb, true)
               ELSE request_metadata
             END,
             completed_at = now()
         WHERE id = $1`,
        [
          requestId,
          update.status,
          update.attemptCount,
          update.latencyMs,
          update.errorCode ?? null,
          update.errorMessage ?? null,
          update.responseEnvelope ? JSON.stringify(update.responseEnvelope) : null,
          update.modelId ?? null
        ]
      );
    });
  }

  async findCompletedIdempotentRequest(
    callingApplication: AiApplicationId,
    capabilityId: AiCapabilityId,
    idempotencyKey: string,
    tenantId: string | null
  ): Promise<AiGatewayResponseEnvelope<unknown> | null> {
    return this.runScoped(async client => {
      const tenantUuid = asUuidOrNull(tenantId);
      const res = await client.query<{ request_metadata: Record<string, unknown> | null }>(
        `SELECT request_metadata
         FROM production.ai_gateway_requests
         WHERE calling_application = $1
           AND capability_id = $2
           AND idempotency_key = $3
           AND status = 'completed'
           AND (($4::uuid IS NULL AND tenant_id IS NULL) OR tenant_id = $4::uuid)
         ORDER BY created_at DESC
         LIMIT 1`,
        [callingApplication, capabilityId, idempotencyKey, tenantUuid]
      );
      const envelope = res.rows[0]?.request_metadata?.cachedResponseEnvelope;
      if (envelope && typeof envelope === 'object') {
        return envelope as AiGatewayResponseEnvelope<unknown>;
      }
      return null;
    });
  }

  async recordUsage(record: AiGatewayUsageRecord): Promise<void> {
    await this.runScoped(async client => {
      const billingPeriodUtc = record.billingPeriodUtc || getUtcBillingPeriod();
      const costBasis =
        record.costBasis ||
        (record.usage.costMetadataAvailable && record.usage.estimatedCostUsd !== null
          ? 'estimated_from_model_pricing'
          : 'unavailable');
      const pricingVersion =
        record.pricingVersion ?? (costBasis === 'estimated_from_model_pricing' ? MODEL_PRICING_VERSION : null);

      await client.query(
        `INSERT INTO production.ai_gateway_usage_metrics (
           request_id, tenant_id, application_instance_id, calling_application,
           capability_id, actor_user_id, provider_id, model_id,
           prompt_tokens, candidates_tokens, total_tokens,
           cost_metadata_available, estimated_cost_usd, http_status,
           billing_period_utc, cost_basis, pricing_version, verified_provider_cost_usd, reservation_id
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14,
           $15, $16, $17, $18, $19
         )
         ON CONFLICT (request_id) DO NOTHING`,
        [
          record.requestId,
          asUuidOrNull(record.tenantId),
          asUuidOrNull(record.applicationInstanceId),
          record.callingApplication,
          record.capabilityId,
          record.actorUserId,
          record.providerId,
          record.modelId,
          record.usage.promptTokens,
          record.usage.candidatesTokens,
          record.usage.totalTokens,
          record.usage.costMetadataAvailable,
          record.usage.estimatedCostUsd,
          record.httpStatus,
          billingPeriodUtc,
          costBasis,
          pricingVersion,
          record.verifiedProviderCostUsd ?? null,
          asUuidOrNull(record.reservationId)
        ]
      );
    });
  }

  async recordAuditEvent(event: AiGatewayAuditEventRecord): Promise<void> {
    await this.runScoped(async client => {
      const sanitizedDetails = sanitizeMetadataForPersistence(event.details);
      await client.query(
        `INSERT INTO production.ai_gateway_audit_events (
           correlation_id, request_id, tenant_id, application_instance_id,
           calling_application, capability_id, actor_user_id, actor_role,
           decision, reason_code, details
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11::jsonb
         )`,
        [
          event.correlationId,
          asUuidOrNull(event.requestId),
          asUuidOrNull(event.tenantId),
          asUuidOrNull(event.applicationInstanceId),
          event.callingApplication,
          event.capabilityId,
          event.actorUserId,
          event.actorRole,
          event.decision,
          event.reasonCode ?? null,
          JSON.stringify(sanitizedDetails)
        ]
      );
    });
  }

  async getActiveTenantEntitlement(
    tenantId: string,
    applicationInstanceId: string,
    applicationId: AiApplicationId
  ): Promise<TenantAiEntitlementRecord | null> {
    const tenantUuid = asUuidOrNull(tenantId);
    const instanceUuid = asUuidOrNull(applicationInstanceId);
    if (!tenantUuid || !instanceUuid) return null;

    return this.runScoped(async client => {
      const res = await client.query<{
        id: string;
        tenant_id: string;
        application_instance_id: string;
        application_id: AiApplicationId;
        status: 'active' | 'suspended' | 'revoked';
        allowed_capabilities: AiCapabilityId[];
        allowed_models?: string[] | null;
        daily_request_limit: number;
        monthly_request_limit: number;
        monthly_token_limit: number;
        commercial_monthly_token_cap?: number | null;
        commercial_subscription_id?: string | null;
        commercial_subscription_status?: TenantAiEntitlementRecord['commercialSubscriptionStatus'];
        activation_status?: TenantAiEntitlementRecord['activationStatus'];
        max_concurrent_requests: number;
        expires_at: string;
      }>(
        `SELECT id, tenant_id, application_instance_id, application_id, status,
                allowed_capabilities, allowed_models, daily_request_limit, monthly_request_limit,
                monthly_token_limit, commercial_monthly_token_cap, commercial_subscription_id,
                commercial_subscription_status, activation_status, max_concurrent_requests, expires_at
         FROM production.tenant_ai_entitlements
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND application_id = $3
         ORDER BY created_at DESC
         LIMIT 1`,
        [tenantUuid, instanceUuid, applicationId]
      );

      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      return {
        id: r.id,
        tenantId: r.tenant_id,
        applicationInstanceId: r.application_instance_id,
        applicationId: r.application_id,
        status: r.status,
        allowedCapabilities: Array.isArray(r.allowed_capabilities) ? r.allowed_capabilities : [],
        allowedModels: Array.isArray(r.allowed_models) ? r.allowed_models : undefined,
        dailyRequestLimit: Number(r.daily_request_limit),
        monthlyRequestLimit: Number(r.monthly_request_limit),
        monthlyTokenLimit: Number(r.monthly_token_limit),
        commercialMonthlyTokenCap:
          r.commercial_monthly_token_cap != null ? Number(r.commercial_monthly_token_cap) : null,
        commercialSubscriptionId: r.commercial_subscription_id ?? null,
        commercialSubscriptionStatus: r.commercial_subscription_status ?? 'active',
        activationStatus: r.activation_status ?? 'active',
        maxConcurrentRequests: Number(r.max_concurrent_requests),
        expiresAt: new Date(r.expires_at).toISOString()
      };
    });
  }

  async getPlatformProviderConfig(): Promise<PlatformRoutingGovernanceConfig | null> {
    try {
      return await withControlPlaneTransaction(
        this.pool,
        { ...this.principal, role: 'super_admin' },
        async client => {
          const res = await client.query<Record<string, unknown>>(
            `SELECT enabled, emergency_shutdown, emergency_shutdown_reason,
                    default_fast_model, default_standard_model, default_reasoning_model,
                    fallback_model, fallback_enabled, disabled_models, disabled_capabilities,
                    global_rate_limit_rpm, global_daily_request_limit, global_monthly_token_limit,
                    estimated_cost_per_1k_input_usd, estimated_cost_per_1k_output_usd
             FROM control_plane.ai_platform_provider_configs
             WHERE provider_id = 'GOOGLE_GEMINI'
             LIMIT 1`
          );
          if (res.rows.length === 0) return null;
          const r = res.rows[0];
          return {
            enabled: Boolean(r.enabled),
            emergencyShutdown: Boolean(r.emergency_shutdown),
            emergencyShutdownReason: r.emergency_shutdown_reason ? String(r.emergency_shutdown_reason) : null,
            defaultFastModel: r.default_fast_model ? String(r.default_fast_model) : null,
            defaultStandardModel: r.default_standard_model ? String(r.default_standard_model) : null,
            defaultReasoningModel: r.default_reasoning_model ? String(r.default_reasoning_model) : null,
            fallbackModel: r.fallback_model ? String(r.fallback_model) : null,
            fallbackEnabled: Boolean(r.fallback_enabled),
            disabledModels: Array.isArray(r.disabled_models) ? r.disabled_models.map(String) : [],
            disabledCapabilities: Array.isArray(r.disabled_capabilities) ? r.disabled_capabilities.map(String) : [],
            globalRateLimitRpm: r.global_rate_limit_rpm != null ? Number(r.global_rate_limit_rpm) : null,
            globalDailyRequestLimit:
              r.global_daily_request_limit != null ? Number(r.global_daily_request_limit) : null,
            globalMonthlyTokenLimit:
              r.global_monthly_token_limit != null ? Number(r.global_monthly_token_limit) : null,
            estimatedCostPer1kInputUsd:
              r.estimated_cost_per_1k_input_usd != null ? Number(r.estimated_cost_per_1k_input_usd) : null,
            estimatedCostPer1kOutputUsd:
              r.estimated_cost_per_1k_output_usd != null ? Number(r.estimated_cost_per_1k_output_usd) : null
          };
        }
      );
    } catch (err) {
      if (isProductionRuntime()) {
        throw new AiGatewayError(
          'PROVIDER_UNAVAILABLE',
          'Platform AI governance configuration could not be verified from PostgreSQL; failing closed to protect emergency shutdown and global caps.',
          503,
          { cause: err instanceof Error ? err.message : 'database_unavailable' }
        );
      }
      return null;
    }
  }

  async getSchoolAiBudgetConfig(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<SchoolAiBudgetConfigRecord | null> {
    const tenantUuid = asUuidOrNull(tenantId);
    const instanceUuid = asUuidOrNull(applicationInstanceId);
    if (!tenantUuid || !instanceUuid) return null;

    return this.runScoped(async client => {
      const res = await client.query<{
        monthly_token_budget: number;
        authorized_commercial_token_cap?: number | null;
        soft_cap_percent: number;
        activation_state?: string | null;
      }>(
        `SELECT monthly_token_budget, authorized_commercial_token_cap, soft_cap_percent, activation_state
         FROM production.school_ai_configurations
         WHERE tenant_id = $1 AND application_instance_id = $2
         LIMIT 1`,
        [tenantUuid, instanceUuid]
      );
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      return {
        monthlyTokenBudget: Number(r.monthly_token_budget),
        authorizedCommercialTokenCap:
          r.authorized_commercial_token_cap != null ? Number(r.authorized_commercial_token_cap) : null,
        softCapPercent: Number(r.soft_cap_percent || 85),
        activationState: (r.activation_state || 'active') as SchoolAiBudgetConfigRecord['activationState']
      };
    });
  }

  async countTenantRequestsToday(tenantId: string, applicationInstanceId?: string): Promise<number> {
    const tenantUuid = asUuidOrNull(tenantId);
    if (!tenantUuid) return 0;
    const instanceUuid = asUuidOrNull(applicationInstanceId);

    return this.runScoped(async client => {
      const res = await client.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total
         FROM production.ai_gateway_requests
         WHERE tenant_id = $1
           AND ($2::uuid IS NULL OR application_instance_id = $2)
           AND status IN ('completed', 'executing', 'queued')
           AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
        [tenantUuid, instanceUuid]
      );
      return Number(res.rows[0]?.total || 0);
    });
  }

  async countTenantRequestsThisMonth(tenantId: string, applicationInstanceId?: string): Promise<number> {
    const tenantUuid = asUuidOrNull(tenantId);
    if (!tenantUuid) return 0;
    const instanceUuid = asUuidOrNull(applicationInstanceId);

    return this.runScoped(async client => {
      const res = await client.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total
         FROM production.ai_gateway_requests
         WHERE tenant_id = $1
           AND ($2::uuid IS NULL OR application_instance_id = $2)
           AND status IN ('completed', 'executing', 'queued')
           AND created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
        [tenantUuid, instanceUuid]
      );
      return Number(res.rows[0]?.total || 0);
    });
  }

  async getTenantMonthlyTokenUsage(
    tenantId: string,
    applicationInstanceId?: string | null,
    billingPeriodUtc: string = getUtcBillingPeriod()
  ): Promise<number> {
    const tenantUuid = asUuidOrNull(tenantId);
    const instanceUuid = asUuidOrNull(applicationInstanceId);
    if (!tenantUuid) return 0;

    return this.runScoped(async client => {
      const res = await client.query<{ total: string }>(
        `SELECT COALESCE(SUM(total_tokens), 0)::text AS total
         FROM production.ai_gateway_usage_metrics
         WHERE tenant_id = $1
           AND ($2::uuid IS NULL OR application_instance_id = $2)
           AND billing_period_utc = $3`,
        [tenantUuid, instanceUuid, billingPeriodUtc]
      );
      return Number(res.rows[0]?.total || 0);
    });
  }

  async getTenantMonthlyCostSummary(
    tenantId: string,
    applicationInstanceId?: string | null,
    billingPeriodUtc: string = getUtcBillingPeriod()
  ): Promise<{ estimatedCostUsd: number; verifiedProviderCostUsd: number | null }> {
    const tenantUuid = asUuidOrNull(tenantId);
    const instanceUuid = asUuidOrNull(applicationInstanceId);
    if (!tenantUuid) return { estimatedCostUsd: 0, verifiedProviderCostUsd: null };

    return this.runScoped(async client => {
      const res = await client.query<{ est: string; ver: string | null }>(
        `SELECT COALESCE(SUM(estimated_cost_usd), 0)::text AS est,
                SUM(verified_provider_cost_usd)::text AS ver
         FROM production.ai_gateway_usage_metrics
         WHERE tenant_id = $1
           AND ($2::uuid IS NULL OR application_instance_id = $2)
           AND billing_period_utc = $3`,
        [tenantUuid, instanceUuid, billingPeriodUtc]
      );
      return {
        estimatedCostUsd: Number(Number(res.rows[0]?.est || 0).toFixed(6)),
        verifiedProviderCostUsd:
          res.rows[0]?.ver != null ? Number(Number(res.rows[0].ver).toFixed(6)) : null
      };
    });
  }

  async reserveQuota(input: ReserveAiQuotaInput): Promise<AiQuotaReservationResult> {
    const billingPeriodUtc = getUtcBillingPeriod();
    return this.runScoped(async client => {
      const res = await client.query<{
        reservation_id: string | null;
        allowed: boolean;
        denial_reason: AiQuotaReservationResult['denialReason'];
        used_monthly_tokens: string;
        used_daily_requests: number;
        used_monthly_requests: number;
      }>(
        `SELECT reservation_id, allowed, denial_reason,
                used_monthly_tokens::text, used_daily_requests, used_monthly_requests
         FROM production.reserve_ai_quota(
           $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text, $7::text,
           $8::integer, $9::bigint, $10::integer, $11::integer
         )`,
        [
          input.tenantId,
          input.applicationInstanceId,
          asUuidOrNull(input.entitlementId),
          input.reservationKey,
          input.callingApplication,
          input.capabilityId,
          input.modelId,
          input.reservedTokens,
          input.effectiveMonthlyTokenCap,
          input.effectiveDailyRequestLimit,
          input.effectiveMonthlyRequestLimit
        ]
      );
      const row = res.rows[0];
      return {
        reservationId: row?.reservation_id ?? null,
        allowed: Boolean(row?.allowed),
        denialReason: row?.denial_reason ?? null,
        usedMonthlyTokens: Number(row?.used_monthly_tokens || 0),
        usedDailyRequests: Number(row?.used_daily_requests || 0),
        usedMonthlyRequests: Number(row?.used_monthly_requests || 0),
        billingPeriodUtc
      };
    });
  }

  async settleQuotaReservation(input: SettleAiQuotaInput): Promise<void> {
    await this.runScoped(async client => {
      await client.query(
        `UPDATE production.ai_quota_reservations
         SET status = 'settled',
             request_id = $3::uuid,
             settled_tokens = GREATEST(0, $4::integer),
             settled_requests = 1,
             settled_at = now(),
             updated_at = now()
         WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'reserved'`,
        [input.reservationId, input.tenantId, asUuidOrNull(input.requestId), Math.floor(input.actualTotalTokens)]
      );
    });
  }

  async releaseQuotaReservation(input: ReleaseAiQuotaInput): Promise<void> {
    await this.runScoped(async client => {
      await client.query(
        `UPDATE production.ai_quota_reservations
         SET status = 'released',
             settled_tokens = 0,
             settled_requests = 0,
             release_reason = $3,
             released_at = now(),
             updated_at = now()
         WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'reserved'`,
        [input.reservationId, input.tenantId, input.reason]
      );
    });
  }
  async isCapabilityEnabled(capabilityId: AiCapabilityId): Promise<boolean> {
    try {
      return await this.runScoped(async client => {
        const res = await client.query<{ is_enabled: boolean }>(
          `SELECT is_enabled FROM production.ai_gateway_capabilities WHERE capability_id = $1 LIMIT 1`,
          [capabilityId]
        );
        if (res.rows.length === 0) return true;
        return Boolean(res.rows[0].is_enabled);
      });
    } catch (err) {
      if (isProductionRuntime()) {
        throw new AiGatewayError(
          'PROVIDER_UNAVAILABLE',
          `AI capability registry check failed for '${capabilityId}'; failing closed in production.`,
          503,
          { capabilityId, cause: err instanceof Error ? err.message : 'database_unavailable' }
        );
      }
      return true;
    }
  }

  async getApplicationInstance(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<{ id: string; tenantId: string; applicationId: string; status?: string } | null> {
    const tenantUuid = asUuidOrNull(tenantId);
    const instanceUuid = asUuidOrNull(applicationInstanceId);
    if (!tenantUuid || !instanceUuid) return null;
    return this.runScoped(async client => {
      const res = await client.query<{
        id: string;
        tenant_id: string;
        application_id: string;
        status: string;
      }>(
        `SELECT id, tenant_id, application_id, status
         FROM production.application_instances
         WHERE tenant_id = $1 AND id = $2
         LIMIT 1`,
        [tenantUuid, instanceUuid]
      );
      if (res.rows.length === 0) return null;
      return {
        id: res.rows[0].id,
        tenantId: res.rows[0].tenant_id,
        applicationId: res.rows[0].application_id,
        status: res.rows[0].status
      };
    });
  }
}

interface InMemoryQuotaReservation {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  entitlementId: string;
  reservationKey: string;
  callingApplication: AiApplicationId;
  capabilityId: AiCapabilityId;
  modelId: string;
  billingPeriodUtc: string;
  billingDayUtc: string;
  reservedTokens: number;
  settledTokens: number | null;
  reservedRequests: number;
  settledRequests: number | null;
  status: 'reserved' | 'settled' | 'released' | 'expired';
  releaseReason?: string;
  expiresAtMs: number;
}

/**
 * Deterministic in-memory store used exclusively in automated test suites.
 * Mirrors PostgreSQL atomic reservation, settlement, rollback, retry-deduplication,
 * UTC billing-period boundaries, and live platform governance configuration.
 */
export class InMemoryAiGatewayStore implements AiGatewayStore {
  public readonly requests = new Map<
    string,
    AiGatewayRequestRecord & { createdAt: number; cachedResponseEnvelope?: AiGatewayResponseEnvelope<unknown> }
  >();
  public readonly usageRecords: AiGatewayUsageRecord[] = [];
  public readonly auditEvents: AiGatewayAuditEventRecord[] = [];
  public readonly entitlements = new Map<string, TenantAiEntitlementRecord>();
  public readonly schoolBudgetConfigs = new Map<string, SchoolAiBudgetConfigRecord>();
  public readonly reservations: InMemoryQuotaReservation[] = [];
  public readonly capabilityEnabled = new Map<string, boolean>();
  public readonly applicationInstances = new Map<
    string,
    { id: string; tenantId: string; applicationId: string; status: string }
  >();
  public platformProviderConfig: PlatformRoutingGovernanceConfig | null = null;
  private nowFn: () => Date = () => new Date();

  get audits(): AiGatewayAuditEventRecord[] {
    return this.auditEvents;
  }

  setClock(fn: () => Date): void {
    this.nowFn = fn;
  }

  setPlatformProviderConfig(config: PlatformRoutingGovernanceConfig | null): void {
    this.platformProviderConfig = config;
  }

  registerApplicationInstance(instance: {
    id: string;
    tenantId: string;
    applicationId: string;
    status?: string;
  }): void {
    this.applicationInstances.set(`${instance.tenantId}:${instance.id}`, {
      id: instance.id,
      tenantId: instance.tenantId,
      applicationId: instance.applicationId,
      status: instance.status || 'active'
    });
  }

  async getApplicationInstance(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<{ id: string; tenantId: string; applicationId: string; status?: string } | null> {
    return this.applicationInstances.get(`${tenantId}:${applicationInstanceId}`) || null;
  }

  async isCapabilityEnabled(capabilityId: AiCapabilityId): Promise<boolean> {
    if (!this.capabilityEnabled.has(capabilityId)) return true;
    return Boolean(this.capabilityEnabled.get(capabilityId));
  }

  setEntitlement(entitlement: TenantAiEntitlementRecord): void {
    const key = `${entitlement.tenantId}:${entitlement.applicationInstanceId}:${entitlement.applicationId}`;
    this.entitlements.set(key, entitlement);
  }

  saveEntitlement(entitlement: TenantAiEntitlementRecord): void {
    this.setEntitlement(entitlement);
  }

  setSchoolBudgetConfig(
    tenantId: string,
    applicationInstanceId: string,
    config: SchoolAiBudgetConfigRecord
  ): void {
    this.schoolBudgetConfigs.set(`${tenantId}:${applicationInstanceId}`, config);
  }

  async getPlatformProviderConfig(): Promise<PlatformRoutingGovernanceConfig | null> {
    return this.platformProviderConfig;
  }

  async getSchoolAiBudgetConfig(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<SchoolAiBudgetConfigRecord | null> {
    return this.schoolBudgetConfigs.get(`${tenantId}:${applicationInstanceId}`) || null;
  }

  async createRequest(record: Omit<AiGatewayRequestRecord, 'id'>): Promise<string> {
    const id = crypto.randomUUID();
    this.requests.set(id, {
      ...record,
      id,
      requestMetadata: sanitizeMetadataForPersistence(record.requestMetadata),
      createdAt: this.nowFn().getTime()
    });
    return id;
  }

  async completeRequest(
    requestId: string,
    update: {
      status: AiGatewayRequestRecord['status'];
      attemptCount: number;
      latencyMs: number;
      errorCode?: string | null;
      errorMessage?: string | null;
      modelId?: string;
      responseEnvelope?: AiGatewayResponseEnvelope<unknown>;
    }
  ): Promise<void> {
    const item = this.requests.get(requestId);
    if (!item) return;
    item.status = update.status;
    item.attemptCount = update.attemptCount;
    item.latencyMs = update.latencyMs;
    item.errorCode = update.errorCode ?? null;
    item.errorMessage = update.errorMessage ?? null;
    if (update.modelId) item.modelId = update.modelId;
    if (update.responseEnvelope) item.cachedResponseEnvelope = update.responseEnvelope;
  }

  async findCompletedIdempotentRequest(
    callingApplication: AiApplicationId,
    capabilityId: AiCapabilityId,
    idempotencyKey: string,
    tenantId: string | null
  ): Promise<AiGatewayResponseEnvelope<unknown> | null> {
    for (const r of this.requests.values()) {
      if (
        r.callingApplication === callingApplication &&
        r.capabilityId === capabilityId &&
        r.idempotencyKey === idempotencyKey &&
        r.tenantId === tenantId &&
        r.status === 'completed' &&
        r.cachedResponseEnvelope
      ) {
        return r.cachedResponseEnvelope;
      }
    }
    return null;
  }

  async recordUsage(record: AiGatewayUsageRecord): Promise<void> {
    if (this.usageRecords.some(existing => existing.requestId === record.requestId)) {
      return;
    }
    this.usageRecords.push({
      ...record,
      billingPeriodUtc: record.billingPeriodUtc || getUtcBillingPeriod(this.nowFn()),
      costBasis:
        record.costBasis ||
        (record.usage.costMetadataAvailable && record.usage.estimatedCostUsd !== null
          ? 'estimated_from_model_pricing'
          : 'unavailable'),
      verifiedProviderCostUsd: record.verifiedProviderCostUsd ?? null
    });
  }

  async recordAuditEvent(event: AiGatewayAuditEventRecord): Promise<void> {
    this.auditEvents.push({
      ...event,
      details: sanitizeMetadataForPersistence(event.details)
    });
  }

  async getActiveTenantEntitlement(
    tenantId: string,
    applicationInstanceId: string,
    applicationId: AiApplicationId
  ): Promise<TenantAiEntitlementRecord | null> {
    if (applicationInstanceId) {
      return this.entitlements.get(`${tenantId}:${applicationInstanceId}:${applicationId}`) || null;
    }
    for (const ent of this.entitlements.values()) {
      if (ent.tenantId === tenantId && ent.applicationId === applicationId) {
        return ent;
      }
    }
    return null;
  }

  async countTenantRequestsToday(tenantId: string, applicationInstanceId?: string): Promise<number> {
    const dayUtc = getUtcBillingDay(this.nowFn());
    return [...this.requests.values()].filter(
      r =>
        r.tenantId === tenantId &&
        (!applicationInstanceId || r.applicationInstanceId === applicationInstanceId) &&
        (r.status === 'completed' || r.status === 'executing' || r.status === 'queued') &&
        getUtcBillingDay(new Date(r.createdAt)) === dayUtc
    ).length;
  }

  async countTenantRequestsThisMonth(tenantId: string, applicationInstanceId?: string): Promise<number> {
    const periodUtc = getUtcBillingPeriod(this.nowFn());
    return [...this.requests.values()].filter(
      r =>
        r.tenantId === tenantId &&
        (!applicationInstanceId || r.applicationInstanceId === applicationInstanceId) &&
        (r.status === 'completed' || r.status === 'executing' || r.status === 'queued') &&
        getUtcBillingPeriod(new Date(r.createdAt)) === periodUtc
    ).length;
  }

  async getTenantMonthlyTokenUsage(
    tenantId: string,
    applicationInstanceId?: string | null,
    billingPeriodUtc?: string
  ): Promise<number> {
    const period = billingPeriodUtc || getUtcBillingPeriod(this.nowFn());
    return this.usageRecords
      .filter(
        u =>
          u.tenantId === tenantId &&
          (!applicationInstanceId || u.applicationInstanceId === applicationInstanceId) &&
          (u.billingPeriodUtc || period) === period
      )
      .reduce((acc, u) => acc + (u.usage.totalTokens || 0), 0);
  }

  async getTenantMonthlyCostSummary(
    tenantId: string,
    applicationInstanceId?: string | null,
    billingPeriodUtc?: string
  ): Promise<{ estimatedCostUsd: number; verifiedProviderCostUsd: number | null }> {
    const period = billingPeriodUtc || getUtcBillingPeriod(this.nowFn());
    const rows = this.usageRecords.filter(
      u =>
        u.tenantId === tenantId &&
        (!applicationInstanceId || u.applicationInstanceId === applicationInstanceId) &&
        (u.billingPeriodUtc || period) === period
    );
    const est = rows.reduce((acc, u) => acc + (u.usage.estimatedCostUsd ?? 0), 0);
    const verifiedRows = rows.filter(u => typeof u.verifiedProviderCostUsd === 'number');
    const ver =
      verifiedRows.length > 0
        ? Number(verifiedRows.reduce((acc, u) => acc + (u.verifiedProviderCostUsd ?? 0), 0).toFixed(6))
        : null;
    return {
      estimatedCostUsd: Number(est.toFixed(6)),
      verifiedProviderCostUsd: ver
    };
  }

  async reserveQuota(input: ReserveAiQuotaInput): Promise<AiQuotaReservationResult> {
    const now = this.nowFn();
    const nowMs = now.getTime();
    const periodUtc = getUtcBillingPeriod(now);
    const dayUtc = getUtcBillingDay(now);

    for (const r of this.reservations) {
      if (
        r.tenantId === input.tenantId &&
        r.applicationInstanceId === input.applicationInstanceId &&
        r.status === 'reserved' &&
        r.expiresAtMs <= nowMs
      ) {
        r.status = 'expired';
        r.releaseReason = r.releaseReason || 'reservation_ttl_expired';
      }
    }

    const computeTotals = () => {
      const periodRows = this.reservations.filter(
        r =>
          r.tenantId === input.tenantId &&
          r.applicationInstanceId === input.applicationInstanceId &&
          r.billingPeriodUtc === periodUtc
      );
      const usedTokens = periodRows.reduce((sum, r) => {
        if (r.status === 'settled') return sum + (r.settledTokens ?? 0);
        if (r.status === 'reserved') return sum + r.reservedTokens;
        return sum;
      }, 0);
      const usedDaily = periodRows
        .filter(r => r.billingDayUtc === dayUtc && (r.status === 'reserved' || r.status === 'settled'))
        .reduce((sum, r) => sum + (r.settledRequests ?? r.reservedRequests), 0);
      const usedMonthly = periodRows
        .filter(r => r.status === 'reserved' || r.status === 'settled')
        .reduce((sum, r) => sum + (r.settledRequests ?? r.reservedRequests), 0);
      return { usedTokens, usedDaily, usedMonthly };
    };

    const existing = this.reservations.find(
      r =>
        r.tenantId === input.tenantId &&
        r.applicationInstanceId === input.applicationInstanceId &&
        r.reservationKey === input.reservationKey &&
        (r.status === 'reserved' || r.status === 'settled')
    );
    if (existing) {
      const totals = computeTotals();
      return {
        reservationId: existing.id,
        allowed: true,
        denialReason: null,
        usedMonthlyTokens: totals.usedTokens,
        usedDailyRequests: totals.usedDaily,
        usedMonthlyRequests: totals.usedMonthly,
        billingPeriodUtc: periodUtc
      };
    }

    const { usedTokens, usedDaily, usedMonthly } = computeTotals();

    // Also include legacy direct requests not tracked via reservations (computed synchronously to stay atomic!)
    const legacyDaily = [...this.requests.values()].filter(
      r =>
        r.tenantId === input.tenantId &&
        r.applicationInstanceId === input.applicationInstanceId &&
        (r.status === 'completed' || r.status === 'executing' || r.status === 'queued') &&
        getUtcBillingDay(new Date(r.createdAt)) === dayUtc
    ).length;
    const legacyMonthly = [...this.requests.values()].filter(
      r =>
        r.tenantId === input.tenantId &&
        r.applicationInstanceId === input.applicationInstanceId &&
        (r.status === 'completed' || r.status === 'executing' || r.status === 'queued') &&
        getUtcBillingPeriod(new Date(r.createdAt)) === periodUtc
    ).length;
    const effectiveDailyUsed = Math.max(usedDaily, legacyDaily);
    const effectiveMonthlyUsed = Math.max(usedMonthly, legacyMonthly);

    if (effectiveDailyUsed >= input.effectiveDailyRequestLimit) {
      return {
        reservationId: null,
        allowed: false,
        denialReason: 'DAILY_REQUEST_QUOTA_EXCEEDED',
        usedMonthlyTokens: usedTokens,
        usedDailyRequests: effectiveDailyUsed,
        usedMonthlyRequests: effectiveMonthlyUsed,
        billingPeriodUtc: periodUtc
      };
    }
    if (effectiveMonthlyUsed >= input.effectiveMonthlyRequestLimit) {
      return {
        reservationId: null,
        allowed: false,
        denialReason: 'MONTHLY_REQUEST_QUOTA_EXCEEDED',
        usedMonthlyTokens: usedTokens,
        usedDailyRequests: effectiveDailyUsed,
        usedMonthlyRequests: effectiveMonthlyUsed,
        billingPeriodUtc: periodUtc
      };
    }
    const reserveAmt = Math.max(0, Math.floor(input.reservedTokens));
    if (usedTokens + reserveAmt > input.effectiveMonthlyTokenCap) {
      return {
        reservationId: null,
        allowed: false,
        denialReason: 'MONTHLY_TOKEN_BUDGET_EXCEEDED',
        usedMonthlyTokens: usedTokens,
        usedDailyRequests: effectiveDailyUsed,
        usedMonthlyRequests: effectiveMonthlyUsed,
        billingPeriodUtc: periodUtc
      };
    }

    const id = crypto.randomUUID();
    this.reservations.push({
      id,
      tenantId: input.tenantId,
      applicationInstanceId: input.applicationInstanceId,
      entitlementId: input.entitlementId,
      reservationKey: input.reservationKey,
      callingApplication: input.callingApplication,
      capabilityId: input.capabilityId,
      modelId: input.modelId,
      billingPeriodUtc: periodUtc,
      billingDayUtc: dayUtc,
      reservedTokens: reserveAmt,
      settledTokens: null,
      reservedRequests: 1,
      settledRequests: null,
      status: 'reserved',
      expiresAtMs: nowMs + 15 * 60_000
    });

    return {
      reservationId: id,
      allowed: true,
      denialReason: null,
      usedMonthlyTokens: usedTokens + reserveAmt,
      usedDailyRequests: effectiveDailyUsed + 1,
      usedMonthlyRequests: effectiveMonthlyUsed + 1,
      billingPeriodUtc: periodUtc
    };
  }

  async settleQuotaReservation(input: SettleAiQuotaInput): Promise<void> {
    const rec = this.reservations.find(
      r => r.id === input.reservationId && r.tenantId === input.tenantId && r.status === 'reserved'
    );
    if (!rec) return;
    rec.status = 'settled';
    rec.settledTokens = Math.max(0, Math.floor(input.actualTotalTokens));
    rec.settledRequests = 1;
  }

  async releaseQuotaReservation(input: ReleaseAiQuotaInput): Promise<void> {
    const rec = this.reservations.find(
      r => r.id === input.reservationId && r.tenantId === input.tenantId && r.status === 'reserved'
    );
    if (!rec) return;
    rec.status = 'released';
    rec.settledTokens = 0;
    rec.settledRequests = 0;
    rec.releaseReason = input.reason;
  }
}
