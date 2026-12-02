/**
 * CS-TAME Central Traffic Policy Engine & Resource Allocation Manager.
 *
 * Responsibilities:
 *  - Hierarchical policy inheritance:
 *      platform -> tenant -> application_instance -> service -> capability
 *  - Subscription-tier allocation defaults & approved tenant/instance overrides.
 *  - Strict distinction between Logical Allocation (entitled quota) and
 *    Physical Capacity (underlying Cloud Run / PostgreSQL / AI ceiling).
 *  - Never permits a tenant allocation to exceed safe platform physical capacity.
 *  - Versioned policy updates & tenant suspension/restoration lifecycle.
 */

import { randomUUID } from 'node:crypto';
import type {
  CsTameDeploymentModel,
  CsTameEffectivePolicy,
  CsTameNoisyNeighbourThresholds,
  CsTamePhysicalCapacityBaseline,
  CsTamePolicyScope,
  CsTamePolicyStatus,
  CsTameResourceQuotas,
  CsTameTrafficDimensions,
  CsTameTrafficPolicy,
  CsTameWorkloadPriority
} from '../../packages/shared-types/src/cstame';
import type { CsTameRepository } from './repository';

export class CsTamePolicyError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_POLICY'
      | 'POLICY_NOT_FOUND'
      | 'PHYSICAL_CAPACITY_EXCEEDED'
      | 'FORBIDDEN_POLICY_SCOPE',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'CsTamePolicyError';
  }
}

export const DEFAULT_PLATFORM_ID = 'curriculum-server';

export const DEFAULT_QUOTAS_BY_TIER: Readonly<Record<string, CsTameResourceQuotas>> = {
  starter: {
    maxRequestsPerWindow: 300,
    windowMs: 60_000,
    maxConcurrentRequests: 15,
    maxConcurrentBackgroundJobs: 2,
    maxActiveSessions: 250,
    apiRequestBudgetPerDay: 50_000,
    aiRequestBudgetPerDay: 200,
    aiTokenBudgetPerMonth: 2_000_000,
    maxUploadBytesPerRequest: 10 * 1024 * 1024,
    maxDownloadBytesPerWindow: 100 * 1024 * 1024,
    dbConnectionAllocation: 2,
    dbWorkloadBudgetMsPerWindow: 15_000,
    messagingRequestsPerWindow: 60,
    storageOpsPerWindow: 120
  },
  standard: {
    maxRequestsPerWindow: 600,
    windowMs: 60_000,
    maxConcurrentRequests: 30,
    maxConcurrentBackgroundJobs: 4,
    maxActiveSessions: 1_000,
    apiRequestBudgetPerDay: 200_000,
    aiRequestBudgetPerDay: 500,
    aiTokenBudgetPerMonth: 5_000_000,
    maxUploadBytesPerRequest: 25 * 1024 * 1024,
    maxDownloadBytesPerWindow: 250 * 1024 * 1024,
    dbConnectionAllocation: 4,
    dbWorkloadBudgetMsPerWindow: 30_000,
    messagingRequestsPerWindow: 150,
    storageOpsPerWindow: 300
  },
  enterprise: {
    maxRequestsPerWindow: 2_000,
    windowMs: 60_000,
    maxConcurrentRequests: 100,
    maxConcurrentBackgroundJobs: 10,
    maxActiveSessions: 5_000,
    apiRequestBudgetPerDay: 1_000_000,
    aiRequestBudgetPerDay: 2_500,
    aiTokenBudgetPerMonth: 25_000_000,
    maxUploadBytesPerRequest: 50 * 1024 * 1024,
    maxDownloadBytesPerWindow: 1_024 * 1024 * 1024,
    dbConnectionAllocation: 8,
    dbWorkloadBudgetMsPerWindow: 60_000,
    messagingRequestsPerWindow: 500,
    storageOpsPerWindow: 1_000
  },
  platform: {
    maxRequestsPerWindow: 3_000,
    windowMs: 60_000,
    maxConcurrentRequests: 160,
    maxConcurrentBackgroundJobs: 12,
    maxActiveSessions: 500,
    apiRequestBudgetPerDay: 2_000_000,
    aiRequestBudgetPerDay: 5_000,
    aiTokenBudgetPerMonth: 50_000_000,
    maxUploadBytesPerRequest: 50 * 1024 * 1024,
    maxDownloadBytesPerWindow: 1_024 * 1024 * 1024,
    dbConnectionAllocation: 4,
    dbWorkloadBudgetMsPerWindow: 60_000,
    messagingRequestsPerWindow: 1_000,
    storageOpsPerWindow: 1_000
  }
};

