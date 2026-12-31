import type {
  AiApplicationId,
  AiAuthMode,
  AiCapabilityId,
  AiGatewayResponseEnvelope,
  AiModelTier,
  AiProviderId,
  AiTaskType,
  AiTokenUsageSummary
} from '../../packages/shared-types/src/aiGatewayContracts';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { PlatformRoutingGovernanceConfig } from './router';

export type AiGatewayErrorCode =
  | 'UNAUTHENTICATED'
  | 'AUTHORIZATION_UNAVAILABLE'
  | 'FORBIDDEN'
  | 'TENANT_ISOLATION_VIOLATION'
  | 'UNREGISTERED_APPLICATION'
  | 'UNSUPPORTED_CAPABILITY'
  | 'ENTITLEMENT_DENIED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'CONCURRENCY_LIMIT_EXCEEDED'
  | 'QUOTA_EXCEEDED'
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_CONFLICT'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_ERROR'
  | 'INVALID_AI_RESPONSE'
  | 'CIRCUIT_OPEN';

export class AiGatewayError extends Error {
  public readonly code: AiGatewayErrorCode;
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: AiGatewayErrorCode,
    message: string,
    httpStatus = 500,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AiGatewayError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface AiCapabilityPolicy {
  capability: AiCapabilityId;
  applicationId: AiApplicationId;
  allowedApplications: readonly AiApplicationId[];
  description: string;
  supportedTasks: readonly AiTaskType[];
  defaultTask: AiTaskType;
  defaultModelTier: AiModelTier;
  defaultModelId: string;
  temperature: number;
  requiresTenantContext: boolean;
  requiresTeacherReview: boolean;
  readOnlyAdvisory: boolean;
  allowPlatformAdminOverride: boolean;
  requiresEntitlementCheck: boolean;
  requiredPermissions: readonly string[];
  rateLimitPerMinute: number;
  maxConcurrency: number;
  enabled: boolean;
}

export interface AuthenticatedAiCaller {
  callerType?: 'tenant_user' | 'platform_admin' | 'internal_service';
  userId: string;
  email: string;
  role: string;
  tenantId: string | null;
  schoolId?: string | null;
  applicationInstanceId?: string | null;
  sessionId?: string;
  permissions: readonly string[];
  authSource?: 'session_token' | 'control_plane_token';
  verifiedPrincipal?: VerifiedTenantPrincipal;
  authorizedPrincipal?: AuthorizedPrincipal;
}

export type VerifiedAiCaller = AuthenticatedAiCaller;

export interface RegisteredApplicationInstanceRecord {
  id: string;
  tenantId: string;
  applicationId: string;
  status?: string;
}

export interface TenantAiEntitlementRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  applicationId: AiApplicationId;
  status: 'active' | 'suspended' | 'revoked';
  allowedCapabilities: AiCapabilityId[];
  allowedModels?: string[];
  dailyRequestLimit: number;
  monthlyRequestLimit: number;
  monthlyTokenLimit: number;
  commercialMonthlyTokenCap?: number | null;
  commercialSubscriptionId?: string | null;
  commercialSubscriptionStatus?: 'active' | 'grace_period' | 'suspended' | 'expired' | 'cancelled' | 'revoked' | 'pending';
  activationStatus?: 'pending' | 'active' | 'suspended' | 'revoked' | 'failed';
  maxConcurrentRequests: number;
  expiresAt: string;
}

export interface SchoolAiBudgetConfigRecord {
  monthlyTokenBudget: number;
  authorizedCommercialTokenCap: number | null;
  softCapPercent: number;
  activationState: 'pending' | 'active' | 'suspended' | 'revoked';
}

export interface EffectiveAiBudgetSummary {
  readonly effectiveDailyRequestLimit: number;
  readonly effectiveMonthlyRequestLimit: number;
  readonly effectiveMonthlyTokenCap: number;
  readonly effectiveMaxConcurrency: number;
  readonly effectiveRateLimitRpm: number;
  readonly softCapPercent: number;
  readonly softCapTokens: number;
  readonly bindingTokenCapSource:
    | 'platform_global_limit'
    | 'commercial_subscription_allocation'
    | 'school_ai_configuration'
    | 'tenant_ai_entitlement';
  readonly allowedModels: readonly string[];
}

export interface ReserveAiQuotaInput {
  tenantId: string;
  applicationInstanceId: string;
  entitlementId: string;
  reservationKey: string;
  callingApplication: AiApplicationId;
  capabilityId: AiCapabilityId;
  modelId: string;
  reservedTokens: number;
  effectiveMonthlyTokenCap: number;
  effectiveDailyRequestLimit: number;
  effectiveMonthlyRequestLimit: number;
}

export interface AiQuotaReservationResult {
  reservationId: string | null;
  allowed: boolean;
  denialReason:
    | 'DAILY_REQUEST_QUOTA_EXCEEDED'
    | 'MONTHLY_REQUEST_QUOTA_EXCEEDED'
    | 'MONTHLY_TOKEN_BUDGET_EXCEEDED'
    | null;
  usedMonthlyTokens: number;
  usedDailyRequests: number;
  usedMonthlyRequests: number;
  billingPeriodUtc: string;
}

export interface SettleAiQuotaInput {
  tenantId: string;
  reservationId: string;
  requestId: string;
  actualTotalTokens: number;
}

export interface ReleaseAiQuotaInput {
  tenantId: string;
  reservationId: string;
  reason: string;
}

