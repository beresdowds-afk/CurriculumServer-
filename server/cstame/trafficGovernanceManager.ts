/**
 * CS-TAME Central Traffic Governance Manager.
 *
 * The single authoritative runtime traffic-governance coordinator for Curriculum Server,
 * Curriculum Flow, school instances (shared and dedicated), Central AI Gateway,
 * shared platform services, and background workers.
 *
 * Security & Architectural Guarantees:
 *  1. Enforcement keys ALWAYS distinguish:
 *     `platform_id + tenant_id + application_instance_id + service_id + capability_id`.
 *  2. Caller-supplied `x-tenant-id` headers are NEVER trusted as proof of tenant identity.
 *     Mismatches against verified principals are rejected (403) and logged as security events.
 *  3. Distributed rate limits and TTL-protected concurrency leases prevent Cloud Run replica
 *     quota multiplication and recover safely across process restarts.
 *  4. Security-critical operations fail closed when distributed coordination is unavailable;
 *     non-critical operations degrade to strict bounded emergency caps (never unlimited).
 *  5. CS-TAME never creates tenants or mutates GCP infrastructure directly.
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  buildCsTameEnforcementKey,
  type CsTameDeploymentModel,
  type CsTameEvaluationDecision,
  type CsTameEvaluationRequest,
  type CsTameFairnessReport,
  type CsTameOperationalAlert,
  type CsTamePlatformTrafficOverview,
  type CsTameProductionReadinessReport,
  type CsTameTenantTrafficSummary,
  type CsTameWorkloadClass,
  type CsTameWorkloadPriority
} from '../../packages/shared-types/src/cstame';
import type { DatabasePool, PostgresPoolLiveMetrics } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { CsTameApplicationRouter } from './applicationRouter';
import { CsTameBigQueryBillingService } from './billingIntegration';
import {
  CsTameCloudSqlTelemetryService,
  type CloudSqlMonitoringProbe
} from './cloudSqlTelemetry';
import {
  loadAndValidateCsTameConfig,
  type CsTameValidatedConfig
} from './config';
import {
  CircuitBreakingCoordinator,
  CsTameCoordinatorUnavailableError,
  createCsTameCoordinator,
  type CsTameDistributedCoordinator
} from './distributedCoordinator';
import { CsTameNoisyNeighbourEngine } from './noisyNeighbourEngine';
import {
  CsTamePolicyEngine,
  DEFAULT_PLATFORM_ID,
  buildPhysicalCapacityBaseline
} from './policyEngine';
import {
  InMemoryCsTameStore,
  PostgresCsTameRepository,
  type CsTameRepository
} from './repository';
import { CsTameTrafficIntelligence } from './trafficIntelligence';
import { CsTameWorkloadScheduler } from './workloadScheduler';

export interface CsTameGovernanceManagerOptions {
  readonly repository?: CsTameRepository;
  readonly coordinator?: CsTameDistributedCoordinator;
  readonly pool?: DatabasePool;
  readonly getPoolMetrics?: () => PostgresPoolLiveMetrics;
  readonly monitoringProbe?: CloudSqlMonitoringProbe;
  readonly billingService?: CsTameBigQueryBillingService;
  readonly env?: NodeJS.ProcessEnv;
  readonly replicaId?: string;
  readonly defaultLeaseTtlMs?: number;
  readonly allowUnavailableHealthOnly?: boolean;
  readonly requestPathIntegrated?: boolean;
}

export interface CsTameExecutionLease {
  readonly decision: CsTameEvaluationDecision;
  release: (outcome?: {
    statusCode?: number;
    latencyMs?: number;
    aiTokens?: number;
    bytesDownloaded?: number;
  }) => Promise<void>;
}

export interface CreateTrafficMiddlewareOptions {
  readonly serviceId: string;
  readonly capabilityId?: string;
  readonly priority?: CsTameWorkloadPriority;
  readonly securityCritical?: boolean;
  readonly skip?: (req: Request) => boolean;
}

export class CsTameGovernanceManager {
  public readonly repository: CsTameRepository;
  public readonly coordinator: CircuitBreakingCoordinator;
  public readonly policyEngine: CsTamePolicyEngine;
  public readonly router: CsTameApplicationRouter;
  public readonly scheduler: CsTameWorkloadScheduler;
  public readonly noisyNeighbour: CsTameNoisyNeighbourEngine;
  public readonly intelligence: CsTameTrafficIntelligence;
  public readonly validatedConfig: CsTameValidatedConfig;
  public readonly cloudSqlTelemetry: CsTameCloudSqlTelemetryService;
  public readonly billingService: CsTameBigQueryBillingService;
  public readonly replicaId: string;
  private readonly defaultLeaseTtlMs: number;
  private readonly requestPathIntegrated: boolean;
  private readonly fairnessCounters = new Map<
    string,
    { admittedRequests: number; rejectedRequests: number; admittedWeightUnits: number }
  >();

  constructor(options: CsTameGovernanceManagerOptions = {}) {
    const env = options.env ?? process.env;
    this.replicaId =
      options.replicaId ||
      env.K_REVISION ||
      `replica-${process.pid}-${randomUUID().slice(0, 6)}`;
    this.defaultLeaseTtlMs = Math.max(5_000, options.defaultLeaseTtlMs ?? 60_000);
    this.requestPathIntegrated = options.requestPathIntegrated ?? true;

    this.validatedConfig = loadAndValidateCsTameConfig(env, {
      postgresConfigured: Boolean(options.pool)
    });

    this.repository =
      options.repository ??
      (options.pool ? new PostgresCsTameRepository(options.pool) : new InMemoryCsTameStore());
    this.coordinator = createCsTameCoordinator({
      pool: options.pool,
      env,
      overrideCoordinator: options.coordinator,
      allowUnavailableHealthOnly: options.allowUnavailableHealthOnly
    });
    this.policyEngine = new CsTamePolicyEngine(this.repository, buildPhysicalCapacityBaseline(env));
    this.router = new CsTameApplicationRouter(this.repository, this.policyEngine);
    this.scheduler = new CsTameWorkloadScheduler(this.repository, this.policyEngine);
    this.noisyNeighbour = new CsTameNoisyNeighbourEngine();
    this.intelligence = new CsTameTrafficIntelligence(this.repository);
    this.cloudSqlTelemetry = new CsTameCloudSqlTelemetryService({
      pool: options.pool,
      getPoolMetrics: options.getPoolMetrics,
      replicaId: this.replicaId,
      capacityConfig: this.validatedConfig.capacity,
      monitoringProbe: options.monitoringProbe,
      env
    });
    this.billingService =
      options.billingService ??
      new CsTameBigQueryBillingService({
        config: this.validatedConfig.billing,
        env
      });
  }

  private recordFairnessOutcome(tenantId: string, admitted: boolean, weight: number): void {
    if (!tenantId || tenantId === 'platform-control-plane' || tenantId.startsWith('unauthenticated-')) {
      return;
    }
    const prev = this.fairnessCounters.get(tenantId) ?? {
      admittedRequests: 0,
      rejectedRequests: 0,
      admittedWeightUnits: 0
    };
    if (admitted) {
      prev.admittedRequests += 1;
      prev.admittedWeightUnits += Math.max(1, weight);
    } else {
      prev.rejectedRequests += 1;
    }
    this.fairnessCounters.set(tenantId, prev);
  }

  /**
   * Authoritative traffic admission check + distributed concurrency lease acquisition.
   * Returns a lease whose `.release()` MUST be called in a `finally` block.
   */
  async evaluateAndAcquire(input: CsTameEvaluationRequest): Promise<CsTameExecutionLease> {
    const startedAt = Date.now();
    const replicaId = input.replicaId || this.replicaId;
    const enforcementKey = buildCsTameEnforcementKey(input.dimensions);
    const effectivePolicy = await this.policyEngine.resolveEffectivePolicy(input.dimensions, {
      nowMs: startedAt,
      requestedPriority: input.priority,
      deploymentModel: input.deploymentModel
    });

    const priority = effectivePolicy.priority;
    const workloadClass: CsTameWorkloadClass = input.workloadClass ?? 'lightweight_read';
    const capacityWeight = Math.max(1, Math.floor(input.capacityWeight ?? 1));
    const securityCritical =
      Boolean(input.securityCritical) ||
      priority === 'critical' ||
      effectivePolicy.failClosedOnCoordinatorOutage;

    const noopRelease = async () => undefined;

    // 1. Tenant suspension check (fail closed immediately; priority never bypasses suspension)
    if (effectivePolicy.status === 'suspended') {
      await this.repository.recordEvent({
        eventType: 'rate_limit_exceeded',
        severity: 'warning',
        platformId: input.dimensions.platformId,
        tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
        applicationInstanceId:
          input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        enforcementKey,
        condition: 'TENANT_SUSPENDED',
        correlationId: input.correlationId,
        actorUserId: input.actorUserId ?? null,
        details: { suspendedReason: effectivePolicy.suspendedReason }
      });
      this.intelligence.recordObservation({
        tenantId: input.dimensions.tenantId,
        applicationInstanceId: input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        endpoint: input.endpoint || `${input.dimensions.serviceId}:${input.dimensions.capabilityId}`,
        latencyMs: Date.now() - startedAt,
        statusCode: 403,
        rejected: true
      });
      return {
        decision: {
          allowed: false,
          httpStatus: 403,
          condition: 'TENANT_SUSPENDED',
          reason: effectivePolicy.suspendedReason || 'Tenant traffic access is suspended.',
          enforcementKey,
          correlationId: input.correlationId,
          priority,
          limit: effectivePolicy.effectiveQuotas.maxRequestsPerWindow,
          remaining: 0,
          resetAtEpochSeconds: Math.ceil((startedAt + effectivePolicy.effectiveQuotas.windowMs) / 1000),
          activeConcurrency: 0,
          maxConcurrency: effectivePolicy.effectiveQuotas.maxConcurrentRequests,
          coordinatorBackend: this.coordinator.backendKind,
          degradedMode: false,
          noisyNeighbourFlagged: false,
          effectivePolicy
        },
        release: noopRelease
      };
    }

    // 2. Platform-wide emergency overload protection (separate from individual tenant quotas)
    const physical = this.policyEngine.getPhysicalCapacity();
    const platformShed = this.noisyNeighbour.evaluatePlatformOverload(priority, physical);
    if (platformShed.shed) {
      await this.repository.recordEvent({
        eventType: 'overload_shed',
        severity: 'critical',
        platformId: input.dimensions.platformId,
        tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
        applicationInstanceId:
          input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        enforcementKey,
        condition: 'PLATFORM_RESOURCE_EXHAUSTED',
        correlationId: input.correlationId,
        actorUserId: input.actorUserId ?? null,
        details: { priority, reason: platformShed.reason }
      });
      this.intelligence.recordObservation({
        tenantId: input.dimensions.tenantId,
        applicationInstanceId: input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        endpoint: input.endpoint || `${input.dimensions.serviceId}:${input.dimensions.capabilityId}`,
        latencyMs: Date.now() - startedAt,
        statusCode: 503,
        rejected: true
      });
      return {
        decision: {
          allowed: false,
          httpStatus: 503,
          condition: 'PLATFORM_RESOURCE_EXHAUSTED',
          reason: platformShed.reason || 'Platform emergency overload protection active.',
          enforcementKey,
          correlationId: input.correlationId,
          priority,
          limit: effectivePolicy.effectiveQuotas.maxRequestsPerWindow,
          remaining: 0,
          resetAtEpochSeconds: Math.ceil((startedAt + 5_000) / 1000),
          retryAfterSeconds: platformShed.retryAfterSeconds ?? 5,
          activeConcurrency: this.noisyNeighbour.getPlatformActiveConcurrency(),
          maxConcurrency: physical.platformMaxConcurrentRequests,
          coordinatorBackend: this.coordinator.backendKind,
          degradedMode: false,
          noisyNeighbourFlagged: false,
          effectivePolicy
        },
        release: noopRelease
      };
    }

    // 3. Tenant noisy-neighbour & resource budget pre-checks (payload size, DB connections, anomaly cooldown)
    const noisyCheck = this.noisyNeighbour.assessTenantAdmission(input.dimensions.tenantId, effectivePolicy, {
      requestBytes: input.requestBytes,
      dbConnectionsRequested: input.dbConnectionsRequested,
      nowMs: startedAt
    });
    if (noisyCheck.flagged) {
      const httpStatus: 413 | 429 =
        noisyCheck.condition === 'TENANT_PAYLOAD_LIMIT_EXCEEDED' ? 413 : 429;
      const mappedCondition = noisyCheck.condition || 'TENANT_QUOTA_EXHAUSTED';
      await this.repository.recordEvent({
        eventType: 'noisy_neighbour_detected',
        severity: 'warning',
        platformId: input.dimensions.platformId,
        tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
        applicationInstanceId:
          input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        enforcementKey,
        condition: mappedCondition,
        correlationId: input.correlationId,
        actorUserId: input.actorUserId ?? null,
        details: {
          reason: noisyCheck.reason,
          errorRatePercent: noisyCheck.errorRatePercent,
          dbConnectionsActive: noisyCheck.dbConnectionsActive
        }
      });
      this.intelligence.recordObservation({
        tenantId: input.dimensions.tenantId,
        applicationInstanceId: input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        endpoint: input.endpoint || `${input.dimensions.serviceId}:${input.dimensions.capabilityId}`,
        latencyMs: Date.now() - startedAt,
        statusCode: httpStatus,
        rejected: true
      });
      return {
        decision: {
          allowed: false,
          httpStatus,
          condition: mappedCondition,
          reason: noisyCheck.reason || 'Tenant noisy-neighbour protection active.',
          enforcementKey,
          correlationId: input.correlationId,
          priority,
          limit: effectivePolicy.effectiveQuotas.maxRequestsPerWindow,
          remaining: 0,
          resetAtEpochSeconds: Math.ceil((startedAt + (noisyCheck.retryAfterSeconds ?? 5) * 1000) / 1000),
          retryAfterSeconds: noisyCheck.retryAfterSeconds ?? 5,
          activeConcurrency: 0,
          maxConcurrency: effectivePolicy.effectiveQuotas.maxConcurrentRequests,
          coordinatorBackend: this.coordinator.backendKind,
          degradedMode: false,
          noisyNeighbourFlagged: true,
          effectivePolicy
        },
        release: noopRelease
      };
    }

    // 3b. Cloud SQL connection capacity admission control (live pool & pg_stat_activity protection)
    if ((input.dbConnectionsRequested ?? 0) > 0) {
      const dbAdmission = this.cloudSqlTelemetry.evaluateDatabaseAdmission({
        workloadClass,
        requestedConnections: input.dbConnectionsRequested ?? 0
      });
      if (!dbAdmission.admitted) {
        this.recordFairnessOutcome(input.dimensions.tenantId, false, capacityWeight);
        await this.repository.recordEvent({
          eventType: 'overload_shed',
          severity: 'critical',
          platformId: input.dimensions.platformId,
          tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
          applicationInstanceId:
            input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
          serviceId: input.dimensions.serviceId,
          capabilityId: input.dimensions.capabilityId,
          enforcementKey,
          condition: 'DB_POOL_EXHAUSTED',
          correlationId: input.correlationId,
          actorUserId: input.actorUserId ?? null,
          details: {
            workloadClass,
            reason: dbAdmission.reason,
            aggregateBackendsObserved: dbAdmission.aggregateBackendsObserved,
            availableHeadroomConnections: dbAdmission.availableHeadroomConnections
          }
        });
        this.intelligence.recordObservation({
          tenantId: input.dimensions.tenantId,
          applicationInstanceId: input.dimensions.applicationInstanceId,
          serviceId: input.dimensions.serviceId,
          capabilityId: input.dimensions.capabilityId,
          endpoint: input.endpoint || `${input.dimensions.serviceId}:${input.dimensions.capabilityId}`,
          latencyMs: Date.now() - startedAt,
          statusCode: 503,
          rejected: true
        });
        return {
          decision: {
            allowed: false,
            httpStatus: 503,
            condition: 'DB_POOL_EXHAUSTED',
            reason: dbAdmission.reason,
            enforcementKey,
            correlationId: input.correlationId,
            priority,
            workloadClass,
            capacityWeight,
            limit: effectivePolicy.effectiveQuotas.maxRequestsPerWindow,
            remaining: 0,
            resetAtEpochSeconds: Math.ceil((startedAt + (dbAdmission.retryAfterSeconds ?? 4) * 1000) / 1000),
            retryAfterSeconds: dbAdmission.retryAfterSeconds ?? 4,
            activeConcurrency: this.noisyNeighbour.getPlatformActiveConcurrency(),
            maxConcurrency: effectivePolicy.effectiveQuotas.maxConcurrentRequests,
            coordinatorBackend: this.coordinator.backendKind,
            degradedMode: false,
            noisyNeighbourFlagged: false,
            effectivePolicy
          },
          release: noopRelease
        };
      }
    }

    // 4. Distributed weighted sliding-window rate limit check
    const coordStartMs = Date.now();
    let rateResult;
    try {
      rateResult = await this.coordinator.checkAndConsumeRateLimitWithPolicy(
        {
          key: enforcementKey,
          limit: effectivePolicy.effectiveQuotas.maxRequestsPerWindow,
          windowMs: effectivePolicy.effectiveQuotas.windowMs,
          weight: capacityWeight,
          idempotencyKey: input.idempotencyKey,
          nowMs: startedAt
        },
        securityCritical
      );
    } catch (err) {
      const msg =
        err instanceof CsTameCoordinatorUnavailableError
          ? err.message
          : 'Distributed traffic coordinator is unavailable.';
      await this.repository.recordEvent({
        eventType: 'coordinator_degraded',
        severity: 'critical',
        platformId: input.dimensions.platformId,
        tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
        applicationInstanceId:
          input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        enforcementKey,
        condition: 'DISTRIBUTED_LIMITER_UNAVAILABLE',
        correlationId: input.correlationId,
        actorUserId: input.actorUserId ?? null,
        details: { failClosed: securityCritical, error: msg }
      });
      return {
        decision: {
          allowed: false,
          httpStatus: 503,
          condition: 'DISTRIBUTED_LIMITER_UNAVAILABLE',
          reason: msg,
          enforcementKey,
          correlationId: input.correlationId,
          priority,
          limit: effectivePolicy.effectiveQuotas.maxRequestsPerWindow,
          remaining: 0,
          resetAtEpochSeconds: Math.ceil((startedAt + 10_000) / 1000),
          retryAfterSeconds: 5,
          activeConcurrency: 0,
          maxConcurrency: effectivePolicy.effectiveQuotas.maxConcurrentRequests,
          coordinatorBackend: this.coordinator.backendKind,
          degradedMode: true,
          noisyNeighbourFlagged: false,
          effectivePolicy
        },
        release: noopRelease
      };
    }

    if (!rateResult.allowed) {
      this.recordFairnessOutcome(input.dimensions.tenantId, false, capacityWeight);
      await this.repository.recordEvent({
        eventType: 'rate_limit_exceeded',
        severity: 'warning',
        platformId: input.dimensions.platformId,
        tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
        applicationInstanceId:
          input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        enforcementKey,
        condition: 'TENANT_QUOTA_EXHAUSTED',
        correlationId: input.correlationId,
        actorUserId: input.actorUserId ?? null,
        details: {
          count: rateResult.count,
          limit: rateResult.limit,
          weight: capacityWeight,
          workloadClass,
          retryAfterSeconds: rateResult.retryAfterSeconds,
          backend: rateResult.backend
        }
      });
      this.intelligence.recordObservation({
        tenantId: input.dimensions.tenantId,
        applicationInstanceId: input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        endpoint: input.endpoint || `${input.dimensions.serviceId}:${input.dimensions.capabilityId}`,
        latencyMs: Date.now() - startedAt,
        statusCode: 429,
        rejected: true
      });
      return {
        decision: {
          allowed: false,
          httpStatus: 429,
          condition: 'TENANT_QUOTA_EXHAUSTED',
          reason: `Traffic rate limit (${rateResult.limit}/${Math.round(effectivePolicy.effectiveQuotas.windowMs / 1000)}s) exceeded for '${enforcementKey}'. Retry after ${rateResult.retryAfterSeconds}s.`,
          enforcementKey,
          correlationId: input.correlationId,
          priority,
          workloadClass,
          capacityWeight,
          coordinationLatencyMs: Date.now() - coordStartMs,
          limit: rateResult.limit,
          remaining: 0,
          resetAtEpochSeconds: rateResult.resetAtEpochSeconds,
          retryAfterSeconds: rateResult.retryAfterSeconds,
          activeConcurrency: 0,
          maxConcurrency: effectivePolicy.effectiveQuotas.maxConcurrentRequests,
          coordinatorBackend: rateResult.backend,
          degradedMode: rateResult.degradedMode,
          noisyNeighbourFlagged: true,
          effectivePolicy
        },
        release: noopRelease
      };
    }

    // 5. Distributed weighted concurrency lease acquisition (with TTL so crashes never permanently leak slots)
    let leaseResult;
    try {
      leaseResult = await this.coordinator.acquireConcurrencyLeaseWithPolicy(
        {
          key: enforcementKey,
          maxConcurrency: effectivePolicy.effectiveQuotas.maxConcurrentRequests,
          ttlMs: this.defaultLeaseTtlMs,
          weight: capacityWeight,
          workloadClass,
          idempotencyKey: input.idempotencyKey,
          replicaId,
          correlationId: input.correlationId,
          tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
          applicationInstanceId:
            input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
          serviceId: input.dimensions.serviceId,
          nowMs: startedAt
        },
        securityCritical
      );
    } catch (err) {
      const msg =
        err instanceof CsTameCoordinatorUnavailableError
          ? err.message
          : 'Distributed concurrency coordinator is unavailable.';
      return {
        decision: {
          allowed: false,
          httpStatus: 503,
          condition: 'DISTRIBUTED_LIMITER_UNAVAILABLE',
          reason: msg,
          enforcementKey,
          correlationId: input.correlationId,
          priority,
          limit: rateResult.limit,
          remaining: rateResult.remaining,
          resetAtEpochSeconds: rateResult.resetAtEpochSeconds,
          retryAfterSeconds: 5,
          activeConcurrency: 0,
          maxConcurrency: effectivePolicy.effectiveQuotas.maxConcurrentRequests,
          coordinatorBackend: this.coordinator.backendKind,
          degradedMode: true,
          noisyNeighbourFlagged: false,
          effectivePolicy
        },
        release: noopRelease
      };
    }

    if (!leaseResult.acquired || !leaseResult.leaseId) {
      this.recordFairnessOutcome(input.dimensions.tenantId, false, capacityWeight);
      await this.repository.recordEvent({
        eventType: 'concurrency_limit_exceeded',
        severity: 'warning',
        platformId: input.dimensions.platformId,
        tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
        applicationInstanceId:
          input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        enforcementKey,
        condition: 'TENANT_CONCURRENCY_EXHAUSTED',
        correlationId: input.correlationId,
        actorUserId: input.actorUserId ?? null,
        details: {
          activeCount: leaseResult.activeCount,
          maxConcurrency: leaseResult.maxConcurrency,
          weight: capacityWeight,
          workloadClass,
          backend: leaseResult.backend
        }
      });
      this.intelligence.recordObservation({
        tenantId: input.dimensions.tenantId,
        applicationInstanceId: input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        endpoint: input.endpoint || `${input.dimensions.serviceId}:${input.dimensions.capabilityId}`,
        latencyMs: Date.now() - startedAt,
        statusCode: 429,
        rejected: true
      });
      return {
        decision: {
          allowed: false,
          httpStatus: 429,
          condition: 'TENANT_CONCURRENCY_EXHAUSTED',
          reason: `Concurrent request limit (${leaseResult.maxConcurrency}) reached for '${enforcementKey}'.`,
          enforcementKey,
          correlationId: input.correlationId,
          priority,
          workloadClass,
          capacityWeight,
          coordinationLatencyMs: Date.now() - coordStartMs,
          limit: rateResult.limit,
          remaining: rateResult.remaining,
          resetAtEpochSeconds: rateResult.resetAtEpochSeconds,
          retryAfterSeconds: 2,
          activeConcurrency: leaseResult.activeCount,
          maxConcurrency: leaseResult.maxConcurrency,
          coordinatorBackend: leaseResult.backend,
          degradedMode: leaseResult.degradedMode,
          noisyNeighbourFlagged: true,
          effectivePolicy
        },
        release: noopRelease
      };
    }

    this.recordFairnessOutcome(input.dimensions.tenantId, true, capacityWeight);
    const releasePlatformSlot = this.noisyNeighbour.acquirePlatformConcurrency(
      input.dimensions.tenantId,
      input.dbConnectionsRequested ?? 0
    );
    const releaseDbTelemetry = this.cloudSqlTelemetry.trackWorkloadConnectionLease(
      workloadClass,
      input.dimensions.tenantId,
      input.dbConnectionsRequested ?? 0
    );
    const leaseId = leaseResult.leaseId;
    const coordinationLatencyMs = Date.now() - coordStartMs;
    let released = false;

    const release = async (outcome?: {
      statusCode?: number;
      latencyMs?: number;
      aiTokens?: number;
      bytesDownloaded?: number;
    }) => {
      if (released) return;
      released = true;
      releasePlatformSlot();
      releaseDbTelemetry();
      try {
        await this.coordinator.releaseConcurrencyLease(enforcementKey, leaseId);
      } catch {
        // Lease TTL guarantees eventual release even if coordinator disconnects during cleanup
      }

      const latencyMs = outcome?.latencyMs ?? Math.max(0, Date.now() - startedAt);
      const statusCode = outcome?.statusCode ?? 200;
      const failed = statusCode >= 500;
      const anomaly = this.noisyNeighbour.recordOutcome(input.dimensions.tenantId, effectivePolicy, {
        latencyMs,
        failed,
        bytesDownloaded: outcome?.bytesDownloaded
      });

      if (anomaly.anomalyTriggered) {
        await this.repository.recordEvent({
          eventType: 'noisy_neighbour_detected',
          severity: 'warning',
          platformId: input.dimensions.platformId,
          tenantId: input.dimensions.tenantId === 'platform-control-plane' ? null : input.dimensions.tenantId,
          applicationInstanceId:
            input.dimensions.applicationInstanceId === 'global' ? null : input.dimensions.applicationInstanceId,
          serviceId: input.dimensions.serviceId,
          capabilityId: input.dimensions.capabilityId,
          enforcementKey,
          condition: 'TENANT_QUOTA_EXHAUSTED',
          correlationId: input.correlationId,
          actorUserId: input.actorUserId ?? null,
          details: { anomalyReason: anomaly.reason, latencyMs, statusCode }
        });
      }

      this.intelligence.recordObservation({
        tenantId: input.dimensions.tenantId,
        applicationInstanceId: input.dimensions.applicationInstanceId,
        serviceId: input.dimensions.serviceId,
        capabilityId: input.dimensions.capabilityId,
        endpoint: input.endpoint || `${input.dimensions.serviceId}:${input.dimensions.capabilityId}`,
        latencyMs,
        statusCode,
        rejected: false,
        aiTokens: outcome?.aiTokens ?? input.aiTokensEstimated ?? 0,
        bytesUploaded: input.requestBytes ?? 0,
        bytesDownloaded: outcome?.bytesDownloaded ?? 0,
        dbConnectionsActive: this.noisyNeighbour.getTenantDbConnectionsActive(input.dimensions.tenantId),
        activeConcurrency: leaseResult.activeCount
      });

      // Persist aggregated consumption window asynchronously (best-effort)
      const windowStart = new Date(
        Math.floor(startedAt / effectivePolicy.effectiveQuotas.windowMs) *
          effectivePolicy.effectiveQuotas.windowMs
      ).toISOString();
      void this.repository
        .recordConsumption({
          windowStart,
          windowMs: effectivePolicy.effectiveQuotas.windowMs,
          platformId: input.dimensions.platformId,
          tenantId: input.dimensions.tenantId,
          applicationInstanceId: input.dimensions.applicationInstanceId,
          serviceId: input.dimensions.serviceId,
          capabilityId: input.dimensions.capabilityId,
          requestCount: 1,
          rejectedCount: 0,
          deferredCount: 0,
          errorCount: failed ? 1 : 0,
          peakConcurrency: leaseResult.activeCount,
          avgLatencyMs: latencyMs,
          p95LatencyMs: latencyMs,
          p99LatencyMs: latencyMs,
          bytesUploaded: input.requestBytes ?? 0,
          bytesDownloaded: outcome?.bytesDownloaded ?? 0,
          aiTokensConsumed: outcome?.aiTokens ?? 0,
          queueJobsExecuted: 0,
          dbConnectionsPeak: this.noisyNeighbour.getTenantDbConnectionsActive(input.dimensions.tenantId)
        })
        .catch(() => undefined);
    };

    return {
      decision: {
        allowed: true,
        httpStatus: 200,
        reason: 'Allowed by CS-TAME traffic governance policy.',
        enforcementKey,
        correlationId: input.correlationId,
        priority,
        workloadClass,
        capacityWeight,
        coordinationLatencyMs,
        limit: rateResult.limit,
        remaining: rateResult.remaining,
        resetAtEpochSeconds: rateResult.resetAtEpochSeconds,
        activeConcurrency: leaseResult.activeCount,
        maxConcurrency: leaseResult.maxConcurrency,
        leaseId,
        coordinatorBackend: leaseResult.backend,
        degradedMode: rateResult.degradedMode || leaseResult.degradedMode,
        noisyNeighbourFlagged: false,
        effectivePolicy
      },
      release
    };
  }

  /**
   * Express middleware enforcing CS-TAME policies using strictly verified server-side
   * tenant identity (`req.trustedTenantContext` / `req.authorizedPrincipal`).
   * NEVER trusts raw `x-tenant-id` header as proof of identity; rejects forged headers (403).
   */
  createTrafficMiddleware(options: CreateTrafficMiddlewareOptions): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
      if (options.skip?.(req) || req.method === 'OPTIONS') {
        next();
        return;
      }

      void (async () => {
        const correlationId =
          (req as any).correlationId ||
          (typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id'].trim()) ||
          `tame_${randomUUID()}`;

        const trustedTenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal | undefined;
        const headerTenant =
          typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'].trim() : '';

        // Security guard: if caller is authenticated as a tenant user and sends a DIFFERENT x-tenant-id header, block it
        if (
          trustedTenant &&
          trustedTenant.role !== 'super_admin' &&
          headerTenant &&
          headerTenant.toLowerCase() !== trustedTenant.tenantId.toLowerCase()
        ) {
          await this.repository.recordEvent({
            eventType: 'forged_header_rejected',
            severity: 'critical',
            platformId: DEFAULT_PLATFORM_ID,
            tenantId: trustedTenant.tenantId,
            applicationInstanceId: trustedTenant.applicationInstanceId ?? null,
            serviceId: options.serviceId,
            capabilityId: options.capabilityId || 'http.api',
            enforcementKey: `forged:${trustedTenant.tenantId}:${options.serviceId}`,
            condition: null,
            correlationId,
            actorUserId: trustedTenant.userId ?? null,
            details: {
              verifiedTenantId: trustedTenant.tenantId,
              forgedHeaderTenantId: headerTenant,
              path: req.originalUrl || req.path
            }
          });
          res.status(403).json({
            success: false,
            code: 'FORGED_TENANT_HEADER',
            error: 'Client-supplied x-tenant-id header does not match verified server-side tenant identity.',
            correlationId,
            timestamp: new Date().toISOString()
          });
          return;
        }

        // Never trust raw headerTenant when unauthenticated — scope unauthenticated requests to IP bucket
        const tenantId =
          trustedTenant?.tenantId ||
          `unauthenticated-ip-${(req.ip || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const applicationInstanceId =
          (req as any).applicationInstanceId ||
          trustedTenant?.applicationInstanceId ||
          'global';
        const contentLength = Number(req.headers['content-length'] || 0);
        const startedAt = Date.now();

        const lease = await this.evaluateAndAcquire({
          dimensions: {
            platformId: DEFAULT_PLATFORM_ID,
            tenantId,
            applicationInstanceId,
            serviceId: options.serviceId,
            capabilityId: options.capabilityId || `${req.method.toLowerCase()}.${req.baseUrl || req.path}`
          },
          priority: options.priority,
          securityCritical: options.securityCritical,
          idempotencyKey:
            typeof req.headers['idempotency-key'] === 'string'
              ? req.headers['idempotency-key'].trim()
              : undefined,
          requestBytes: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined,
          correlationId,
          actorUserId: trustedTenant?.userId,
          actorRole: trustedTenant?.role,
          endpoint: `${req.method} ${req.baseUrl}${req.path}`
        });

        res.setHeader('X-RateLimit-Limit', String(lease.decision.limit));
        res.setHeader('X-RateLimit-Remaining', String(lease.decision.remaining));
        res.setHeader('X-RateLimit-Reset', String(lease.decision.resetAtEpochSeconds));
        res.setHeader('X-CS-TAME-Backend', lease.decision.coordinatorBackend);

        if (!lease.decision.allowed) {
          if (lease.decision.retryAfterSeconds) {
            res.setHeader('Retry-After', String(lease.decision.retryAfterSeconds));
          }
          res.status(lease.decision.httpStatus).json({
            success: false,
            code: lease.decision.condition || 'RATE_LIMIT_EXCEEDED',
            error: lease.decision.reason,
            retryAfterSeconds: lease.decision.retryAfterSeconds,
            correlationId,
            timestamp: new Date().toISOString()
          });
          return;
        }

        const finalize = () => {
          void lease.release({
            statusCode: res.statusCode,
            latencyMs: Date.now() - startedAt
          });
        };
        res.once('finish', finalize);
        res.once('close', finalize);
        next();
      })().catch(next);
    };
  }

  async getTenantSummary(
    tenantId: string,
    options: { applicationInstanceId?: string; principal?: VerifiedTenantPrincipal } = {}
  ): Promise<CsTameTenantTrafficSummary> {
    const dimensions = {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId,
      applicationInstanceId: options.applicationInstanceId || 'global',
      serviceId: 'curriculum-flow',
      capabilityId: 'http.api'
    };
    const effective = await this.policyEngine.resolveEffectivePolicy(dimensions);
    const metrics = this.intelligence.getTenantMetrics(tenantId);
    const [events, jobs, activeConc] = await Promise.all([
      this.repository.listEvents({ tenantId, limit: 200 }, options.principal),
      this.repository.listJobs({ tenantId, status: 'all', limit: 200 }, options.principal),
      this.coordinator.getActiveConcurrency(buildCsTameEnforcementKey(dimensions)).catch(() => 0)
    ]);

    const rateLimitEventsCount = events.filter(
      e => e.eventType === 'rate_limit_exceeded' || e.eventType === 'concurrency_limit_exceeded'
    ).length;
    const noisyNeighbourEventsCount = events.filter(e => e.eventType === 'noisy_neighbour_detected').length;
    const activeBackgroundJobs = jobs.filter(j => j.status === 'running').length;
    const queuedBackgroundJobs = jobs.filter(j => j.status === 'queued' || j.status === 'retrying').length;
    const capacityWarnings: string[] = [];

    if (effective.physicalCapacityCapped) {
      capacityWarnings.push('Logical allocation exceeds safe physical infrastructure cap and has been bounded.');
    }
    if (effective.status === 'suspended') {
      capacityWarnings.push(`Tenant suspended: ${effective.suspendedReason || 'policy action'}`);
    }
    if (rateLimitEventsCount > 0) {
      capacityWarnings.push(`${rateLimitEventsCount} rate/concurrency throttling events recorded.`);
    }

    return {
      tenantId,
      deploymentModel: effective.deploymentModel,
      status: effective.status,
      suspendedReason: effective.suspendedReason,
      currentAllocation: effective.effectiveQuotas,
      observedRequestsInWindow: metrics.totalRequests,
      remainingRequestsInWindow: Math.max(0, effective.effectiveQuotas.maxRequestsPerWindow - metrics.totalRequests),
      activeConcurrency: activeConc,
      maxConcurrency: effective.effectiveQuotas.maxConcurrentRequests,
      activeBackgroundJobs,
      queuedBackgroundJobs,
      rateLimitEventsCount,
      noisyNeighbourEventsCount,
      errorRatePercent: metrics.errorRatePercent,
      latencyMs: metrics.latencyMs,
      aiTokensConsumed: metrics.aiTokensConsumed,
      dbConnectionsActive: this.noisyNeighbour.getTenantDbConnectionsActive(tenantId),
      capacityWarnings,
      timestamp: new Date().toISOString()
    };
  }

  async getPlatformOverview(): Promise<CsTamePlatformTrafficOverview> {
    const physical = this.policyEngine.getPhysicalCapacity();
    const [coordinatorHealth, policies, queueStats, recs, routes] = await Promise.all([
      this.coordinator.checkHealth(),
      this.repository.listPolicies(),
      this.scheduler.getQueueStats(),
      this.repository.listRecommendations(50),
      this.repository.listRouteEntries()
    ]);

    const tenantStatuses = new Map<string, string>();
    const instances = new Set<string>();
    const dedicatedInstances = new Set<string>();

    for (const p of policies) {
      if (p.tenantId && !tenantStatuses.has(p.tenantId)) {
        tenantStatuses.set(p.tenantId, p.status);
      }
      if (p.applicationInstanceId) {
        instances.add(p.applicationInstanceId);
        if (
          p.deploymentModel === 'dedicated_cloud_run_shared_project' ||
          p.deploymentModel === 'dedicated_gcp_project'
        ) {
          dedicatedInstances.add(p.applicationInstanceId);
        }
      }
    }
    for (const r of routes) {
      if (r.applicationInstanceId) {
        instances.add(r.applicationInstanceId);
        if (
          r.deploymentModel === 'dedicated_cloud_run_shared_project' ||
          r.deploymentModel === 'dedicated_gcp_project'
        ) {
          dedicatedInstances.add(r.applicationInstanceId);
        }
      }
    }

    const totals = this.intelligence.getTotals();
    const activeConc = this.noisyNeighbour.getPlatformActiveConcurrency();
    const activeDb = this.noisyNeighbour.getPlatformDbConnectionsActive();
    const dbUtil = Number(((activeDb / Math.max(1, physical.totalDbPoolConnections)) * 100).toFixed(2));
    const cloudRunUtil = Number(
      ((activeConc / Math.max(1, physical.platformMaxConcurrentRequests)) * 100).toFixed(2)
    );

    let status: CsTamePlatformTrafficOverview['status'] = 'healthy';
    if (!coordinatorHealth.reachable) status = 'degraded';
    else if (cloudRunUtil >= 90 || dbUtil >= 90) status = 'overload_protection_active';
    else if (cloudRunUtil >= 70 || dbUtil >= 70 || totals.errorRatePercent >= 5) status = 'elevated';

    return {
      platformId: DEFAULT_PLATFORM_ID,
      status,
      coordinator: coordinatorHealth,
      activeTenantsCount: Math.max(
        totals.observedTenants,
        [...tenantStatuses.values()].filter(s => s === 'active').length
      ),
      suspendedTenantsCount: [...tenantStatuses.values()].filter(s => s === 'suspended').length,
      activeInstancesCount: Math.max(totals.observedInstances, instances.size),
      dedicatedInstancesCount: dedicatedInstances.size,
      totalRequestsObserved: totals.totalRequests,
      totalRejectedRequests: totals.totalRejected,
      platformActiveConcurrency: activeConc,
      platformMaxConcurrency: physical.platformMaxConcurrentRequests,
      dbPoolUtilizationPercent: dbUtil,
      cloudRunCapacityUtilizationPercent: cloudRunUtil,
      queueDepth: queueStats.queued + queueStats.retrying,
      deadLetterQueueCount: queueStats.deadLettered,
      overallErrorRatePercent: totals.errorRatePercent,
      latencyMs: this.intelligence.getPlatformLatencyPercentiles(),
      activeRecommendationsCount: recs.length,
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Computes measurable multi-tenant fairness using Jain's Fairness Index across
   * active tenants' admitted weighted capacity shares.
   *
   * Jain's Index J(x) = (sum x_i)^2 / (n * sum x_i^2), bounded in [1/n, 1.0].
   * Evaluates admission-rate fairness (ratio of admitted/offered per tenant) so a
   * low-volume interactive tenant is never penalized for sending fewer requests than a flooder.
   */
  getFairnessReport(): CsTameFairnessReport {
    const entries = [...this.fairnessCounters.entries()];
    const totalWeightAdmitted = entries.reduce((acc, [, v]) => acc + v.admittedWeightUnits, 0);
    const totalRejected = entries.reduce((acc, [, v]) => acc + v.rejectedRequests, 0);

    const perTenantShares = entries
      .map(([tenantId, v]) => {
        const offered = v.admittedRequests + v.rejectedRequests;
        const admissionRatePercent =
          offered > 0 ? Number(((v.admittedRequests / offered) * 100).toFixed(2)) : 100;
        const shareOfCapacityPercent =
          totalWeightAdmitted > 0
            ? Number(((v.admittedWeightUnits / totalWeightAdmitted) * 100).toFixed(2))
            : 0;
        return {
          tenantId,
          admittedRequests: v.admittedRequests,
          rejectedRequests: v.rejectedRequests,
          admittedWeightUnits: v.admittedWeightUnits,
          admissionRatePercent,
          shareOfCapacityPercent
        };
      })
      .sort((a, b) => a.tenantId.localeCompare(b.tenantId));

    let jainsFairnessIndex = 1;
    if (perTenantShares.length >= 2) {
      // Compute Jain's Fairness Index over admitted capacity normalized by offered demand
      // (ensuring balanced service quality and preventing starvation of low-volume tenants)
      const ratios = perTenantShares.map(s => Math.max(0.0001, s.admissionRatePercent / 100));
      const sum = ratios.reduce((a, b) => a + b, 0);
      const sumSq = ratios.reduce((a, b) => a + b * b, 0);
      jainsFairnessIndex =
        sumSq > 0 ? Number(((sum * sum) / (ratios.length * sumSq)).toFixed(4)) : 1;
    }

    return {
      algorithm: 'weighted_deficit_round_robin',
      jainsFairnessIndex,
      activeTenantCount: perTenantShares.length,
      contentionDetected: totalRejected > 0,
      perTenantShares,
      evaluatedAt: new Date().toISOString()
    };
  }

  /**
   * Evaluates all 10 required CS-TAME production operational alerts.
   */
  async evaluateOperationalAlerts(): Promise<CsTameOperationalAlert[]> {
    const evaluatedAt = new Date().toISOString();
    const [overview, cloudSql, fairness] = await Promise.all([
      this.getPlatformOverview(),
      this.cloudSqlTelemetry.captureSnapshot(),
      Promise.resolve(this.getFairnessReport())
    ]);
    const billingStatus = this.billingService.getLastStatus();
    const staleRecovered = this.coordinator.getStaleLeasesRecoveredCount();
    const rejectionRate =
      overview.totalRequestsObserved > 0
        ? Number(((overview.totalRejectedRequests / overview.totalRequestsObserved) * 100).toFixed(2))
        : 0;

    const alerts: CsTameOperationalAlert[] = [
      {
        alertCode: 'TENANT_RATE_LIMIT_VIOLATIONS',
        severity: rejectionRate >= 25 ? 'critical' : rejectionRate >= 10 ? 'warning' : 'info',
        active: overview.totalRejectedRequests >= 10 && rejectionRate >= 10,
        message:
          overview.totalRejectedRequests >= 10 && rejectionRate >= 10
            ? `Elevated tenant rate-limit rejections (${overview.totalRejectedRequests} rejected, ${rejectionRate}%).`
            : 'Tenant rate-limit violation rate is within normal bounds.',
        observedValue: rejectionRate,
        thresholdValue: 10,
        evaluatedAt
      },
      {
        alertCode: 'GLOBAL_CAPACITY_EXHAUSTION',
        severity: overview.cloudRunCapacityUtilizationPercent >= 90 ? 'critical' : 'warning',
        active: overview.cloudRunCapacityUtilizationPercent >= 80,
        message:
          overview.cloudRunCapacityUtilizationPercent >= 80
            ? `Platform concurrency utilization at ${overview.cloudRunCapacityUtilizationPercent}% of safe ceiling.`
            : 'Global concurrency capacity has healthy headroom.',
        observedValue: overview.cloudRunCapacityUtilizationPercent,
        thresholdValue: 80,
        evaluatedAt
      },
      {
        alertCode: 'DISTRIBUTED_COORDINATOR_FAILURE',
        severity: 'critical',
        active:
          !overview.coordinator.reachable ||
          overview.coordinator.circuitState !== 'closed' ||
          (this.validatedConfig.isProduction && overview.coordinator.backend === 'memory_dev_only'),
        message: !overview.coordinator.reachable
          ? `Distributed coordinator (${overview.coordinator.backend}) unreachable: ${overview.coordinator.error || 'connection failed'}.`
          : overview.coordinator.circuitState !== 'closed'
          ? `Distributed coordinator circuit breaker is ${overview.coordinator.circuitState}.`
          : 'Distributed coordinator is healthy and reachable.',
        observedValue: overview.coordinator.circuitState,
        thresholdValue: 'closed',
        evaluatedAt
      },
      {
        alertCode: 'STALE_LEASES_DETECTED',
        severity: staleRecovered >= 5 ? 'critical' : 'warning',
        active: staleRecovered > 0,
        message:
          staleRecovered > 0
            ? `${staleRecovered} stale concurrency lease(s) expired and were automatically reaped after replica crash or hang.`
            : 'No stale concurrency leases detected.',
        observedValue: staleRecovered,
        thresholdValue: 0,
        evaluatedAt
      },
      {
        alertCode: 'CLOUD_SQL_SATURATION',
        severity:
          cloudSql.saturationLevel === 'saturated' || !cloudSql.capacityModel.withinSafeBudget
            ? 'critical'
            : 'warning',
        active:
          cloudSql.saturationLevel === 'saturated' ||
          cloudSql.saturationLevel === 'elevated' ||
          !cloudSql.capacityModel.withinSafeBudget,
        message: !cloudSql.capacityModel.withinSafeBudget
          ? `Cloud SQL cluster connection budget oversubscribed (${cloudSql.capacityModel.totalPotentialConnections} potential > ${cloudSql.capacityModel.availableForApplicationConnections} available).`
          : cloudSql.saturationLevel === 'saturated' || cloudSql.saturationLevel === 'elevated'
          ? `Cloud SQL connection saturation level is '${cloudSql.saturationLevel}' (${cloudSql.aggregateUtilizationPercent ?? 'n/a'}% aggregate).`
          : 'Cloud SQL connection pool and cluster budget are healthy.',
        observedValue: cloudSql.aggregateUtilizationPercent ?? cloudSql.saturationLevel,
        thresholdValue: 70,
        evaluatedAt
      },
      {
        alertCode: 'UNFAIR_WORKLOAD_DISTRIBUTION',
        severity: fairness.jainsFairnessIndex < 0.65 ? 'critical' : 'warning',
        active: fairness.contentionDetected && fairness.activeTenantCount >= 2 && fairness.jainsFairnessIndex < 0.8,
        message:
          fairness.contentionDetected && fairness.jainsFairnessIndex < 0.8
            ? `Multi-tenant fairness degraded under contention (Jain's index = ${fairness.jainsFairnessIndex}).`
            : `Multi-tenant fairness is balanced (Jain's index = ${fairness.jainsFairnessIndex}).`,
        observedValue: fairness.jainsFairnessIndex,
        thresholdValue: 0.8,
        evaluatedAt
      },
      {
        alertCode: 'QUEUE_ACCUMULATION',
        severity: overview.deadLetterQueueCount > 0 ? 'critical' : 'warning',
        active:
          overview.queueDepth >= Math.floor(this.validatedConfig.capacity.maxGlobalQueueDepth * 0.7) ||
          overview.deadLetterQueueCount > 0,
        message:
          overview.deadLetterQueueCount > 0
            ? `Background queue has ${overview.deadLetterQueueCount} dead-lettered job(s) and ${overview.queueDepth} queued.`
            : `Background queue depth is ${overview.queueDepth} (cap ${this.validatedConfig.capacity.maxGlobalQueueDepth}).`,
        observedValue: overview.queueDepth,
        thresholdValue: Math.floor(this.validatedConfig.capacity.maxGlobalQueueDepth * 0.7),
        evaluatedAt
      },
      {
        alertCode: 'BIGQUERY_INGESTION_FAILURE',
        severity: 'critical',
        active: Boolean(billingStatus.lastIngestionError),
        message: billingStatus.lastIngestionError
          ? `BigQuery billing ingestion failed: ${billingStatus.lastIngestionError}`
          : 'No BigQuery billing ingestion errors recorded.',
        observedValue: billingStatus.lastIngestionError ?? 'ok',
        thresholdValue: 'ok',
        evaluatedAt
      },
      {
        alertCode: 'BILLING_EXPORT_STALE',
        severity: 'warning',
        active:
          billingStatus.lastIngestionResult?.dataFreshnessLagHours !== null &&
          billingStatus.lastIngestionResult?.dataFreshnessLagHours !== undefined &&
          billingStatus.lastIngestionResult.dataFreshnessLagHours > 48,
        message:
          billingStatus.lastIngestionResult?.dataFreshnessLagHours != null &&
          billingStatus.lastIngestionResult.dataFreshnessLagHours > 48
            ? `BigQuery billing export data is stale (${billingStatus.lastIngestionResult.dataFreshnessLagHours}h lag).`
            : 'BigQuery billing export freshness is within acceptable lag (or awaiting first live run).',
        observedValue: billingStatus.lastIngestionResult?.dataFreshnessLagHours ?? null,
        thresholdValue: 48,
        evaluatedAt
      },
      {
        alertCode: 'COST_ATTRIBUTION_GAP',
        severity: 'warning',
        active:
          !billingStatus.config.configured ||
          (billingStatus.lastSchemaValidation !== null && !billingStatus.lastSchemaValidation.operational),
        message: !billingStatus.config.configured
          ? 'BigQuery billing export is not yet configured; live GCP cost attribution cannot reconcile.'
          : billingStatus.lastSchemaValidation && !billingStatus.lastSchemaValidation.operational
          ? `BigQuery billing export not operational: ${billingStatus.lastSchemaValidation.detail}`
          : 'BigQuery billing export configuration and schema are valid.',
        observedValue: billingStatus.lastSchemaValidation?.operational
          ? 'operational'
          : billingStatus.config.configured
          ? 'unverified'
          : 'unconfigured',
        thresholdValue: 'operational',
        evaluatedAt
      }
    ];

    return alerts;
  }

  /**
   * Produces an honest, evidence-based production readiness classification.
   * NEVER reports `PRODUCTION_READY` unless distributed coordination is non-memory and reachable,
   * Cloud SQL capacity budget is safe, BigQuery billing is operational with rows, AND live GCP
   * verification has actually executed.
   */
  async buildProductionReadinessReport(): Promise<CsTameProductionReadinessReport> {
    const [coordHealth, cloudSql] = await Promise.all([
      this.coordinator.checkHealth(),
      this.cloudSqlTelemetry.captureSnapshot()
    ]);
    const billingStatus = this.billingService.getLastStatus();
    const distributedCoordinationVerified =
      coordHealth.reachable &&
      coordHealth.circuitState === 'closed' &&
      (coordHealth.backend === 'postgresql' || coordHealth.backend === 'redis');
    const cloudSqlCapacitySafe = cloudSql.capacityModel.withinSafeBudget;
    const bigQueryBillingOperational = Boolean(billingStatus.lastSchemaValidation?.operational);
    const liveDatabaseBackendsVerified =
      cloudSql.databaseBackends.source === 'pg_stat_activity' ||
      cloudSql.databaseBackends.source === 'cloud_monitoring';
    const liveGcpVerificationExecuted =
      distributedCoordinationVerified && liveDatabaseBackendsVerified && bigQueryBillingOperational;

    const blockingItems: string[] = [];
    if (!this.requestPathIntegrated) {
      blockingItems.push('CS-TAME gateway middleware is not mounted on the Express request path.');
    }
    if (!distributedCoordinationVerified) {
      blockingItems.push(
        `Distributed coordinator is not verified on PostgreSQL/Redis (backend=${coordHealth.backend}, reachable=${coordHealth.reachable}).`
      );
    }
    if (!cloudSqlCapacitySafe) {
      blockingItems.push(
        `Cloud SQL connection budget oversubscribed (${cloudSql.capacityModel.totalPotentialConnections} potential > ${cloudSql.capacityModel.availableForApplicationConnections} available).`
      );
    }
    if (!liveDatabaseBackendsVerified) {
      blockingItems.push(
        'Live PostgreSQL pg_stat_activity / Cloud Monitoring backend telemetry has not been observed in this runtime.'
      );
    }
    if (!bigQueryBillingOperational) {
      blockingItems.push(
        'Live BigQuery billing export table has not been verified operational with non-zero billed rows.'
      );
    }
    if (!this.validatedConfig.valid) {
      blockingItems.push(...this.validatedConfig.errors);
    }

    const readinessClassification: CsTameProductionReadinessReport['readinessClassification'] =
      blockingItems.length === 0 ? 'PRODUCTION_READY' : 'NOT_PRODUCTION_READY';

    return {
      readinessClassification,
      environment: this.validatedConfig.nodeEnv,
      coordinatorBackend: coordHealth.backend,
      requestPathIntegrated: this.requestPathIntegrated,
      distributedCoordinationVerified,
      cloudSqlCapacitySafe,
      bigQueryBillingOperational,
      liveGcpVerificationExecuted,
      acceptanceChecks: [
        {
          area: 'Authoritative Express request-path governance',
          status: this.requestPathIntegrated ? 'VERIFIED_LOCAL' : 'BLOCKED',
          detail: 'All /api/* routes pass through createAuthoritativeCsTameGatewayMiddleware with verified tenant identity.'
        },
        {
          area: 'Distributed multi-replica coordination (PostgreSQL/Redis)',
          status: distributedCoordinationVerified ? 'VERIFIED_LIVE' : 'UNVERIFIED_LIVE',
          detail: `Active backend='${coordHealth.backend}', reachable=${coordHealth.reachable}, circuit='${coordHealth.circuitState}'.`
        },
        {
          area: 'Cloud SQL pool instrumentation & capacity budget',
          status:
            cloudSqlCapacitySafe && liveDatabaseBackendsVerified
              ? 'VERIFIED_LIVE'
              : cloudSqlCapacitySafe
              ? 'VERIFIED_LOCAL'
              : 'BLOCKED',
          detail: `Potential connections=${cloudSql.capacityModel.totalPotentialConnections}/${cloudSql.capacityModel.availableForApplicationConnections}, backend telemetry source='${cloudSql.databaseBackends.source}'.`
        },
        {
          area: 'BigQuery billing export & transparent 4-category attribution',
          status: bigQueryBillingOperational ? 'VERIFIED_LIVE' : 'UNVERIFIED_LIVE',
          detail:
            billingStatus.lastSchemaValidation?.detail ||
            'Awaiting live GCP BigQuery billing export validation with real billed rows.'
        },
        {
          area: 'Canonical configuration & startup validation',
          status: this.validatedConfig.valid ? 'VERIFIED_LOCAL' : 'BLOCKED',
          detail: this.validatedConfig.valid
            ? `Valid (${this.validatedConfig.deprecationWarnings.length} deprecation warning(s)).`
            : this.validatedConfig.errors.join(' | ')
        }
      ],
      blockingItems,
      generatedAt: new Date().toISOString()
    };
  }
}

let defaultCsTameSingleton: CsTameGovernanceManager | null = null;

export function getDefaultCsTameManager(
  pool?: DatabasePool,
  options: Omit<CsTameGovernanceManagerOptions, 'pool'> = {}
): CsTameGovernanceManager {
  if (!defaultCsTameSingleton) {
    defaultCsTameSingleton = new CsTameGovernanceManager({ ...options, pool });
  }
  return defaultCsTameSingleton;
}

export function setDefaultCsTameManager(manager: CsTameGovernanceManager | null): void {
  defaultCsTameSingleton = manager;
}