export const DEFAULT_NOISY_NEIGHBOUR_THRESHOLDS: CsTameNoisyNeighbourThresholds = {
  maxErrorRatePercent: 25,
  maxLongRequestMs: 12_000,
  burstMultiplierThreshold: 3,
  autoThrottleOnAnomaly: true
};

/**
 * Default physical capacity baseline derived directly from the audited Cloud Run
 * and PostgreSQL pool manifests:
 *  - `deploy/cloud-run/curriculum-flow-service.yaml`: maxScale=50, containerConcurrency=100
 *  - `deploy/cloud-run/curriculum-server-service.yaml`: maxScale=20, containerConcurrency=80
 *  - `server/db/postgres.ts`: max=10 per replica (baseline single-pool 10; cluster-safe budget configurable)
 */
export function buildPhysicalCapacityBaseline(env: NodeJS.ProcessEnv = process.env): CsTamePhysicalCapacityBaseline {
  const flowMaxInstances = Math.max(1, Number(env.CSTAME_FLOW_MAX_INSTANCES || 50));
  const flowConcurrency = Math.max(1, Number(env.CSTAME_FLOW_CONTAINER_CONCURRENCY || 100));
  const serverMaxInstances = Math.max(1, Number(env.CSTAME_SERVER_MAX_INSTANCES || 20));
  const serverConcurrency = Math.max(1, Number(env.CSTAME_SERVER_CONTAINER_CONCURRENCY || 80));
  const dbMaxPool = Math.max(5, Number(env.CSTAME_DB_POOL_MAX_CONNECTIONS || 100));
  const reservedControlPlaneConnections = Math.max(2, Math.min(dbMaxPool - 2, Math.floor(dbMaxPool * 0.15)));
  const platformMaxConcurrentRequests = Math.max(
    10,
    Number(env.CSTAME_PLATFORM_MAX_CONCURRENCY || flowMaxInstances * flowConcurrency)
  );
  const platformMaxRequestsPerMinute = Math.max(
    60,
    Number(env.CSTAME_PLATFORM_MAX_RPM || platformMaxConcurrentRequests * 12)
  );
  return {
    platformId: DEFAULT_PLATFORM_ID,
    cloudRunMaxInstancesFlow: flowMaxInstances,
    cloudRunConcurrencyPerInstanceFlow: flowConcurrency,
    cloudRunMaxInstancesServer: serverMaxInstances,
    cloudRunConcurrencyPerInstanceServer: serverConcurrency,
    totalDbPoolConnections: dbMaxPool,
    reservedControlPlaneConnections,
    platformMaxConcurrentRequests,
    platformMaxRequestsPerMinute,
    aiProviderMaxConcurrentCalls: Math.max(5, Number(env.CSTAME_AI_MAX_CONCURRENCY || 60)),
    maxGlobalQueueDepth: Math.max(50, Number(env.CSTAME_MAX_GLOBAL_QUEUE_DEPTH || 2_000)),
    updatedAt: new Date().toISOString()
  };
}

export interface UpsertPolicyInput {
  readonly scope: CsTamePolicyScope;
  readonly platformId?: string;
  readonly tenantId?: string | null;
  readonly applicationInstanceId?: string | null;
  readonly serviceId?: string | null;
  readonly capabilityId?: string | null;
  readonly subscriptionTier?: string | null;
  readonly deploymentModel?: CsTameDeploymentModel;
  readonly status?: CsTamePolicyStatus;
  readonly defaultPriority?: CsTameWorkloadPriority;
  readonly quotas?: Partial<CsTameResourceQuotas>;
  readonly noisyNeighbour?: Partial<CsTameNoisyNeighbourThresholds>;
  readonly failClosedOnCoordinatorOutage?: boolean;
  readonly effectiveFrom?: string;
  readonly effectiveUntil?: string | null;
  readonly suspendedReason?: string | null;
  readonly actorUserId: string;
}

const VALID_SCOPES = new Set<CsTamePolicyScope>([
  'platform', 'tenant', 'application_instance', 'service', 'capability'
]);
const VALID_PRIORITIES = new Set<CsTameWorkloadPriority>([
  'critical', 'high', 'normal', 'standard', 'background', 'opportunistic'
]);

