import crypto from 'node:crypto';
import type {
  AiApplicationId,
  AiCapabilityId,
  AiGatewayCapabilityDescriptor,
  AiGatewayHealthStatus,
  AiGatewayRequestEnvelope,
  AiGatewayResponseEnvelope,
  AiTaskType
} from '../../packages/shared-types/src/aiGatewayContracts';
import type { DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type { CsTameGovernanceManager } from '../cstame/trafficGovernanceManager';
import { authorizeAndEnforceEntitlement } from './authAndEntitlement';
import {
  listCapabilitiesForApplication,
  REGISTERED_AI_APPLICATIONS,
  resolveCapabilityPolicy,
  resolveSupportedInstanceApplicationIds
} from './capabilityRegistry';
import { GeminiProviderAdapter, type GeminiProviderProbeResult } from './geminiProvider';
import {
  listGeminiModels,
  MODEL_PRICING_VERSION,
  resolveGeminiRuntimeConfig,
  type GeminiModelDescriptor
} from './modelConfig';
import {
  buildOrchestratedPrompt,
  extractLanguageContextFromPayload
} from './promptOrchestrator';
import { AiGatewayTrafficController } from './rateLimiter';
import {
  validateAiResponse,
  validateMultilingualAiOutput
} from './responseValidator';
import {
  defaultAiRequestRouter,
  type IntelligentAiRequestRouter,
  type PlatformRoutingGovernanceConfig
} from './router';
import {
  AiGatewayError,
  type AiCapabilityPolicy,
  type AiGatewayStore,
  type AiProviderAdapter,
  type VerifiedAiCaller
} from './types';
import { getUtcBillingPeriod, PostgresAiGatewayStore } from './usageMetering';

export interface GroundedSchoolContext {
  tenantId: string | null;
  schoolName?: string;
  curriculumTopicsSummary?: string;
  questionBankSummary?: string;
}

type StoreResolution =
  | AiGatewayStore
  | null
  | { store: AiGatewayStore | null; databaseConfigured: boolean };

export interface CentralAiGatewayDependencies {
  provider?: GeminiProviderAdapter | AiProviderAdapter;
  router?: IntelligentAiRequestRouter;
  trafficController?: AiGatewayTrafficController;
  csTameManager?: CsTameGovernanceManager;
  getStore?: (caller: VerifiedAiCaller) => StoreResolution;
  getEntitlementMode?: () => 'strict' | 'decoupled';
  getEnv?: () => NodeJS.ProcessEnv;
  resolveSchoolContext?: (
    caller: VerifiedAiCaller,
    tenantId: string | null,
    applicationInstanceId: string | null
  ) => Promise<GroundedSchoolContext>;
  verifyCallerAndInstance?: (params: {
    caller: VerifiedAiCaller;
    policy: AiCapabilityPolicy;
    applicationId: AiApplicationId;
    tenantId: string | null;
    applicationInstanceId: string | null;
  }) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  platformConfigCacheTtlMs?: number;
}

export interface ExecuteGatewayRequestInput<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  caller: VerifiedAiCaller;
  envelope: AiGatewayRequestEnvelope<TPayload>;
  headerTenantId?: string;
  headerCorrelationId?: string;
}

function toVerifiedPrincipalFromCaller(
  caller: VerifiedAiCaller,
  overrideTenantId?: string,
  overrideRole?: string
): VerifiedTenantPrincipal {
  const targetTenantId = overrideTenantId || caller.tenantId || 'platform-control-plane';
  const targetRole = overrideRole || caller.role;
  if (
    caller.verifiedPrincipal &&
    caller.verifiedPrincipal.tenantId === targetTenantId &&
    caller.verifiedPrincipal.role === targetRole
  ) {
    return caller.verifiedPrincipal;
  }
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: targetTenantId,
      role: targetRole,
      email: caller.email,
      userId: caller.userId,
      sessionId: caller.sessionId,
      applicationInstanceId: caller.applicationInstanceId || undefined
    } as never
  });
}

type PostgresPoolProvider =
  | DatabasePool
  | null
  | (() => { configured: boolean; getPool: () => DatabasePool });

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function estimatePromptReserveTokens(systemInstruction: string, contents: string): number {
  const approxPrompt = Math.ceil((systemInstruction.length + contents.length) / 4);
  return Math.max(50, approxPrompt);
}

function resolvePoolFromProvider(provider: PostgresPoolProvider): DatabasePool | null {
  if (!provider) return null;
  if (typeof provider === 'function') {
    const state = provider();
    return state.configured ? state.getPool() : null;
  }
  return provider;
}

/**
 * Central AI Gateway & Intelligent Request Router.
 * Every AI workflow across Curriculum Server, Curriculum Flow, provisioned school instances,
 * and the read-only Provisioning Agent executes through this single authoritative orchestration service.
 */
