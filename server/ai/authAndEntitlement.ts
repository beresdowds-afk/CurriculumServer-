import type { Request } from 'express';
import type { AiApplicationId } from '../../packages/shared-types/src/aiGatewayContracts';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import {
  isPlatformAdminTokenContext,
  ServerTenantTokenService
} from '../tenantTokenService';
import type { DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import {
  AuthorizationRepository,
  type AuthorizationResult,
  type AuthorizationSource
} from '../authorization/authorizationRepository';
import { ALLOWED_GEMINI_MODELS } from './modelConfig';
import type { PlatformRoutingGovernanceConfig } from './router';
import {
  AiGatewayError,
  type AiCapabilityPolicy,
  type AiGatewayStore,
  type AuthenticatedAiCaller,
  type EffectiveAiBudgetSummary,
  type SchoolAiBudgetConfigRecord,
  type TenantAiEntitlementRecord,
  type VerifiedAiCaller
} from './types';

function isSuperAdminRole(role: string | undefined | null): boolean {
  return role === 'super_admin';
}

export interface AuthenticateAiCallerDependencies {
  pool?: DatabasePool;
  poolConfigured?: boolean;
  signingConfigured?: () => boolean;
  verifyToken?: (token: string) => {
    valid: boolean;
    context?: TenantSecurityContext;
    error?: string;
    reason?: string;
  };
  platformAdministratorAllowed?: (email: string) => boolean;
  authorization?: AuthorizationSource;
  internalServiceAudience?: string;
  authorizedInternalCallers?: string[];
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Authenticates every incoming HTTP request to `/api/ai/v1/*`.
 * Fails closed if signing is unconfigured, token is invalid/expired, database authorization
 * is unavailable for tenant users, or user session/membership has been revoked/suspended.
 */
export async function authenticateAiRequest(
  req: Request,
  deps: AuthenticateAiCallerDependencies = {}
): Promise<AuthenticatedAiCaller> {
  const token = extractBearerToken(req);
  if (!token) {
    throw new AiGatewayError(
      'UNAUTHENTICATED',
      'Missing or invalid Authorization Bearer token for Central AI Gateway.',
      401
    );
  }

  const signingReady = deps.signingConfigured
    ? deps.signingConfigured()
    : Boolean(process.env.CONTROL_PLANE_SECRET && process.env.CONTROL_PLANE_SECRET.trim().length >= 32);
  if (!signingReady) {
    throw new AiGatewayError(
      'AUTHORIZATION_UNAVAILABLE',
      'Control-plane token signing secret is not configured; AI Gateway fails closed.',
      503
    );
  }

  const verifyFn = deps.verifyToken || (t => ServerTenantTokenService.verifyTenantToken(t));
  const verified = verifyFn(token);
  if (!verified.valid || !verified.context) {
    const reason =
      ('reason' in verified && typeof (verified as { reason?: unknown }).reason === 'string'
        ? (verified as { reason: string }).reason
        : undefined) ||
      verified.error ||
      'Invalid or expired authentication token.';
    throw new AiGatewayError('UNAUTHENTICATED', reason, 401);
  }

  const ctx = verified.context;
  const isPlatformAdmin = isPlatformAdminTokenContext(ctx);

  if (isPlatformAdmin) {
    const email = (ctx.email || '').trim().toLowerCase();
    const allowAdmin = deps.platformAdministratorAllowed
      ? deps.platformAdministratorAllowed(email)
      : true;
    if (!allowAdmin) {
      throw new AiGatewayError(
        'FORBIDDEN',
        'Platform administrator identity is not authorized for Central AI Gateway control-plane access.',
        403
      );
    }
    return {
      callerType: 'platform_admin',
      authSource: 'control_plane_token',
      userId: ctx.userId || email || 'platform_admin',
      email,
      role: 'super_admin',
      tenantId: null,
      permissions: ['*']
    };
  }

  // Tenant / school caller: MUST verify active session & membership against PostgreSQL (or injected auth service)
  let authService = deps.authorization;
  if (!authService) {
    if (deps.pool && deps.poolConfigured !== false) {
      authService = new AuthorizationRepository(deps.pool);
    } else {
      throw new AiGatewayError(
        'AUTHORIZATION_UNAVAILABLE',
        'PostgreSQL tenant authorization store is unavailable; AI Gateway fails closed for tenant callers.',
        503
      );
    }
  }

  const userId = ctx.userId || '';
  if (!userId) {
    throw new AiGatewayError('UNAUTHENTICATED', 'Authenticated tenant token is missing userId.', 401);
  }

  let verifiedTenant: VerifiedTenantPrincipal;
  try {
    verifiedTenant = createVerifiedTenantPrincipal(verified);
  } catch {
    throw new AiGatewayError('UNAUTHENTICATED', 'Tenant token context is incomplete or invalid.', 401);
  }

  const authz: AuthorizationResult = await authService.authorize(verifiedTenant, userId, ctx.sessionId);
  if (!authz.ok) {
    throw new AiGatewayError(
      'FORBIDDEN',
      `Caller session or tenant membership is not active (${authz.reason}).`,
      403,
      { reason: authz.reason }
    );
  }

  const principal: AuthorizedPrincipal = authz.principal;
  const permissions = [...new Set(principal.grants.flatMap(g => g.permissions))];

  return {
    callerType: 'tenant_user',
    authSource: 'session_token',
    userId: principal.userId,
    email: ctx.email || '',
    role: ctx.role || principal.roles[0] || 'staff',
    tenantId: verifiedTenant.tenantId,
    schoolId: (ctx as { schoolId?: string | null }).schoolId ?? null,
    applicationInstanceId: verifiedTenant.applicationInstanceId ?? null,
    sessionId: ctx.sessionId,
    permissions,
    authorizedPrincipal: principal,
    verifiedPrincipal: verifiedTenant
  };
}

export interface AuthorizationCheckInput {
  caller: VerifiedAiCaller;
  applicationId: AiApplicationId;
  policy: AiCapabilityPolicy;
  requestedTenantId?: string;
  requestedApplicationInstanceId?: string;
  store?: AiGatewayStore | null;
  entitlementMode?: 'strict' | 'decoupled';
  platformConfig?: PlatformRoutingGovernanceConfig | null;
  platformGlobalLimits?: {
    globalDailyRequestLimit?: number | null;
    globalMonthlyTokenLimit?: number | null;
    globalRateLimitRpm?: number | null;
  } | null;
  estimatedTokenCost?: number;
  reservationKey?: string;
  modelIdForReservation?: string;
}

export interface AuthorizationCheckResult {
  effectiveTenantId: string | null;
  effectiveApplicationInstanceId: string | null;
  entitlement: TenantAiEntitlementRecord | null;
  effectiveBudget: EffectiveAiBudgetSummary | null;
  softCapWarning: boolean;
  reservationId: string | null;
}

const DEFAULT_PLATFORM_DAILY_LIMIT = 50_000;
const DEFAULT_PLATFORM_MONTHLY_TOKEN_LIMIT = 500_000_000;
const DEFAULT_PLATFORM_RPM_LIMIT = 600;

/**
 * Single authoritative effective budget calculation for a school AI request.
 * Takes the MOST RESTRICTIVE cap across:
 *   1. Platform-wide limits
 *   2. School commercial subscription allocation
 *   3. School AI configuration budget (`school_ai_configurations.monthly_token_budget`)
 *   4. Active `tenant_ai_entitlements` limits
 *   5. Model-specific restrictions (`allowed_models`)
 */
export function computeEffectiveAiBudget(params: {
  policy: AiCapabilityPolicy;
  entitlement: TenantAiEntitlementRecord;
  schoolConfig?: SchoolAiBudgetConfigRecord | null;
  platformConfig?: PlatformRoutingGovernanceConfig | null;
  platformGlobalLimits?: {
    globalDailyRequestLimit?: number | null;
    globalMonthlyTokenLimit?: number | null;
    globalRateLimitRpm?: number | null;
  } | null;
}): EffectiveAiBudgetSummary {
  const platformDaily =
    params.platformGlobalLimits?.globalDailyRequestLimit && params.platformGlobalLimits.globalDailyRequestLimit > 0
      ? params.platformGlobalLimits.globalDailyRequestLimit
      : DEFAULT_PLATFORM_DAILY_LIMIT;
  const platformMonthlyTokens =
    params.platformGlobalLimits?.globalMonthlyTokenLimit && params.platformGlobalLimits.globalMonthlyTokenLimit > 0
      ? params.platformGlobalLimits.globalMonthlyTokenLimit
      : DEFAULT_PLATFORM_MONTHLY_TOKEN_LIMIT;
  const platformRpm =
    params.platformConfig?.globalRateLimitRpm && params.platformConfig.globalRateLimitRpm > 0
      ? params.platformConfig.globalRateLimitRpm
      : params.platformGlobalLimits?.globalRateLimitRpm && params.platformGlobalLimits.globalRateLimitRpm > 0
      ? params.platformGlobalLimits.globalRateLimitRpm
      : DEFAULT_PLATFORM_RPM_LIMIT;

  const tokenCandidates: Array<{
    value: number;
    source: EffectiveAiBudgetSummary['bindingTokenCapSource'];
  }> = [
    { value: platformMonthlyTokens, source: 'platform_global_limit' },
    { value: params.entitlement.monthlyTokenLimit, source: 'tenant_ai_entitlement' }
  ];

  const commercialCaps = [
    params.entitlement.commercialMonthlyTokenCap,
    params.schoolConfig?.authorizedCommercialTokenCap
  ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (commercialCaps.length > 0) {
    tokenCandidates.push({
      value: Math.min(...commercialCaps),
      source: 'commercial_subscription_allocation'
    });
  }

  if (
    params.schoolConfig &&
    typeof params.schoolConfig.monthlyTokenBudget === 'number' &&
    params.schoolConfig.monthlyTokenBudget > 0
  ) {
    tokenCandidates.push({
      value: params.schoolConfig.monthlyTokenBudget,
      source: 'school_ai_configuration'
    });
  }

  tokenCandidates.sort((a, b) => a.value - b.value);
  const binding = tokenCandidates[0];

  const effectiveDailyRequestLimit = Math.min(platformDaily, params.entitlement.dailyRequestLimit);
  const effectiveMonthlyRequestLimit = params.entitlement.monthlyRequestLimit;
  const effectiveMaxConcurrency = Math.min(
    params.policy.maxConcurrency,
    params.entitlement.maxConcurrentRequests
  );
  const effectiveRateLimitRpm = Math.min(platformRpm, params.policy.rateLimitPerMinute);
  const softCapPercent = params.schoolConfig?.softCapPercent ?? 85;
  const softCapTokens = Math.floor((binding.value * softCapPercent) / 100);

  const disabledModels = new Set(
    (params.platformConfig?.disabledModels || []).map(m => m.trim().toLowerCase())
  );
  const baseModels =
    params.entitlement.allowedModels && params.entitlement.allowedModels.length > 0
      ? params.entitlement.allowedModels.map(m => m.trim().toLowerCase())
      : [...ALLOWED_GEMINI_MODELS];
  const allowedModels = baseModels.filter(m => !disabledModels.has(m));

  return {
    effectiveDailyRequestLimit,
    effectiveMonthlyRequestLimit,
    effectiveMonthlyTokenCap: binding.value,
    effectiveMaxConcurrency,
    effectiveRateLimitRpm,
    softCapPercent,
    softCapTokens,
    bindingTokenCapSource: binding.source,
    allowedModels
  };
}

/**
 * Enforces authentication, tenant isolation, RBAC permissions, commercial subscription
 * validity, entitlement validity, effective budget calculation, and concurrency-safe
 * quota reservation before any Gemini API call is attempted.
 */
export async function authorizeAndEnforceEntitlement(
  input: AuthorizationCheckInput
): Promise<AuthorizationCheckResult> {
  const { caller, policy, applicationId } = input;
  if (!caller || !caller.userId) {
    throw new AiGatewayError('UNAUTHENTICATED', 'Authentication is required for AI Gateway requests.', 401);
  }

  const isPlatformAdmin =
    isSuperAdminRole(caller.role) ||
    caller.authSource === 'control_plane_token' ||
    caller.callerType === 'platform_admin';

  // 1. Tenant isolation check: non-platform callers can NEVER supply a different tenantId or non-UUID tenantId
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!isPlatformAdmin && caller.tenantId && !UUID_RE.test(caller.tenantId)) {
    throw new AiGatewayError(
      'TENANT_ISOLATION_VIOLATION',
      'Authenticated tenant identity is not a valid tenant UUID.',
      403,
      { callerTenantId: caller.tenantId }
    );
  }

  if (!isPlatformAdmin && input.requestedTenantId && caller.tenantId && input.requestedTenantId !== caller.tenantId) {
    throw new AiGatewayError(
      'TENANT_ISOLATION_VIOLATION',
      'Requested tenantId does not match authenticated tenant context.',
      403,
      { callerTenantId: caller.tenantId, requestedTenantId: input.requestedTenantId }
    );
  }

  const effectiveTenantId = isPlatformAdmin
    ? input.requestedTenantId || caller.tenantId || null
    : caller.tenantId;

  if (policy.requiresTenantContext && !effectiveTenantId) {
    throw new AiGatewayError(
      'TENANT_ISOLATION_VIOLATION',
      `Capability '${policy.capability}' requires a verified school tenant context.`,
      403,
      { capability: policy.capability }
    );
  }

  if (
    !isPlatformAdmin &&
    caller.applicationInstanceId &&
    input.requestedApplicationInstanceId &&
    caller.applicationInstanceId !== input.requestedApplicationInstanceId
  ) {
    throw new AiGatewayError(
      'TENANT_ISOLATION_VIOLATION',
      'Requested applicationInstanceId does not match authenticated school instance context.',
      403,
      {
        callerApplicationInstanceId: caller.applicationInstanceId,
        requestedApplicationInstanceId: input.requestedApplicationInstanceId
      }
    );
  }

  // 2. RBAC permission check
  if (policy.requiredPermissions.length > 0 && !isPlatformAdmin) {
    const granted = new Set(caller.permissions);
    const missing = policy.requiredPermissions.filter(p => !granted.has(p));
    if (missing.length > 0) {
      throw new AiGatewayError(
        'FORBIDDEN',
        `Caller lacks required AI permissions: ${missing.join(', ')}.`,
        403,
        { missingPermissions: missing }
      );
    }
  }

  if (applicationId === 'PROVISIONING_AGENT' && !isPlatformAdmin) {
    throw new AiGatewayError(
      'FORBIDDEN',
      'Provisioning Agent AI advisory capabilities require platform control-plane authorization.',
      403
    );
  }

  let effectiveApplicationInstanceId =
    input.requestedApplicationInstanceId || caller.applicationInstanceId || null;

  // 3. Tenant / school instance entitlement, commercial status, effective budget, & quota check
  let entitlement: TenantAiEntitlementRecord | null = null;
  let effectiveBudget: EffectiveAiBudgetSummary | null = null;
  let softCapWarning = false;
  let reservationId: string | null = null;

  const isStrict = (input.entitlementMode ?? 'strict') === 'strict';
  const requiresInstanceEntitlement =
    policy.requiresEntitlementCheck &&
    (applicationId === 'CURRICULUM_FLOW' || applicationId === 'SCHOOL_INSTANCE') &&
    (!isPlatformAdmin || !policy.allowPlatformAdminOverride);

  if (requiresInstanceEntitlement) {
    if (effectiveTenantId && input.store) {
      entitlement = await input.store.getActiveTenantEntitlement(
        effectiveTenantId,
        effectiveApplicationInstanceId || '',
        applicationId
      );
      if (entitlement && !effectiveApplicationInstanceId && entitlement.applicationInstanceId) {
        effectiveApplicationInstanceId = entitlement.applicationInstanceId;
      }
    }

    if (isStrict) {
      if (!input.store) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          'AI entitlement store is unavailable; failing closed for school instance request.',
          503
        );
      }

      if (!effectiveTenantId || !entitlement) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `No active AI entitlement found for tenant '${effectiveTenantId || 'unknown'}' instance '${effectiveApplicationInstanceId || 'unspecified'}'.`,
          403,
          { tenantId: effectiveTenantId, applicationInstanceId: effectiveApplicationInstanceId }
        );
      }

      if (!effectiveApplicationInstanceId) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `Active AI entitlement requires a resolved applicationInstanceId for '${applicationId}'.`,
          403
        );
      }
    }

    if (entitlement && effectiveTenantId && effectiveApplicationInstanceId && input.store) {
      if (entitlement.status !== 'active') {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `Tenant AI entitlement is '${entitlement.status}' and cannot invoke AI capabilities.`,
          403,
          { status: entitlement.status }
        );
      }

      if (entitlement.activationStatus && entitlement.activationStatus !== 'active') {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `School AI activation status is '${entitlement.activationStatus}'; AI execution is blocked.`,
          403,
          { activationStatus: entitlement.activationStatus }
        );
      }

      const subStatus = entitlement.commercialSubscriptionStatus || 'active';
      if (subStatus !== 'active' && subStatus !== 'grace_period') {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `School commercial subscription status is '${subStatus}'; Central AI Gateway access is suspended.`,
          403,
          { commercialSubscriptionStatus: subStatus }
        );
      }

      if (new Date(entitlement.expiresAt).getTime() <= Date.now()) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          'Tenant AI entitlement has expired.',
          403,
          { expiresAt: entitlement.expiresAt }
        );
      }

      if (!entitlement.allowedCapabilities.includes(policy.capability)) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `Capability '${policy.capability}' is not enabled on this school's AI entitlement.`,
          403,
          { capability: policy.capability }
        );
      }

      const schoolConfig = input.store.getSchoolAiBudgetConfig
        ? await input.store.getSchoolAiBudgetConfig(effectiveTenantId, effectiveApplicationInstanceId)
        : null;

      if (schoolConfig && schoolConfig.activationState !== 'active') {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          `School AI configuration is '${schoolConfig.activationState}'; AI execution is blocked.`,
          403,
          { activationState: schoolConfig.activationState }
        );
      }

      effectiveBudget = computeEffectiveAiBudget({
        policy,
        entitlement,
        schoolConfig,
        platformConfig: input.platformConfig,
        platformGlobalLimits: input.platformGlobalLimits
      });

      if (effectiveBudget.allowedModels.length === 0) {
        throw new AiGatewayError(
          'ENTITLEMENT_DENIED',
          'No permitted Gemini models are currently available for this school AI entitlement.',
          403
        );
      }

      if (input.store.reserveQuota && input.reservationKey) {
        const reserveResult = await input.store.reserveQuota({
          tenantId: effectiveTenantId,
          applicationInstanceId: effectiveApplicationInstanceId,
          entitlementId: entitlement.id,
          reservationKey: input.reservationKey,
          callingApplication: applicationId,
          capabilityId: policy.capability,
          modelId: input.modelIdForReservation || policy.defaultModelId,
          reservedTokens: Math.max(0, Math.floor(input.estimatedTokenCost ?? 0)),
          effectiveMonthlyTokenCap: effectiveBudget.effectiveMonthlyTokenCap,
          effectiveDailyRequestLimit: effectiveBudget.effectiveDailyRequestLimit,
          effectiveMonthlyRequestLimit: effectiveBudget.effectiveMonthlyRequestLimit
        });

        if (!reserveResult.allowed) {
          const msg =
            reserveResult.denialReason === 'DAILY_REQUEST_QUOTA_EXCEEDED'
              ? `Daily AI request quota (${effectiveBudget.effectiveDailyRequestLimit}) exceeded for school instance.`
              : reserveResult.denialReason === 'MONTHLY_REQUEST_QUOTA_EXCEEDED'
              ? `Monthly AI request quota (${effectiveBudget.effectiveMonthlyRequestLimit}) exceeded for school instance.`
              : `Effective monthly AI token budget (${effectiveBudget.effectiveMonthlyTokenCap}, bound by ${effectiveBudget.bindingTokenCapSource}) exceeded for school instance.`;
          throw new AiGatewayError('QUOTA_EXCEEDED', msg, 429, {
            denialReason: reserveResult.denialReason,
            usedMonthlyTokens: reserveResult.usedMonthlyTokens,
            effectiveMonthlyTokenCap: effectiveBudget.effectiveMonthlyTokenCap,
            bindingTokenCapSource: effectiveBudget.bindingTokenCapSource,
            usedDailyRequests: reserveResult.usedDailyRequests,
            dailyRequestLimit: effectiveBudget.effectiveDailyRequestLimit,
            effectiveDailyRequestLimit: effectiveBudget.effectiveDailyRequestLimit,
            usedMonthlyRequests: reserveResult.usedMonthlyRequests,
            monthlyRequestLimit: effectiveBudget.effectiveMonthlyRequestLimit,
            effectiveMonthlyRequestLimit: effectiveBudget.effectiveMonthlyRequestLimit,
            billingPeriodUtc: reserveResult.billingPeriodUtc
          });
        }

        reservationId = reserveResult.reservationId;
        softCapWarning = reserveResult.usedMonthlyTokens >= effectiveBudget.softCapTokens;
      } else {
        const [todayCount, monthCount] = await Promise.all([
          input.store.countTenantRequestsToday(effectiveTenantId, effectiveApplicationInstanceId),
          input.store.countTenantRequestsThisMonth(effectiveTenantId, effectiveApplicationInstanceId)
        ]);

        if (todayCount >= effectiveBudget.effectiveDailyRequestLimit) {
          throw new AiGatewayError(
            'QUOTA_EXCEEDED',
            `Daily AI request quota (${effectiveBudget.effectiveDailyRequestLimit}) exceeded for tenant.`,
            429,
            { todayCount, dailyRequestLimit: effectiveBudget.effectiveDailyRequestLimit }
          );
        }

        if (monthCount >= effectiveBudget.effectiveMonthlyRequestLimit) {
          throw new AiGatewayError(
            'QUOTA_EXCEEDED',
            `Monthly AI request quota (${effectiveBudget.effectiveMonthlyRequestLimit}) exceeded for tenant.`,
            429,
            { monthCount, monthlyRequestLimit: effectiveBudget.effectiveMonthlyRequestLimit }
          );
        }

        if (input.store.getTenantMonthlyTokenUsage) {
          const usedTokens = await input.store.getTenantMonthlyTokenUsage(
            effectiveTenantId,
            effectiveApplicationInstanceId
          );
          const projected = usedTokens + Math.max(0, Math.floor(input.estimatedTokenCost ?? 0));
          if (projected > effectiveBudget.effectiveMonthlyTokenCap) {
            throw new AiGatewayError(
              'QUOTA_EXCEEDED',
              `Effective monthly AI token budget (${effectiveBudget.effectiveMonthlyTokenCap}, bound by ${effectiveBudget.bindingTokenCapSource}) exceeded.`,
              429,
              {
                usedMonthlyTokens: usedTokens,
                effectiveMonthlyTokenCap: effectiveBudget.effectiveMonthlyTokenCap,
                bindingTokenCapSource: effectiveBudget.bindingTokenCapSource
              }
            );
          }
          softCapWarning = projected >= effectiveBudget.softCapTokens;
        }
      }
    }
  }

  return {
    effectiveTenantId,
    effectiveApplicationInstanceId,
    entitlement,
    effectiveBudget,
    softCapWarning,
    reservationId
  };
}