export interface AiRoutingDecision {
  providerId: AiProviderId;
  modelId: string;
  modelTier: AiModelTier;
  authMode: AiAuthMode;
  strategy: string;
  timeoutMs: number;
  maxRetries: number;
  temperature: number;
  responseMimeType: 'application/json' | 'text/plain';
  taskType: AiTaskType;
  requiresTenantContext: boolean;
  requiresTeacherReview: boolean;
  readOnlyAdvisory: boolean;
}

export interface AiProviderCallParams {
  modelId: string;
  systemInstruction: string;
  contents: string;
  temperature: number;
  responseMimeType: 'application/json' | 'text/plain';
  responseSchema?: unknown;
  timeoutMs: number;
  maxRetries: number;
  correlationId?: string;
  label?: string;
}

export interface AiProviderCallResult {
  rawText: string;
  modelId?: string;
  authMode?: AiAuthMode;
  usage: AiTokenUsageSummary;
  attemptCount: number;
  latencyMs: number;
  effectiveModelId?: string;
  fallbackUsed?: boolean;
}

export type AiProviderGenerateInput = AiProviderCallParams;
export type AiProviderGenerateResult = AiProviderCallResult;

export interface AiProviderAdapter {
  readonly providerId: AiProviderId;
  generate(input: AiProviderGenerateInput & Record<string, unknown>): Promise<AiProviderGenerateResult>;
  getAuthMode(): AiAuthMode;
  getCircuitStatus?(): { open: boolean; consecutiveFailures: number; resetMs: number };
  getCircuitBreakerState?(): { state: 'closed' | 'open'; consecutiveFailures: number; resetMs: number };
}

export interface AiGatewayRequestRecord {
  id: string;
  correlationId: string;
  idempotencyKey?: string;
  tenantId: string | null;
  applicationInstanceId?: string | null;
  callingApplication: AiApplicationId;
  capabilityId: AiCapabilityId;
  taskType: AiTaskType;
  actorUserId: string;
  actorRole: string;
  providerId: AiProviderId;
  modelId: string;
  routingStrategy: string;
  status: 'queued' | 'executing' | 'completed' | 'rejected' | 'failed' | 'timed_out';
  attemptCount: number;
  latencyMs: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  requestMetadata?: Record<string, unknown>;
}

export interface AiGatewayUsageRecord {
  requestId: string;
  tenantId: string | null;
  applicationInstanceId?: string | null;
  callingApplication: AiApplicationId;
  capabilityId: AiCapabilityId;
  actorUserId: string;
  providerId: AiProviderId;
  modelId: string;
  usage: AiTokenUsageSummary;
  httpStatus: number;
  billingPeriodUtc?: string;
  costBasis?: 'unavailable' | 'estimated_from_model_pricing' | 'verified_provider_billing';
  pricingVersion?: string | null;
  verifiedProviderCostUsd?: number | null;
  reservationId?: string | null;
}

export interface AiGatewayAuditEventRecord {
  correlationId: string;
  requestId?: string | null;
  tenantId: string | null;
  applicationInstanceId?: string | null;
  callingApplication: AiApplicationId;
  capabilityId: AiCapabilityId;
  actorUserId: string;
  actorRole: string;
  decision: 'allowed' | 'denied' | 'rate_limited' | 'quota_exceeded' | 'validation_failed' | 'provider_error';
  reasonCode?: string;
  details?: Record<string, unknown>;
}

export interface AiGatewayStore {
  createRequest(record: Omit<AiGatewayRequestRecord, 'id'>): Promise<string>;
  completeRequest(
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
  ): Promise<void>;
  findCompletedIdempotentRequest?(
    callingApplication: AiApplicationId,
    capabilityId: AiCapabilityId,
    idempotencyKey: string,
    tenantId: string | null
  ): Promise<AiGatewayResponseEnvelope<unknown> | null>;
  recordUsage(record: AiGatewayUsageRecord): Promise<void>;
  recordAuditEvent(event: AiGatewayAuditEventRecord): Promise<void>;
  getActiveTenantEntitlement(
    tenantId: string,
    applicationInstanceId: string,
    applicationId: AiApplicationId
  ): Promise<TenantAiEntitlementRecord | null>;
  countTenantRequestsToday(tenantId: string, applicationInstanceId?: string): Promise<number>;
  countTenantRequestsThisMonth(tenantId: string, applicationInstanceId?: string): Promise<number>;
  isCapabilityEnabled?(capabilityId: AiCapabilityId): Promise<boolean>;
  getApplicationInstance?(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<RegisteredApplicationInstanceRecord | null>;
  getPlatformProviderConfig?(): Promise<PlatformRoutingGovernanceConfig | null>;
  getSchoolAiBudgetConfig?(
    tenantId: string,
    applicationInstanceId: string
  ): Promise<SchoolAiBudgetConfigRecord | null>;
  getTenantMonthlyTokenUsage?(
    tenantId: string,
    applicationInstanceId?: string | null,
    billingPeriodUtc?: string
  ): Promise<number>;
  getTenantMonthlyCostSummary?(
    tenantId: string,
    applicationInstanceId?: string | null,
    billingPeriodUtc?: string
  ): Promise<{ estimatedCostUsd: number; verifiedProviderCostUsd: number | null }>;
  reserveQuota?(input: ReserveAiQuotaInput): Promise<AiQuotaReservationResult>;
  settleQuotaReservation?(input: SettleAiQuotaInput): Promise<void>;
  releaseQuotaReservation?(input: ReleaseAiQuotaInput): Promise<void>;
}