export class CentralAiGatewayService {
  private readonly provider: GeminiProviderAdapter | AiProviderAdapter;
  private readonly router: IntelligentAiRequestRouter;
  private readonly trafficController: AiGatewayTrafficController;
  private readonly getStoreFn?: (caller: VerifiedAiCaller) => StoreResolution;
  private readonly getEntitlementModeFn?: () => 'strict' | 'decoupled';
  private readonly getEnvFn: () => NodeJS.ProcessEnv;
  private readonly resolveSchoolContextFn?: CentralAiGatewayDependencies['resolveSchoolContext'];
  private readonly verifyCallerAndInstanceFn?: CentralAiGatewayDependencies['verifyCallerAndInstance'];
  private readonly platformConfigCacheTtlMs: number;
  private cachedPlatformConfig: { value: PlatformRoutingGovernanceConfig | null; fetchedAt: number } | null = null;

  constructor(deps: CentralAiGatewayDependencies = {}) {
    this.getEnvFn = deps.getEnv || (() => deps.env || process.env);
    this.provider = deps.provider || new GeminiProviderAdapter({ getEnv: this.getEnvFn });
    this.router = deps.router || defaultAiRequestRouter;
    this.trafficController =
      deps.trafficController || new AiGatewayTrafficController(deps.csTameManager);
    this.getStoreFn = deps.getStore;
    this.getEntitlementModeFn = deps.getEntitlementMode;
    this.resolveSchoolContextFn = deps.resolveSchoolContext;
    this.verifyCallerAndInstanceFn = deps.verifyCallerAndInstance;
    this.platformConfigCacheTtlMs = Math.max(0, deps.platformConfigCacheTtlMs ?? 5000);
  }

  invalidatePlatformConfigCache(): void {
    this.cachedPlatformConfig = null;
  }

  private resolveStoreForCaller(caller: VerifiedAiCaller): { store: AiGatewayStore | null; databaseConfigured: boolean } {
    if (!this.getStoreFn) return { store: null, databaseConfigured: false };
    const resolved = this.getStoreFn(caller);
    if (!resolved) return { store: null, databaseConfigured: false };
    if ('store' in resolved && 'databaseConfigured' in resolved) {
      return resolved;
    }
    return { store: resolved as AiGatewayStore, databaseConfigured: true };
  }

  private async resolveLivePlatformConfig(
    store: AiGatewayStore | null
  ): Promise<PlatformRoutingGovernanceConfig | null> {
    if (!store?.getPlatformProviderConfig) return null;
    const now = Date.now();
    if (
      this.platformConfigCacheTtlMs > 0 &&
      this.cachedPlatformConfig &&
      now - this.cachedPlatformConfig.fetchedAt < this.platformConfigCacheTtlMs
    ) {
      return this.cachedPlatformConfig.value;
    }
    const cfg = await store.getPlatformProviderConfig();
    if (this.platformConfigCacheTtlMs > 0) {
      this.cachedPlatformConfig = { value: cfg, fetchedAt: now };
    }
    return cfg;
  }