function isPolicyEffective(policy: CsTameTrafficPolicy, nowMs: number): boolean {
  if (policy.status === 'draft' || policy.status === 'retired') return false;
  const fromMs = Date.parse(policy.effectiveFrom);
  if (Number.isFinite(fromMs) && fromMs > nowMs) return false;
  if (policy.effectiveUntil) {
    const untilMs = Date.parse(policy.effectiveUntil);
    if (Number.isFinite(untilMs) && untilMs <= nowMs) return false;
  }
  return true;
}

function scopeSpecificityRank(scope: CsTamePolicyScope): number {
  switch (scope) {
    case 'platform': return 1;
    case 'tenant': return 2;
    case 'application_instance': return 3;
    case 'service': return 4;
    case 'capability': return 5;
  }
}

export class CsTamePolicyEngine {
  private physicalBaseline: CsTamePhysicalCapacityBaseline;

  constructor(
    private readonly repository: CsTameRepository,
    physicalBaseline?: CsTamePhysicalCapacityBaseline
  ) {
    this.physicalBaseline = physicalBaseline ?? buildPhysicalCapacityBaseline();
  }

  getPhysicalCapacity(): CsTamePhysicalCapacityBaseline {
    return { ...this.physicalBaseline };
  }

  updatePhysicalCapacity(patch: Partial<CsTamePhysicalCapacityBaseline>): CsTamePhysicalCapacityBaseline {
    this.physicalBaseline = {
      ...this.physicalBaseline,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    return this.getPhysicalCapacity();
  }

  validateQuotas(quotas: CsTameResourceQuotas): void {
    const positiveIntFields: Array<keyof CsTameResourceQuotas> = [
      'maxRequestsPerWindow',
      'windowMs',
      'maxConcurrentRequests',
      'maxConcurrentBackgroundJobs',
      'maxActiveSessions',
      'apiRequestBudgetPerDay',
      'aiRequestBudgetPerDay',
      'aiTokenBudgetPerMonth',
      'maxUploadBytesPerRequest',
      'maxDownloadBytesPerWindow',
      'dbConnectionAllocation',
      'dbWorkloadBudgetMsPerWindow',
      'messagingRequestsPerWindow',
      'storageOpsPerWindow'
    ];
    for (const field of positiveIntFields) {
      const value = quotas[field];
      if (!Number.isFinite(value) || value <= 0) {
        throw new CsTamePolicyError('INVALID_POLICY', `Quota field '${field}' must be a positive number.`, 400);
      }
    }
    if (quotas.windowMs < 1_000 || quotas.windowMs > 86_400_000) {
      throw new CsTamePolicyError('INVALID_POLICY', 'windowMs must be between 1,000ms and 86,400,000ms.', 400);
    }
  }

  async createOrVersionPolicy(input: UpsertPolicyInput): Promise<CsTameTrafficPolicy> {
    if (!VALID_SCOPES.has(input.scope)) {
      throw new CsTamePolicyError('INVALID_POLICY', `Unsupported policy scope '${input.scope}'.`, 400);
    }
    if (input.scope === 'tenant' && !input.tenantId) {
      throw new CsTamePolicyError('INVALID_POLICY', 'Tenant-scoped policies require tenantId.', 400);
    }
    if (input.scope === 'application_instance' && (!input.tenantId || !input.applicationInstanceId)) {
      throw new CsTamePolicyError(
        'INVALID_POLICY',
        'Application-instance policies require both tenantId and applicationInstanceId.',
        400
      );
    }
    if (input.scope === 'service' && !input.serviceId) {
      throw new CsTamePolicyError('INVALID_POLICY', 'Service-scoped policies require serviceId.', 400);
    }
    if (input.scope === 'capability' && !input.capabilityId) {
      throw new CsTamePolicyError('INVALID_POLICY', 'Capability-scoped policies require capabilityId.', 400);
    }
    if (input.defaultPriority && !VALID_PRIORITIES.has(input.defaultPriority)) {
      throw new CsTamePolicyError('INVALID_POLICY', `Unsupported priority '${input.defaultPriority}'.`, 400);
    }

    const platformId = input.platformId || DEFAULT_PLATFORM_ID;
    const tierDefaults = DEFAULT_QUOTAS_BY_TIER[(input.subscriptionTier || 'standard').toLowerCase()]
      ?? DEFAULT_QUOTAS_BY_TIER.standard;

    const existingAll = await this.repository.listPolicies({ scope: input.scope });
    const matchingExisting = existingAll.filter(
      p =>
        p.platformId === platformId &&
        (p.tenantId ?? null) === (input.tenantId ?? null) &&
        (p.applicationInstanceId ?? null) === (input.applicationInstanceId ?? null) &&
        (p.serviceId ?? null) === (input.serviceId ?? null) &&
        (p.capabilityId ?? null) === (input.capabilityId ?? null)
    );
    const highestVersion = matchingExisting.reduce((max, p) => Math.max(max, p.version), 0);
    const previousLatest = matchingExisting[0];

    const quotas: CsTameResourceQuotas = {
      ...(previousLatest?.quotas ?? tierDefaults),
      ...(input.quotas ?? {})
    };
    this.validateQuotas(quotas);

    const noisyNeighbour: CsTameNoisyNeighbourThresholds = {
      ...(previousLatest?.noisyNeighbour ?? DEFAULT_NOISY_NEIGHBOUR_THRESHOLDS),
      ...(input.noisyNeighbour ?? {})
    };

    const nowIso = new Date().toISOString();
    const policy: CsTameTrafficPolicy = {
      policyId: randomUUID(),
      version: highestVersion + 1,
      scope: input.scope,
      platformId,
      tenantId: input.tenantId ?? null,
      applicationInstanceId: input.applicationInstanceId ?? null,
      serviceId: input.serviceId ?? null,
      capabilityId: input.capabilityId ?? null,
      subscriptionTier: input.subscriptionTier ?? previousLatest?.subscriptionTier ?? 'standard',
      deploymentModel: input.deploymentModel ?? previousLatest?.deploymentModel ?? 'shared_multitenant',
      status: input.status ?? 'active',
      defaultPriority: input.defaultPriority ?? previousLatest?.defaultPriority ?? 'normal',
      quotas,
      noisyNeighbour,
      failClosedOnCoordinatorOutage:
        input.failClosedOnCoordinatorOutage ?? previousLatest?.failClosedOnCoordinatorOutage ?? true,
      effectiveFrom: input.effectiveFrom ?? nowIso,
      effectiveUntil: input.effectiveUntil ?? null,
      suspendedReason: input.suspendedReason ?? null,
      createdBy: input.actorUserId,
      updatedBy: input.actorUserId,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    // Retire superseded active policy version of identical exact tuple so inheritance is deterministic
    for (const prev of matchingExisting) {
      if (prev.status === 'active') {
        await this.repository.savePolicy({
          ...prev,
          status: 'retired',
          updatedBy: input.actorUserId,
          updatedAt: nowIso
        });
      }
    }

    return this.repository.savePolicy(policy);
  }

  async suspendTenant(tenantId: string, reason: string, actorUserId: string): Promise<CsTameTrafficPolicy> {
    if (!tenantId.trim() || !reason.trim()) {
      throw new CsTamePolicyError('INVALID_POLICY', 'tenantId and suspension reason are required.', 400);
    }
    return this.createOrVersionPolicy({
      scope: 'tenant',
      tenantId: tenantId.trim(),
      status: 'suspended',
      suspendedReason: reason.trim(),
      actorUserId
    });
  }

  async restoreTenant(tenantId: string, actorUserId: string): Promise<CsTameTrafficPolicy> {
    if (!tenantId.trim()) {
      throw new CsTamePolicyError('INVALID_POLICY', 'tenantId is required.', 400);
    }
    return this.createOrVersionPolicy({
      scope: 'tenant',
      tenantId: tenantId.trim(),
      status: 'active',
      suspendedReason: null,
      actorUserId
    });
  }

  /**
   * Resolves the effective policy for a 5-dimension traffic identity by merging:
   *   platform defaults -> platform policy -> tenant policy -> application_instance policy -> service policy -> capability policy
   * And caps the logical allocation against current physical infrastructure capacity.
   */
  async resolveEffectivePolicy(
    dimensions: CsTameTrafficDimensions,
    options: {
      nowMs?: number;
      requestedPriority?: CsTameWorkloadPriority;
      deploymentModel?: CsTameDeploymentModel;
    } = {}
  ): Promise<CsTameEffectivePolicy> {
    const nowMs = options.nowMs ?? Date.now();
    const allPolicies = await this.repository.listPolicies();
    const isControlPlane = dimensions.tenantId === 'platform-control-plane';

    const matching = allPolicies
      .filter(p => isPolicyEffective(p, nowMs))
      .filter(p => p.platformId === dimensions.platformId || p.platformId === DEFAULT_PLATFORM_ID)
      .filter(p => {
        if (p.tenantId && p.tenantId !== dimensions.tenantId) return false;
        if (p.applicationInstanceId && p.applicationInstanceId !== dimensions.applicationInstanceId) return false;
        if (p.serviceId && p.serviceId !== dimensions.serviceId) return false;
        if (p.capabilityId && p.capabilityId !== dimensions.capabilityId) return false;
        return true;
      })
      .sort((a, b) => {
        const rankDiff = scopeSpecificityRank(a.scope) - scopeSpecificityRank(b.scope);
        if (rankDiff !== 0) return rankDiff;
        return a.version - b.version;
      });

    const baseQuotas: CsTameResourceQuotas = isControlPlane
      ? { ...DEFAULT_QUOTAS_BY_TIER.platform }
      : { ...DEFAULT_QUOTAS_BY_TIER.standard };

    let mergedQuotas: CsTameResourceQuotas = baseQuotas;
    let mergedNoisy: CsTameNoisyNeighbourThresholds = { ...DEFAULT_NOISY_NEIGHBOUR_THRESHOLDS };
    let status: CsTamePolicyStatus = 'active';
    let suspendedReason: string | null = null;
    let priority: CsTameWorkloadPriority = isControlPlane ? 'critical' : 'normal';
    let deploymentModel: CsTameDeploymentModel =
      options.deploymentModel ?? (isControlPlane ? 'central_control_plane' : 'shared_multitenant');
    let failClosed = true;
    let resolvedVersion = 1;
    const resolvedPolicyIds: string[] = [];

    for (const p of matching) {
      resolvedPolicyIds.push(p.policyId);
      resolvedVersion = Math.max(resolvedVersion, p.version);
      mergedQuotas = { ...mergedQuotas, ...p.quotas };
      mergedNoisy = { ...mergedNoisy, ...p.noisyNeighbour };
      priority = p.defaultPriority;
      deploymentModel = p.deploymentModel;
      failClosed = p.failClosedOnCoordinatorOutage;
      if (p.status === 'suspended') {
        status = 'suspended';
        suspendedReason = p.suspendedReason || 'Suspended by central traffic governance policy.';
      } else if (p.status === 'active' && p.scope === 'tenant') {
        // Explicit active newer tenant policy clears prior suspension
        status = 'active';
        suspendedReason = null;
      }
    }

    if (options.requestedPriority) {
      priority = options.requestedPriority;
    }

    // Physical capacity safety cap: a tenant must never receive more effective
    // allocation than the underlying platform infrastructure can safely support.
    const availableTenantDbConnections = Math.max(
      1,
      this.physicalBaseline.totalDbPoolConnections - this.physicalBaseline.reservedControlPlaneConnections
    );
    const maxSafeTenantConcurrency = isControlPlane
      ? this.physicalBaseline.platformMaxConcurrentRequests
      : Math.max(1, Math.floor(this.physicalBaseline.platformMaxConcurrentRequests * 0.6));
    const maxSafeTenantRpm = isControlPlane
      ? this.physicalBaseline.platformMaxRequestsPerMinute
      : Math.max(10, Math.floor(this.physicalBaseline.platformMaxRequestsPerMinute * 0.6));
    const maxSafeAiConcurrency = this.physicalBaseline.aiProviderMaxConcurrentCalls;

    const effectiveMaxConcurrency =
      dimensions.serviceId === 'ai-gateway'
        ? Math.min(mergedQuotas.maxConcurrentRequests, maxSafeTenantConcurrency, maxSafeAiConcurrency)
        : Math.min(mergedQuotas.maxConcurrentRequests, maxSafeTenantConcurrency);

    const effectiveQuotas: CsTameResourceQuotas = {
      ...mergedQuotas,
      maxRequestsPerWindow: Math.min(mergedQuotas.maxRequestsPerWindow, maxSafeTenantRpm),
      maxConcurrentRequests: effectiveMaxConcurrency,
      dbConnectionAllocation: Math.min(
        mergedQuotas.dbConnectionAllocation,
        isControlPlane ? this.physicalBaseline.reservedControlPlaneConnections : availableTenantDbConnections
      )
    };

    const physicalCapacityCapped =
      effectiveQuotas.maxRequestsPerWindow < mergedQuotas.maxRequestsPerWindow ||
      effectiveQuotas.maxConcurrentRequests < mergedQuotas.maxConcurrentRequests ||
      effectiveQuotas.dbConnectionAllocation < mergedQuotas.dbConnectionAllocation;

    return {
      resolvedPolicyIds,
      resolvedVersion,
      dimensions,
      deploymentModel,
      status,
      suspendedReason,
      priority,
      logicalQuotas: mergedQuotas,
      effectiveQuotas,
      physicalCapacityCapped,
      noisyNeighbour: mergedNoisy,
      failClosedOnCoordinatorOutage: failClosed
    };
  }
}
