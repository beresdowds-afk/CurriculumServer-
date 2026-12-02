/**
 * CS-TAME (Curriculum Server Traffic Allocation, Management and Enforcement Engine)
 * Canonical Shared Type Contracts.
 *
 * Architectural boundary:
 *  - CS-TAME is the single authoritative central runtime traffic-governance engine.
 *  - CS-TAME consumes verified tenant identities, application-instance registrations,
 *    entitlements, and placement metadata from existing platform services.
 *  - CS-TAME NEVER creates tenants, mutates ownership, or mutates GCP infrastructure;
 *    infrastructure expansion recommendations are handed off to CS-IIME.
 */

export type CsTameWorkloadPriority =
  | 'critical'      // Authentication, security enforcement, essential control-plane ops
  | 'high'          // Examination submissions, attendance ingestion, financial transactions
  | 'normal'        // Student, teacher, and school administrative application requests
  | 'standard'      // Routine reporting and academic operations
  | 'background'    // Bulk exports, analytics, scheduled reports, non-urgent jobs
  | 'opportunistic'; // AI-intensive or non-urgent background workloads

export const CS_TAME_PRIORITY_WEIGHTS: Readonly<Record<CsTameWorkloadPriority, number>> = {
  critical: 100,
  high: 75,
  normal: 50,
  standard: 35,
  background: 20,
  opportunistic: 10
};

export type CsTamePolicyScope =
  | 'platform'
  | 'tenant'
  | 'application_instance'
  | 'service'
  | 'capability';

export type CsTamePolicyStatus = 'draft' | 'active' | 'suspended' | 'retired';

export type CsTameDeploymentModel =
  | 'shared_multitenant'
  | 'dedicated_cloud_run_shared_project'
  | 'hybrid'
  | 'dedicated_gcp_project'
  | 'central_control_plane';

export type CsTameCoordinatorBackendKind = 'redis' | 'postgresql' | 'memory_dev_only';

export type CsTameOverloadCondition =
  | 'TENANT_QUOTA_EXHAUSTED'
  | 'TENANT_CONCURRENCY_EXHAUSTED'
  | 'TENANT_SUSPENDED'
  | 'TENANT_DB_BUDGET_EXHAUSTED'
  | 'TENANT_AI_BUDGET_EXHAUSTED'
  | 'TENANT_PAYLOAD_LIMIT_EXCEEDED'
  | 'APPLICATION_INSTANCE_OVERLOAD'
  | 'SHARED_SERVICE_OVERLOAD'
  | 'PLATFORM_RESOURCE_EXHAUSTED'
  | 'DISTRIBUTED_LIMITER_UNAVAILABLE'
  | 'DATABASE_UNAVAILABLE'
  | 'AI_PROVIDER_UNAVAILABLE';

export type CsTameTrafficEventType =
  | 'rate_limit_exceeded'
  | 'concurrency_limit_exceeded'
  | 'noisy_neighbour_detected'
  | 'resource_saturation'
  | 'routing_rejected'
  | 'overload_shed'
  | 'policy_created'
  | 'policy_updated'
  | 'tenant_suspended'
  | 'tenant_restored'
  | 'coordinator_degraded'
  | 'forged_header_rejected'
  | 'cross_tenant_attempt_blocked'
  | 'job_backpressure_rejected'
  | 'job_dead_lettered';

/**
 * Mandatory 5-dimension enforcement identity key:
 * `platform_id + tenant_id + application_instance_id + service_id + capability_id`
 */
export interface CsTameTrafficDimensions {
  readonly platformId: string;
  readonly tenantId: string; // UUID or 'platform-control-plane'
  readonly applicationInstanceId: string; // UUID or 'global'
  readonly serviceId: string; // e.g. 'curriculum-flow', 'ai-gateway', 'shared-services', 'billing-payments'
  readonly capabilityId: string; // e.g. 'EXAMINATION_GENERATION', 'http.api', 'background.export'
}