  static withPostgresPool(
    poolOrGetter: PostgresPoolProvider,
    deps: Omit<CentralAiGatewayDependencies, 'getStore'> = {}
  ): CentralAiGatewayService {
    return new CentralAiGatewayService({
      ...deps,
      getStore: caller => {
        const pool = resolvePoolFromProvider(poolOrGetter);
        if (!pool) return { store: null, databaseConfigured: false };
        const principal = toVerifiedPrincipalFromCaller(caller);
        return { store: new PostgresAiGatewayStore(pool, principal), databaseConfigured: true };
      },
      verifyCallerAndInstance: async ({ caller, policy, tenantId, applicationInstanceId }) => {
        const pool = resolvePoolFromProvider(poolOrGetter);
        const isPlatformAdmin =
          caller.authSource === 'control_plane_token' ||
          caller.callerType === 'platform_admin' ||
          caller.role === 'super_admin';
        if (!pool) {
          if (policy.requiresTenantContext || !isPlatformAdmin) {
            throw new AiGatewayError(
              'PROVIDER_UNAVAILABLE',
              'Central PostgreSQL authorization store is unavailable; AI Gateway fails closed.',
              503
            );
          }
          return;
        }
        if (isPlatformAdmin) {
          if (applicationInstanceId && tenantId && UUID_REGEX.test(applicationInstanceId) && UUID_REGEX.test(tenantId)) {
            const principal = toVerifiedPrincipalFromCaller(caller, 'platform-control-plane', 'super_admin');
            await withControlPlaneTransaction(pool, principal, async client => {
              const instRes = await client.query<{ status: string }>(
                `SELECT status FROM production.application_instances WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
                [tenantId, applicationInstanceId]
              );
              if (instRes.rows.length === 0) {
                throw new AiGatewayError(
                  'ENTITLEMENT_DENIED',
                  'Requested school application instance does not exist for this tenant.',
                  403
                );
              }
              if (!['active', 'ready', 'operational'].includes(instRes.rows[0].status)) {
                throw new AiGatewayError(
                  'ENTITLEMENT_DENIED',
                  `School application instance is '${instRes.rows[0].status}' and cannot invoke AI.`,
                  403
                );
              }
            });
          }
          return;
        }

        if (!tenantId || !UUID_REGEX.test(tenantId)) {
          throw new AiGatewayError('TENANT_ISOLATION_VIOLATION', 'Valid verified tenant context is required.', 403);
        }

        const principal = toVerifiedPrincipalFromCaller(caller, tenantId);

        await withTenantTransaction(pool, principal, async client => {
          const userRes = await client.query<{ status: string }>(
            `SELECT u.status FROM production.users u WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1`,
            [tenantId, caller.userId]
          );
          if (userRes.rows.length === 0 || userRes.rows[0].status !== 'active') {
            throw new AiGatewayError('FORBIDDEN', 'Caller account is inactive or no longer active in this school tenant.', 403);
          }

          if (caller.sessionId && UUID_REGEX.test(caller.sessionId)) {
            const sessRes = await client.query<{ revoked_at: string | null; expires_at: string }>(
              `SELECT revoked_at, expires_at FROM production.user_sessions
               WHERE tenant_id = $1 AND id = $2 AND user_id = $3 LIMIT 1`,
              [tenantId, caller.sessionId, caller.userId]
            );
            if (
              sessRes.rows.length === 0 ||
              sessRes.rows[0].revoked_at !== null ||
              new Date(sessRes.rows[0].expires_at).getTime() <= Date.now()
            ) {
              throw new AiGatewayError('UNAUTHENTICATED', 'Caller session has been revoked or expired.', 401);
            }
          }

          const supportedInstanceApps = resolveSupportedInstanceApplicationIds(policy);
          if (supportedInstanceApps.length > 0 && applicationInstanceId) {
            if (!UUID_REGEX.test(applicationInstanceId)) {
              throw new AiGatewayError('VALIDATION_ERROR', 'applicationInstanceId must be a valid UUID.', 400);
            }
            const instRes = await client.query<{ application_id: string; status: string }>(
              `SELECT application_id, status FROM production.application_instances
               WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
              [tenantId, applicationInstanceId]
            );
            if (instRes.rows.length === 0) {
              throw new AiGatewayError(
                'ENTITLEMENT_DENIED',
                'School application instance was not found for authenticated tenant.',
                403
              );
            }
            if (!['active', 'ready', 'operational'].includes(instRes.rows[0].status)) {
              throw new AiGatewayError(
                'ENTITLEMENT_DENIED',
                `School application instance is '${instRes.rows[0].status}' and cannot invoke AI.`,
                403
              );
            }
            if (!supportedInstanceApps.includes(instRes.rows[0].application_id)) {
              throw new AiGatewayError(
                'ENTITLEMENT_DENIED',
                `Instance application '${instRes.rows[0].application_id}' is not permitted to invoke capability '${policy.capability}'.`,
                403
              );
            }
          }
        });
      },
      resolveSchoolContext: async (caller, tenantId, _applicationInstanceId) => {
        const pool = resolvePoolFromProvider(poolOrGetter);
        if (!pool || !tenantId || !UUID_REGEX.test(tenantId)) {
          return { tenantId };
        }
        try {
          const principal = toVerifiedPrincipalFromCaller(caller, tenantId);
          return await withTenantTransaction(pool, principal, async client => {
            const schoolRes = await client.query<{ name: string }>(
              `SELECT name FROM production.schools WHERE tenant_id = $1 ORDER BY created_at ASC LIMIT 1`,
              [tenantId]
            );
            return {
              tenantId,
              schoolName: schoolRes.rows[0]?.name
            };
          });
        } catch {
          return { tenantId };
        }
      }
    });
  }

  getCapabilities(applicationId?: AiApplicationId): AiGatewayCapabilityDescriptor[] {
    return listCapabilitiesForApplication(applicationId).map(p => ({
      capability: p.capability,
      applicationId: p.applicationId,
      description: p.description,
      supportedTasks: [...p.supportedTasks],
      defaultModelTier: p.defaultModelTier,
      defaultModelId: p.defaultModelId,
      requiresTenantContext: p.requiresTenantContext,
      requiresTeacherReview: p.requiresTeacherReview,
      readOnlyAdvisory: p.readOnlyAdvisory,
      requiredPermissions: [...p.requiredPermissions],
      rateLimitPerMinute: p.rateLimitPerMinute,
      maxConcurrency: p.maxConcurrency,
      enabled: p.enabled
    }));
  }

  async listCapabilities(
    _caller: VerifiedAiCaller,
    applicationId?: AiApplicationId
  ): Promise<AiGatewayCapabilityDescriptor[]> {
    return this.getCapabilities(applicationId);
  }

  async getUsageStats(
    caller: VerifiedAiCaller,
    requestedTenantId?: string,
    limit = 25
  ): Promise<{
    tenantId: string | null;
    billingPeriodUtc: string;
    totalRequestsToday: number;
    totalRequestsThisMonth: number;
    monthlyTokensUsed: number;
    estimatedCostUsd: number;
    verifiedProviderCostUsd: number | null;
    limit: number;
  }> {
    const isPlatformAdmin =
      caller.role === 'super_admin' ||
      caller.authSource === 'control_plane_token' ||
      caller.callerType === 'platform_admin';

    if (!isPlatformAdmin && requestedTenantId && caller.tenantId && requestedTenantId !== caller.tenantId) {
      throw new AiGatewayError(
        'TENANT_ISOLATION_VIOLATION',
        'Cross-tenant AI usage inspection is prohibited.',
        403,
        { callerTenantId: caller.tenantId, requestedTenantId }
      );
    }

    const effectiveTenantId = isPlatformAdmin
      ? requestedTenantId || caller.tenantId || null
      : caller.tenantId;

    const { store } = this.resolveStoreForCaller(caller);
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 25;
    const billingPeriodUtc = getUtcBillingPeriod();

    if (!store || !effectiveTenantId) {
      return {
        tenantId: effectiveTenantId,
        billingPeriodUtc,
        totalRequestsToday: 0,
        totalRequestsThisMonth: 0,
        monthlyTokensUsed: 0,
        estimatedCostUsd: 0,
        verifiedProviderCostUsd: null,
        limit: safeLimit
      };
    }

    const scopedInstanceId = isPlatformAdmin ? undefined : caller.applicationInstanceId || undefined;
    const [totalRequestsToday, totalRequestsThisMonth, monthlyTokensUsed, costSummary] = await Promise.all([
      store.countTenantRequestsToday(effectiveTenantId, scopedInstanceId),
      store.countTenantRequestsThisMonth(effectiveTenantId, scopedInstanceId),
      store.getTenantMonthlyTokenUsage
        ? store.getTenantMonthlyTokenUsage(effectiveTenantId, scopedInstanceId, billingPeriodUtc)
        : Promise.resolve(0),
      store.getTenantMonthlyCostSummary
        ? store.getTenantMonthlyCostSummary(effectiveTenantId, scopedInstanceId, billingPeriodUtc)
        : Promise.resolve({ estimatedCostUsd: 0, verifiedProviderCostUsd: null })
    ]);

    return {
      tenantId: effectiveTenantId,
      billingPeriodUtc,
      totalRequestsToday,
      totalRequestsThisMonth,
      monthlyTokensUsed,
      estimatedCostUsd: costSummary.estimatedCostUsd,
      verifiedProviderCostUsd: costSummary.verifiedProviderCostUsd,
      limit: safeLimit
    };
  }

  getModelRegistry(): GeminiModelDescriptor[] {
    return listGeminiModels();
  }

  async probeProviderHealth(options?: {
    liveInferenceProbe?: boolean;
    modelId?: string;
    disabledModels?: readonly string[];
  }): Promise<GeminiProviderProbeResult> {
    if ('probeHealth' in this.provider && typeof this.provider.probeHealth === 'function') {
      return this.provider.probeHealth(options);
    }
    throw new AiGatewayError(
      'PROVIDER_UNAVAILABLE',
      'Active AI provider adapter does not support authenticated Vertex AI health probing.',
      503
    );
  }

  getHealth(databasePersistenceConfigured = Boolean(this.getStoreFn)): AiGatewayHealthStatus {
    const cfg = resolveGeminiRuntimeConfig(this.getEnvFn());
    const circuit = this.provider.getCircuitStatus
      ? this.provider.getCircuitStatus()
      : { open: false, consecutiveFailures: 0, resetMs: 0 };
    const circuitBreaker = this.provider.getCircuitBreakerState
      ? this.provider.getCircuitBreakerState()
      : {
          state: circuit.open ? ('open' as const) : ('closed' as const),
          consecutiveFailures: circuit.consecutiveFailures,
          resetMs: circuit.resetMs
        };
    const platformDisabled =
      this.cachedPlatformConfig?.value?.enabled === false ||
      this.cachedPlatformConfig?.value?.emergencyShutdown === true;
    const gatewayReady = cfg.authMode !== 'unconfigured' && !circuit.open && !platformDisabled;

    return {
      status: gatewayReady ? 'healthy' : 'degraded',
      gatewayReady,
      providerId: 'GOOGLE_GEMINI',
      authMode: cfg.authMode,
      gcpProjectId: cfg.gcpProjectId,
      gcpRegion: cfg.gcpRegion,
      runtimeServiceAccount: cfg.runtimeServiceAccount,
      impersonatedServiceAccount: cfg.impersonatedServiceAccount ?? null,
      defaultModels: {
        fast: this.cachedPlatformConfig?.value?.defaultFastModel || cfg.defaultModels.fast,
        standard: this.cachedPlatformConfig?.value?.defaultStandardModel || cfg.defaultModels.standard,
        reasoning: this.cachedPlatformConfig?.value?.defaultReasoningModel || cfg.defaultModels.reasoning
      },
      registeredApplications: [...REGISTERED_AI_APPLICATIONS],
      registeredCapabilitiesCount: this.getCapabilities().length,
      databasePersistenceConfigured,
      circuitBreaker,
      timestamp: new Date().toISOString()
    };
  }

  async execute<TData = unknown, TPayload extends Record<string, unknown> = Record<string, unknown>>(
    input: ExecuteGatewayRequestInput<TPayload>
  ): Promise<AiGatewayResponseEnvelope<TData>> {
    const { caller } = input;
    const envelope: AiGatewayRequestEnvelope<TPayload> = {
      ...input.envelope,
      tenantId: input.envelope.tenantId ?? input.headerTenantId,
      correlationId: input.envelope.correlationId || input.headerCorrelationId
    };
    const correlationId = (envelope.correlationId || '').trim() || crypto.randomUUID();
    const idempotencyKey = (envelope.idempotencyKey || '').trim() || undefined;
    const { store } = this.resolveStoreForCaller(caller);

    let policy: AiCapabilityPolicy;
    try {
      policy = resolveCapabilityPolicy(envelope.applicationId, envelope.capability, envelope.taskType);
    } catch (err) {
      if (store && caller?.userId) {
        await store
          .recordAuditEvent({
            correlationId,
            tenantId: caller.tenantId,
            applicationInstanceId: envelope.applicationInstanceId || caller.applicationInstanceId || null,
            callingApplication: (envelope.applicationId || 'CURRICULUM_SERVER') as AiApplicationId,
            capabilityId: (envelope.capability || 'LESSON_GENERATION') as AiCapabilityId,
            actorUserId: caller.userId,
            actorRole: caller.role,
            decision: 'denied',
            reasonCode: err instanceof AiGatewayError ? err.code : 'UNSUPPORTED_CAPABILITY',
            details: { message: err instanceof Error ? err.message : String(err) }
          })
          .catch(() => undefined);
      }
      throw err;
    }

    // Check capability enabled state in durable store
    if (store?.isCapabilityEnabled) {
      const enabledInStore = await store.isCapabilityEnabled(policy.capability);
      if (!enabledInStore) {
        await store
          .recordAuditEvent({
            correlationId,
            tenantId: caller.tenantId,
            applicationInstanceId: envelope.applicationInstanceId || caller.applicationInstanceId || null,
            callingApplication: envelope.applicationId,
            capabilityId: policy.capability,
            actorUserId: caller.userId,
            actorRole: caller.role,
            decision: 'denied',
            reasonCode: 'UNSUPPORTED_CAPABILITY',
            details: { message: `Capability '${policy.capability}' is currently disabled in registry.` }
          })
          .catch(() => undefined);
        throw new AiGatewayError(
          'UNSUPPORTED_CAPABILITY',
          `AI capability '${policy.capability}' is currently disabled or not ready.`,
          403,
          { capability: policy.capability }
        );
      }
    }

    const platformConfig = await this.resolveLivePlatformConfig(store);

    const isPlatformAdmin =
      caller.authSource === 'control_plane_token' ||
      caller.callerType === 'platform_admin' ||
      caller.role === 'super_admin';

    const preliminaryTenantId = isPlatformAdmin
      ? envelope.tenantId || caller.tenantId || null
      : caller.tenantId;
    const preliminaryInstanceId =
      envelope.applicationInstanceId || caller.applicationInstanceId || null;

    // Validate model override rejection early so invalid browser model overrides return 400 immediately
    if (envelope.modelOverride && envelope.modelOverride.trim()) {
      throw new AiGatewayError(
        'VALIDATION_ERROR',
        'Model selection is controlled by backend AI policy.',
        400
      );
    }

    // Verify application instance ownership & compatibility when instance ID is supplied
    if (!isPlatformAdmin && preliminaryTenantId && preliminaryInstanceId && store?.getApplicationInstance) {
      const inst = await store.getApplicationInstance(preliminaryTenantId, preliminaryInstanceId);
      if (!inst) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `School application instance '${preliminaryInstanceId}' is not authorized for authenticated tenant.`,
          403,
          { tenantId: preliminaryTenantId, applicationInstanceId: preliminaryInstanceId }
        );
      }
      const supportedInstanceApps = resolveSupportedInstanceApplicationIds(policy);
      if (supportedInstanceApps.length > 0 && !supportedInstanceApps.includes(inst.applicationId)) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `Instance application '${inst.applicationId}' is not authorized to invoke capability '${policy.capability}'.`,
          403,
          { instanceApplicationId: inst.applicationId, capability: policy.capability }
        );
      }
    }

    if (this.verifyCallerAndInstanceFn) {
      try {
        await this.verifyCallerAndInstanceFn({
          caller,
          policy,
          applicationId: envelope.applicationId,
          tenantId: preliminaryTenantId,
          applicationInstanceId: preliminaryInstanceId
        });
      } catch (err) {
        if (store) {
          await store
            .recordAuditEvent({
              correlationId,
              tenantId: preliminaryTenantId,
              applicationInstanceId: preliminaryInstanceId,
              callingApplication: envelope.applicationId,
              capabilityId: policy.capability,
              actorUserId: caller.userId,
              actorRole: caller.role,
              decision: 'denied',
              reasonCode: err instanceof AiGatewayError ? err.code : 'FORBIDDEN',
              details: { message: err instanceof Error ? err.message : String(err) }
            })
            .catch(() => undefined);
        }
        throw err;
      }
    }

    // Reject duplicate Idempotency-Key before reserving quota or calling Gemini
    if (idempotencyKey && store?.findCompletedIdempotentRequest) {
      const existing = await store.findCompletedIdempotentRequest(
        envelope.applicationId,
        policy.capability,
        idempotencyKey,
        preliminaryTenantId
      );
      if (existing) {
        throw new AiGatewayError(
          'IDEMPOTENCY_CONFLICT',
          'A completed AI Gateway request with this Idempotency-Key already exists.',
          409,
          { idempotencyKey }
        );
      }
    }

    const taskType: AiTaskType = envelope.taskType || policy.defaultTask;
    const schoolContext = this.resolveSchoolContextFn
      ? await this.resolveSchoolContextFn(caller, preliminaryTenantId, preliminaryInstanceId)
      : { tenantId: preliminaryTenantId };

    // Authorize BEFORE prompt validation so missing permissions / tenant isolation return 403 immediately
    const entitlementMode = this.getEntitlementModeFn ? this.getEntitlementModeFn() : 'strict';

    let orchestrated: ReturnType<typeof buildOrchestratedPrompt> | null = null;
    // Only pre-build prompt to estimate tokens after basic auth/permission check if needed,
    // or estimate safely from payload size first so RBAC/entitlement 403 fires before payload 400!
    const prelimEstimatedTokens = Math.max(
      50,
      Math.ceil(JSON.stringify(envelope.payload || {}).length / 4)
    );

    const platformGlobalLimits = platformConfig
      ? {
          globalDailyRequestLimit: platformConfig.globalDailyRequestLimit ?? undefined,
          globalMonthlyTokenLimit: platformConfig.globalMonthlyTokenLimit ?? undefined,
          globalRateLimitRpm: platformConfig.globalRateLimitRpm ?? undefined
        }
      : undefined;

    const plannedModelId =
      policy.defaultModelTier === 'fast'
        ? platformConfig?.defaultFastModel || policy.defaultModelId
        : policy.defaultModelTier === 'reasoning'
          ? platformConfig?.defaultReasoningModel || policy.defaultModelId
          : platformConfig?.defaultStandardModel || policy.defaultModelId;

    let authResult;
    try {
      authResult = await authorizeAndEnforceEntitlement({
        caller,
        applicationId: envelope.applicationId,
        policy,
        requestedTenantId: envelope.tenantId,
        requestedApplicationInstanceId: envelope.applicationInstanceId,
        store,
        entitlementMode,
        platformConfig,
        platformGlobalLimits,
        estimatedTokenCost: prelimEstimatedTokens,
        reservationKey: idempotencyKey || correlationId,
        modelIdForReservation: plannedModelId
      });
    } catch (err) {
      if (store) {
        const decision =
          err instanceof AiGatewayError && err.code === 'QUOTA_EXCEEDED' ? 'quota_exceeded' : 'denied';
        await store
          .recordAuditEvent({
            correlationId,
            tenantId: preliminaryTenantId,
            applicationInstanceId: preliminaryInstanceId,
            callingApplication: envelope.applicationId,
            capabilityId: policy.capability,
            actorUserId: caller.userId,
            actorRole: caller.role,
            decision,
            reasonCode: err instanceof AiGatewayError ? err.code : 'FORBIDDEN',
            details: {
              ...(err instanceof AiGatewayError && err.details ? err.details : {}),
              message: err instanceof Error ? err.message : String(err)
            }
          })
          .catch(() => undefined);
      }
      throw err;
    }

    const effectiveTenantId = authResult.effectiveTenantId;
    const effectiveInstanceId = authResult.effectiveApplicationInstanceId;
    const reservationId = authResult.reservationId;

    const releaseReservationSafely = async (reason: string) => {
      if (reservationId && effectiveTenantId && store?.releaseQuotaReservation) {
        await store
          .releaseQuotaReservation({
            tenantId: effectiveTenantId,
            reservationId,
            reason
          })
          .catch(() => undefined);
      }
    };

    const resolvedLanguageContext = extractLanguageContextFromPayload(
      envelope.payload || {},
      envelope.languageContext
    );

    try {
      orchestrated = buildOrchestratedPrompt(
        taskType,
        envelope.payload || {},
        schoolContext,
        resolvedLanguageContext
      );
    } catch (err) {
      await releaseReservationSafely('validation_failed');
      if (store) {
        await store
          .recordAuditEvent({
            correlationId,
            tenantId: effectiveTenantId,
            applicationInstanceId: effectiveInstanceId,
            callingApplication: envelope.applicationId,
            capabilityId: policy.capability,
            actorUserId: caller.userId,
            actorRole: caller.role,
            decision: 'validation_failed',
            reasonCode: err instanceof AiGatewayError ? err.code : 'VALIDATION_ERROR',
            details: { message: err instanceof Error ? err.message : String(err) }
          })
          .catch(() => undefined);
      }
      throw err;
    }

    let routing;
    try {
      routing = this.router.route({
        policy,
        requestedTask: taskType,
        modelOverride: envelope.modelOverride,
        env: this.getEnvFn(),
        platformConfig,
        tenantAllowedModels: authResult.effectiveBudget?.allowedModels ?? null
      });
    } catch (err) {
      await releaseReservationSafely('routing_rejected');
      if (store) {
        await store
          .recordAuditEvent({
            correlationId,
            tenantId: effectiveTenantId,
            applicationInstanceId: effectiveInstanceId,
            callingApplication: envelope.applicationId,
            capabilityId: policy.capability,
            actorUserId: caller.userId,
            actorRole: caller.role,
            decision: 'denied',
            reasonCode: err instanceof AiGatewayError ? err.code : 'PROVIDER_UNAVAILABLE',
            details: { message: err instanceof Error ? err.message : String(err) }
          })
          .catch(() => undefined);
      }
      throw err;
    }

    const effectiveRpm = authResult.effectiveBudget?.effectiveRateLimitRpm ?? policy.rateLimitPerMinute;
    const effectiveConcurrency =
      authResult.effectiveBudget?.effectiveMaxConcurrency ?? policy.maxConcurrency;

    let releaseTrafficLease: (() => Promise<void>) | null = null;
    try {
      releaseTrafficLease = await this.trafficController.enforceWithCsTame({
        tenantId: effectiveTenantId,
        applicationInstanceId: effectiveInstanceId,
        capability: policy.capability,
        limitPerMinute: effectiveRpm,
        maxConcurrency: effectiveConcurrency,
        correlationId,
        idempotencyKey,
        actorUserId: caller.userId,
        actorRole: caller.role
      });
    } catch (err) {
      await releaseReservationSafely('rate_or_concurrency_limited');
      if (store) {
        await store
          .recordAuditEvent({
            correlationId,
            tenantId: effectiveTenantId,
            applicationInstanceId: effectiveInstanceId,
            callingApplication: envelope.applicationId,
            capabilityId: policy.capability,
            actorUserId: caller.userId,
            actorRole: caller.role,
            decision: 'rate_limited',
            reasonCode: err instanceof AiGatewayError ? err.code : 'RATE_LIMIT_EXCEEDED',
            details: { message: err instanceof Error ? err.message : String(err) }
          })
          .catch(() => undefined);
      }
      throw err;
    }

    let requestId: string = crypto.randomUUID();
    const startedAt = Date.now();

    try {
      if (store) {
        requestId = await store.createRequest({
          correlationId,
          idempotencyKey,
          tenantId: effectiveTenantId,
          applicationInstanceId: effectiveInstanceId,
          callingApplication: envelope.applicationId,
          capabilityId: policy.capability,
          taskType: routing.taskType,
          actorUserId: caller.userId,
          actorRole: caller.role,
          providerId: routing.providerId,
          modelId: routing.modelId,
          routingStrategy: routing.strategy,
          status: 'executing',
          attemptCount: 0,
          latencyMs: null,
          requestMetadata: {
            softCapWarning: authResult.softCapWarning,
            bindingTokenCapSource: authResult.effectiveBudget?.bindingTokenCapSource ?? null,
            reservationId,
            languageContext: resolvedLanguageContext,
            estimatedPromptTokens: estimatePromptReserveTokens(
              orchestrated.systemInstruction,
              orchestrated.contents
            )
          }
        });
      }

      const providerResult = await this.provider.generate({
        modelId: routing.modelId,
        fallbackModelId: routing.fallbackModelId ?? null,
        disabledModels: routing.disabledModels,
        overrideCostRates: routing.overrideCostRates,
        systemInstruction: orchestrated.systemInstruction,
        contents: orchestrated.contents,
        temperature: routing.temperature,
        responseMimeType: routing.responseMimeType,
        responseSchema: orchestrated.responseSchema,
        timeoutMs: routing.timeoutMs,
        maxRetries: routing.maxRetries
      });

      const effectiveModelId = providerResult.effectiveModelId || routing.modelId;
      const rawValidated = validateAiResponse(routing.taskType, providerResult.rawText);
      const isMultilingualRequest =
        Boolean(envelope.languageContext) ||
        resolvedLanguageContext.outputLanguage !== 'en' ||
        routing.taskType === 'educational_translation' ||
        routing.taskType === 'educational_transliteration';
      const multilingualValidation =
        routing.taskType === 'provisioning_recommend'
          ? undefined
          : validateMultilingualAiOutput(routing.taskType, rawValidated, resolvedLanguageContext, {
              allowedTopicIds: Array.isArray((envelope.payload || {}).topicIds)
                ? ((envelope.payload || {}).topicIds as unknown[]).map(String)
                : undefined,
              allowedObjectiveIds: Array.isArray((envelope.payload || {}).learningObjectiveIds)
                ? ((envelope.payload || {}).learningObjectiveIds as unknown[]).map(String)
                : undefined,
              strictLanguageMismatch: isMultilingualRequest && resolvedLanguageContext.outputLanguage !== 'en'
            });
      let validatedData = rawValidated as TData;
      if (rawValidated && typeof rawValidated === 'object' && !Array.isArray(rawValidated)) {
        const obj = rawValidated as Record<string, unknown>;
        if (routing.taskType === 'secure_exam') {
          const hash = crypto
            .createHash('sha256')
            .update(`${requestId}:${providerResult.rawText}`)
            .digest('hex');
          validatedData = {
            ...obj,
            examId: typeof obj.examId === 'string' && obj.examId ? obj.examId : `exam_${requestId.slice(0, 12)}`,
            generationHash:
              typeof obj.generationHash === 'string' && obj.generationHash.startsWith('sha256-')
                ? obj.generationHash
                : `sha256-${hash}`
          } as TData;
        } else if (routing.taskType === 'cbt_paper') {
          validatedData = {
            ...obj,
            reviewStatus: 'pending_review'
          } as TData;
        } else if (routing.taskType === 'question_bank_items' && Array.isArray(obj.questions)) {
          validatedData = {
            ...obj,
            questions: obj.questions.map(q =>
              q && typeof q === 'object' && !Array.isArray(q)
                ? { ...(q as Record<string, unknown>), creationMethod: 'ai_assisted', reviewStatus: 'pending_review' }
                : q
            )
          } as TData;
        } else if (
          (routing.taskType === 'educational_translation' || routing.taskType === 'educational_transliteration') &&
          multilingualValidation
        ) {
          validatedData = {
            ...obj,
            validationTier: multilingualValidation.validationTier
          } as TData;
        }
      }

      const responseEnvelope: AiGatewayResponseEnvelope<TData> = {
        success: true,
        requestId,
        correlationId,
        applicationId: envelope.applicationId,
        capability: policy.capability,
        taskType: routing.taskType,
        tenantId: effectiveTenantId,
        reviewRequired: routing.requiresTeacherReview || Boolean(multilingualValidation?.requiresHumanLinguisticReview),
        readOnlyAdvisory: routing.readOnlyAdvisory,
        routing: {
          providerId: routing.providerId,
          modelId: effectiveModelId,
          modelTier: routing.modelTier,
          authMode: routing.authMode,
          strategy: providerResult.fallbackUsed ? `fallback:${routing.strategy}` : routing.strategy,
          attemptCount: providerResult.attemptCount,
          latencyMs: providerResult.latencyMs
        },
        usage: providerResult.usage,
        ...(isMultilingualRequest ? { languageContext: resolvedLanguageContext } : {}),
        ...(multilingualValidation && isMultilingualRequest ? { multilingualValidation } : {}),
        data: validatedData,
        timestamp: new Date().toISOString()
      };

      if (store) {
        const actualTotalTokens = providerResult.usage.totalTokens ?? 0;
        if (reservationId && effectiveTenantId && store.settleQuotaReservation) {
          await store.settleQuotaReservation({
            tenantId: effectiveTenantId,
            reservationId,
            requestId,
            actualTotalTokens
          });
        }

        await store.completeRequest(requestId, {
          status: 'completed',
          attemptCount: providerResult.attemptCount,
          latencyMs: providerResult.latencyMs,
          modelId: effectiveModelId,
          responseEnvelope
        });

        const usageExt = providerResult.usage as typeof providerResult.usage & {
          estimatedModelCostUsd?: number | null;
          costBasis?: 'estimated_from_model_pricing' | 'unavailable';
          pricingVersion?: string | null;
        };
        const persistedEstimatedCost =
          typeof usageExt.estimatedModelCostUsd === 'number'
            ? usageExt.estimatedModelCostUsd
            : providerResult.usage.estimatedCostUsd;
        const hasEstimatedCost = persistedEstimatedCost !== null && persistedEstimatedCost !== undefined;

        await store.recordUsage({
          requestId,
          tenantId: effectiveTenantId,
          applicationInstanceId: effectiveInstanceId,
          callingApplication: envelope.applicationId,
          capabilityId: policy.capability,
          actorUserId: caller.userId,
          providerId: routing.providerId,
          modelId: effectiveModelId,
          usage: {
            ...providerResult.usage,
            estimatedCostUsd: hasEstimatedCost ? persistedEstimatedCost : null
          },
          httpStatus: 200,
          costBasis: hasEstimatedCost ? 'estimated_from_model_pricing' : 'unavailable',
          pricingVersion: hasEstimatedCost ? usageExt.pricingVersion || MODEL_PRICING_VERSION : null,
          verifiedProviderCostUsd: null,
          reservationId
        });

        await store.recordAuditEvent({
          correlationId,
          requestId,
          tenantId: effectiveTenantId,
          applicationInstanceId: effectiveInstanceId,
          callingApplication: envelope.applicationId,
          capabilityId: policy.capability,
          actorUserId: caller.userId,
          actorRole: caller.role,
          decision: 'allowed',
          reasonCode: 'COMPLETED',
          details: {
            modelId: effectiveModelId,
            fallbackUsed: Boolean(providerResult.fallbackUsed),
            totalTokens: providerResult.usage.totalTokens,
            estimatedCostUsd: providerResult.usage.estimatedCostUsd,
            softCapWarning: authResult.softCapWarning
          }
        });
      }

      return responseEnvelope;
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      const isGatewayErr = err instanceof AiGatewayError;
      const errorCode = isGatewayErr ? err.code : 'PROVIDER_ERROR';
      const errorMessage = err instanceof Error ? err.message : String(err);
      const attemptCount =
        isGatewayErr && typeof err.details?.attemptCount === 'number'
          ? err.details.attemptCount
          : 1;
      const status = errorCode === 'PROVIDER_TIMEOUT' ? 'timed_out' : 'failed';

      await releaseReservationSafely(errorCode);

      if (store) {
        await store
          .completeRequest(requestId, {
            status,
            attemptCount,
            latencyMs,
            errorCode,
            errorMessage
          })
          .catch(() => undefined);

        await store
          .recordAuditEvent({
            correlationId,
            requestId,
            tenantId: effectiveTenantId,
            applicationInstanceId: effectiveInstanceId,
            callingApplication: envelope.applicationId,
            capabilityId: policy.capability,
            actorUserId: caller.userId,
            actorRole: caller.role,
            decision: errorCode === 'INVALID_AI_RESPONSE' ? 'validation_failed' : 'provider_error',
            reasonCode: errorCode,
            details: { latencyMs, attemptCount }
          })
          .catch(() => undefined);
      }

      throw err;
    } finally {
      if (releaseTrafficLease) {
        await releaseTrafficLease().catch(() => undefined);
      }
    }
  }
}