export interface CsTameResourceQuotas {
  readonly maxRequestsPerWindow: number;
  readonly windowMs: number;
  readonly maxConcurrentRequests: number;
  readonly maxConcurrentBackgroundJobs: number;
  readonly maxActiveSessions: number;
  readonly apiRequestBudgetPerDay: number;
  readonly aiRequestBudgetPerDay: number;
  readonly aiTokenBudgetPerMonth: number;
  readonly maxUploadBytesPerRequest: number;
  readonly maxDownloadBytesPerWindow: number;
  readonly dbConnectionAllocation: number;
  readonly dbWorkloadBudgetMsPerWindow: number;
  readonly messagingRequestsPerWindow: number;
  readonly storageOpsPerWindow: number;
}

export interface CsTameNoisyNeighbourThresholds {
  readonly maxErrorRatePercent: number;
  readonly maxLongRequestMs: number;
  readonly burstMultiplierThreshold: number;
  readonly autoThrottleOnAnomaly: boolean;
}

export interface CsTameTrafficPolicy {
  readonly policyId: string;
  readonly version: number;
  readonly scope: CsTamePolicyScope;
  readonly platformId: string;
  readonly tenantId: string | null;
  readonly applicationInstanceId: string | null;
  readonly serviceId: string | null;
  readonly capabilityId: string | null;
  readonly subscriptionTier: string | null;
  readonly deploymentModel: CsTameDeploymentModel;
  readonly status: CsTamePolicyStatus;
  readonly defaultPriority: CsTameWorkloadPriority;
  readonly quotas: CsTameResourceQuotas;
  readonly noisyNeighbour: CsTameNoisyNeighbourThresholds;
  readonly failClosedOnCoordinatorOutage: boolean;
  readonly effectiveFrom: string;
  readonly effectiveUntil: string | null;
  readonly suspendedReason: string | null;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsTameEffectivePolicy {
  readonly resolvedPolicyIds: readonly string[];
  readonly resolvedVersion: number;
  readonly dimensions: CsTameTrafficDimensions;
  readonly deploymentModel: CsTameDeploymentModel;
  readonly status: CsTamePolicyStatus;
  readonly suspendedReason: string | null;
  readonly priority: CsTameWorkloadPriority;
  readonly logicalQuotas: CsTameResourceQuotas;
  readonly effectiveQuotas: CsTameResourceQuotas; // capped by physical infrastructure capacity
  readonly physicalCapacityCapped: boolean;
  readonly noisyNeighbour: CsTameNoisyNeighbourThresholds;
  readonly failClosedOnCoordinatorOutage: boolean;
}

export interface CsTamePhysicalCapacityBaseline {
  readonly platformId: string;
  readonly cloudRunMaxInstancesFlow: number;
  readonly cloudRunConcurrencyPerInstanceFlow: number;
  readonly cloudRunMaxInstancesServer: number;
  readonly cloudRunConcurrencyPerInstanceServer: number;
  readonly totalDbPoolConnections: number;
  readonly reservedControlPlaneConnections: number;
  readonly platformMaxConcurrentRequests: number;
  readonly platformMaxRequestsPerMinute: number;
  readonly aiProviderMaxConcurrentCalls: number;
  readonly maxGlobalQueueDepth: number;
  readonly updatedAt: string;
}

export interface CsTameEvaluationRequest {
  readonly dimensions: CsTameTrafficDimensions;
  readonly priority?: CsTameWorkloadPriority;
  readonly securityCritical?: boolean;
  readonly idempotencyKey?: string;
  readonly requestBytes?: number;
  readonly dbConnectionsRequested?: number;
  readonly aiTokensEstimated?: number;
  readonly correlationId: string;
  readonly replicaId?: string;
  readonly deploymentModel?: CsTameDeploymentModel;
  readonly actorUserId?: string;
  readonly actorRole?: string;
  readonly endpoint?: string;
}

export interface CsTameEvaluationDecision {
  readonly allowed: boolean;
  readonly httpStatus: 200 | 403 | 413 | 429 | 503;
  readonly condition?: CsTameOverloadCondition;
  readonly reason: string;
  readonly enforcementKey: string;
  readonly correlationId: string;
  readonly priority: CsTameWorkloadPriority;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAtEpochSeconds: number;
  readonly retryAfterSeconds?: number;
  readonly activeConcurrency: number;
  readonly maxConcurrency: number;
  readonly leaseId?: string;
  readonly coordinatorBackend: CsTameCoordinatorBackendKind;
  readonly degradedMode: boolean;
  readonly noisyNeighbourFlagged: boolean;
  readonly effectivePolicy: CsTameEffectivePolicy;
}

export interface CsTameCoordinatorHealth {
  readonly backend: CsTameCoordinatorBackendKind;
  readonly reachable: boolean;
  readonly latencyMs: number;
  readonly circuitState: 'closed' | 'open' | 'half_open';
  readonly consecutiveFailures: number;
  readonly lastCheckedAt: string;
  readonly error?: string;
}

export interface CsTameTrafficEvent {
  readonly eventId: string;
  readonly eventType: CsTameTrafficEventType;
  readonly severity: 'info' | 'warning' | 'critical';
  readonly platformId: string;
  readonly tenantId: string | null;
  readonly applicationInstanceId: string | null;
  readonly serviceId: string;
  readonly capabilityId: string | null;
  readonly enforcementKey: string;
  readonly condition: CsTameOverloadCondition | null;
  readonly correlationId: string;
  readonly actorUserId: string | null;
  readonly details: Record<string, unknown>;
  readonly createdAt: string;
}

export interface CsTameConsumptionRecord {
  readonly recordId: string;
  readonly windowStart: string;
  readonly windowMs: number;
  readonly platformId: string;
  readonly tenantId: string;
  readonly applicationInstanceId: string;
  readonly serviceId: string;
  readonly capabilityId: string;
  readonly requestCount: number;
  readonly rejectedCount: number;
  readonly deferredCount: number;
  readonly errorCount: number;
  readonly peakConcurrency: number;
  readonly avgLatencyMs: number;
  readonly p95LatencyMs: number;
  readonly p99LatencyMs: number;
  readonly bytesUploaded: number;
  readonly bytesDownloaded: number;
  readonly aiTokensConsumed: number;
  readonly queueJobsExecuted: number;
  readonly dbConnectionsPeak: number;
  readonly updatedAt: string;
}

export interface CsTameRouteRegistryEntry {
  readonly hostname: string;
  readonly routeType: 'canonical_server' | 'canonical_flow' | 'tenant_subdomain' | 'custom_domain';
  readonly tenantId: string | null;
  readonly applicationInstanceId: string | null;
  readonly deploymentModel: CsTameDeploymentModel;
  readonly targetApplication: 'curriculum_server' | 'curriculum_flow' | 'school_instance';
  readonly targetServiceName: string;
  readonly targetServiceUrl: string;
  readonly domainVerified: boolean;
  readonly tlsVerified: boolean;
  readonly instanceActive: boolean;
  readonly tenantSuspended: boolean;
}

export interface CsTameRouteResolutionDecision {
  readonly allowed: boolean;
  readonly httpStatus: 200 | 400 | 403 | 404 | 503;
  readonly normalizedHostname: string;
  readonly correlationId: string;
  readonly reasonCode:
    | 'ROUTED'
    | 'INVALID_HOSTNAME'
    | 'UNKNOWN_DOMAIN'
    | 'DOMAIN_UNVERIFIED'
    | 'TLS_UNVERIFIED'
    | 'INSTANCE_INACTIVE'
    | 'TENANT_SUSPENDED'
    | 'TENANT_HEADER_MISMATCH'
    | 'TRAFFIC_POLICY_REJECTED';
  readonly message: string;
  readonly entry?: CsTameRouteRegistryEntry;
  readonly effectivePolicy?: CsTameEffectivePolicy;
}

export type CsTameBackgroundJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'retrying'
  | 'cancelled'
  | 'dead_lettered';

export interface CsTameBackgroundJob {
  readonly jobId: string;
  readonly tenantId: string;
  readonly applicationInstanceId: string;
  readonly serviceId: string;
  readonly capabilityId: string;
  readonly jobType: string;
  readonly priority: CsTameWorkloadPriority;
  readonly status: CsTameBackgroundJobStatus;
  readonly payload: Record<string, unknown>;
  readonly idempotencyKey: string | null;
  readonly correlationId: string;
  readonly attempts: number;
  readonly maxRetries: number;
  readonly timeoutMs: number;
  readonly nextRunAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly lastError: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CsTameCapacityRecommendation {
  readonly recommendationId: string;
  readonly targetEngine: 'CS_IIME';
  readonly scope: 'platform' | 'tenant' | 'application_instance';
  readonly tenantId: string | null;
  readonly applicationInstanceId: string | null;
  readonly serviceName: string;
  readonly severity: 'advisory' | 'warning' | 'critical';
  readonly category:
    | 'shared_flow_scale_out'
    | 'dedicated_instance_migration'
    | 'db_connection_pool_expansion'
    | 'redis_coordinator_provisioning'
    | 'ai_quota_rebalancing'
    | 'noisy_neighbour_isolation';
  readonly title: string;
  readonly rationale: string;
  readonly observedUtilizationPercent: number;
  readonly projectedUtilizationPercent: number;
  readonly requiresHumanApproval: boolean;
  readonly createdAt: string;
}

export interface CsTameForecastReport {
  readonly generatedAt: string;
  readonly horizonHours: number;
  readonly platformProjectedRpm: number;
  readonly platformCapacityCeilingRpm: number;
  readonly projectedSaturationPercent: number;
  readonly peakHoursUtc: readonly number[];
  readonly examPeriodSurgeFactor: number;
  readonly anomaliesDetected: readonly {
    tenantId: string;
    metric: string;
    observedValue: number;
    baselineValue: number;
    ratio: number;
    message: string;
  }[];
  readonly recommendations: readonly CsTameCapacityRecommendation[];
}

export interface CsTameTenantTrafficSummary {
  readonly tenantId: string;
  readonly deploymentModel: CsTameDeploymentModel;
  readonly status: CsTamePolicyStatus;
  readonly suspendedReason: string | null;
  readonly currentAllocation: CsTameResourceQuotas;
  readonly observedRequestsInWindow: number;
  readonly remainingRequestsInWindow: number;
  readonly activeConcurrency: number;
  readonly maxConcurrency: number;
  readonly activeBackgroundJobs: number;
  readonly queuedBackgroundJobs: number;
  readonly rateLimitEventsCount: number;
  readonly noisyNeighbourEventsCount: number;
  readonly errorRatePercent: number;
  readonly latencyMs: { p50: number; p95: number; p99: number };
  readonly aiTokensConsumed: number;
  readonly dbConnectionsActive: number;
  readonly capacityWarnings: readonly string[];
  readonly timestamp: string;
}

export interface CsTamePlatformTrafficOverview {
  readonly platformId: string;
  readonly status: 'healthy' | 'elevated' | 'degraded' | 'overload_protection_active';
  readonly coordinator: CsTameCoordinatorHealth;
  readonly activeTenantsCount: number;
  readonly suspendedTenantsCount: number;
  readonly activeInstancesCount: number;
  readonly dedicatedInstancesCount: number;
  readonly totalRequestsObserved: number;
  readonly totalRejectedRequests: number;
  readonly platformActiveConcurrency: number;
  readonly platformMaxConcurrency: number;
  readonly dbPoolUtilizationPercent: number;
  readonly cloudRunCapacityUtilizationPercent: number;
  readonly queueDepth: number;
  readonly deadLetterQueueCount: number;
  readonly overallErrorRatePercent: number;
  readonly latencyMs: { p50: number; p95: number; p99: number };
  readonly activeRecommendationsCount: number;
  readonly timestamp: string;
}

/**
 * Formats the authoritative 5-dimension enforcement key:
 * `platform_id:tenant_id:application_instance_id:service_id:capability_id`
 */
export function buildCsTameEnforcementKey(dimensions: CsTameTrafficDimensions): string {
  const sanitize = (value: string, fallback: string): string => {
    const clean = String(value || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_');
    return clean || fallback;
  };
  return [
    sanitize(dimensions.platformId, 'curriculum-server'),
    sanitize(dimensions.tenantId, 'platform-control-plane'),
    sanitize(dimensions.applicationInstanceId, 'global'),
    sanitize(dimensions.serviceId, 'unified-backend'),
    sanitize(dimensions.capabilityId, 'default')
  ].join(':');
}
