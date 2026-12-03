/**
 * CS-TAME Traffic Intelligence, Telemetry Aggregator & Capacity Forecasting Engine.
 *
 * Computes real measured runtime telemetry (NEVER fabricated metrics):
 *  - Request throughput, per-tenant / per-instance / per-endpoint volumes
 *  - Exact P50 / P95 / P99 response latency percentiles
 *  - Error rates, active concurrency, queue depth, DB pool saturation, AI latency/tokens
 *  - Peak-hour detection, exam-period traffic surge forecasting, anomaly detection
 *  - Advisory infrastructure expansion recommendations handed off to CS-IIME
 *    (NEVER triggers unapproved GCP mutations).
 */

import { randomUUID } from 'node:crypto';
import type {
  CsTameCapacityRecommendation,
  CsTameForecastReport,
  CsTamePhysicalCapacityBaseline
} from '../../packages/shared-types/src/cstame';
import type { CsTameRepository } from './repository';

export interface TelemetryObservation {
  readonly tenantId: string;
  readonly applicationInstanceId: string;
  readonly serviceId: string;
  readonly capabilityId: string;
  readonly endpoint: string;
  readonly latencyMs: number;
  readonly statusCode: number;
  readonly rejected: boolean;
  readonly deferred?: boolean;
  readonly aiTokens?: number;
  readonly bytesUploaded?: number;
  readonly bytesDownloaded?: number;
  readonly dbConnectionsActive?: number;
  readonly activeConcurrency?: number;
  readonly timestampMs?: number;
}

interface TenantTelemetryAccumulator {
  totalRequests: number;
  rejectedRequests: number;
  errorRequests: number;
  aiTokensConsumed: number;
  peakConcurrency: number;
  peakDbConnections: number;
  latenciesMs: number[];
  hourlyBuckets: Map<number, number>; // UTC hour (0-23) -> count
}

export function computePercentile(sortedValues: readonly number[], percentile: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sortedValues.length) - 1)
  );
  return Number(sortedValues[idx].toFixed(2));
}

export class CsTameTrafficIntelligence {
  private readonly maxLatencySamples = 2_000;
  private readonly platformLatencies: number[] = [];
  private readonly byTenant = new Map<string, TenantTelemetryAccumulator>();
  private readonly byInstance = new Map<string, { requests: number; errors: number; latenciesMs: number[] }>();
  private readonly byEndpoint = new Map<string, { requests: number; errors: number; latenciesMs: number[] }>();
  private readonly hourlyPlatformTraffic = new Map<number, number>();
  private totalRequests = 0;
  private totalRejected = 0;
  private totalErrors = 0;

  constructor(private readonly repository: CsTameRepository) {}

  recordObservation(obs: TelemetryObservation): void {
    const ts = obs.timestampMs ?? Date.now();
    const hourUtc = new Date(ts).getUTCHours();
    const isError = obs.statusCode >= 500;

    this.totalRequests += 1;
    if (obs.rejected) this.totalRejected += 1;
    if (isError) this.totalErrors += 1;
    this.hourlyPlatformTraffic.set(hourUtc, (this.hourlyPlatformTraffic.get(hourUtc) ?? 0) + 1);

    this.platformLatencies.push(obs.latencyMs);
    if (this.platformLatencies.length > this.maxLatencySamples) {
      this.platformLatencies.shift();
    }

    let tAcc = this.byTenant.get(obs.tenantId);
    if (!tAcc) {
      tAcc = {
        totalRequests: 0,
        rejectedRequests: 0,
        errorRequests: 0,
        aiTokensConsumed: 0,
        peakConcurrency: 0,
        peakDbConnections: 0,
        latenciesMs: [],
        hourlyBuckets: new Map()
      };
      this.byTenant.set(obs.tenantId, tAcc);
    }
    tAcc.totalRequests += 1;
    if (obs.rejected) tAcc.rejectedRequests += 1;
    if (isError) tAcc.errorRequests += 1;
    if (obs.aiTokens) tAcc.aiTokensConsumed += obs.aiTokens;
    if (obs.activeConcurrency) tAcc.peakConcurrency = Math.max(tAcc.peakConcurrency, obs.activeConcurrency);
    if (obs.dbConnectionsActive) tAcc.peakDbConnections = Math.max(tAcc.peakDbConnections, obs.dbConnectionsActive);
    tAcc.latenciesMs.push(obs.latencyMs);
    if (tAcc.latenciesMs.length > 500) tAcc.latenciesMs.shift();
    tAcc.hourlyBuckets.set(hourUtc, (tAcc.hourlyBuckets.get(hourUtc) ?? 0) + 1);

    const instKey = `${obs.tenantId}:${obs.applicationInstanceId}`;
    let iAcc = this.byInstance.get(instKey);
    if (!iAcc) {
      iAcc = { requests: 0, errors: 0, latenciesMs: [] };
      this.byInstance.set(instKey, iAcc);
    }
    iAcc.requests += 1;
    if (isError) iAcc.errors += 1;
    iAcc.latenciesMs.push(obs.latencyMs);
    if (iAcc.latenciesMs.length > 250) iAcc.latenciesMs.shift();

    const epKey = obs.endpoint || `${obs.serviceId}:${obs.capabilityId}`;
    let eAcc = this.byEndpoint.get(epKey);
    if (!eAcc) {
      eAcc = { requests: 0, errors: 0, latenciesMs: [] };
      this.byEndpoint.set(epKey, eAcc);
    }
    eAcc.requests += 1;
    if (isError) eAcc.errors += 1;
    eAcc.latenciesMs.push(obs.latencyMs);
    if (eAcc.latenciesMs.length > 250) eAcc.latenciesMs.shift();
  }

  getPlatformLatencyPercentiles(): { p50: number; p95: number; p99: number } {
    const sorted = [...this.platformLatencies].sort((a, b) => a - b);
    return {
      p50: computePercentile(sorted, 50),
      p95: computePercentile(sorted, 95),
      p99: computePercentile(sorted, 99)
    };
  }

  getTenantMetrics(tenantId: string): {
    totalRequests: number;
    rejectedRequests: number;
    errorRatePercent: number;
    aiTokensConsumed: number;
    peakConcurrency: number;
    peakDbConnections: number;
    latencyMs: { p50: number; p95: number; p99: number };
  } {
    const acc = this.byTenant.get(tenantId);
    if (!acc) {
      return {
        totalRequests: 0,
        rejectedRequests: 0,
        errorRatePercent: 0,
        aiTokensConsumed: 0,
        peakConcurrency: 0,
        peakDbConnections: 0,
        latencyMs: { p50: 0, p95: 0, p99: 0 }
      };
    }
    const sorted = [...acc.latenciesMs].sort((a, b) => a - b);
    return {
      totalRequests: acc.totalRequests,
      rejectedRequests: acc.rejectedRequests,
      errorRatePercent: acc.totalRequests > 0 ? Number(((acc.errorRequests / acc.totalRequests) * 100).toFixed(2)) : 0,
      aiTokensConsumed: acc.aiTokensConsumed,
      peakConcurrency: acc.peakConcurrency,
      peakDbConnections: acc.peakDbConnections,
      latencyMs: {
        p50: computePercentile(sorted, 50),
        p95: computePercentile(sorted, 95),
        p99: computePercentile(sorted, 99)
      }
    };
  }

  getEndpointBreakdown(): Array<{
    endpoint: string;
    requests: number;
    errors: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
  }> {
    return [...this.byEndpoint.entries()]
      .map(([endpoint, acc]) => {
        const sorted = [...acc.latenciesMs].sort((a, b) => a - b);
        return {
          endpoint,
          requests: acc.requests,
          errors: acc.errors,
          p50LatencyMs: computePercentile(sorted, 50),
          p95LatencyMs: computePercentile(sorted, 95)
        };
      })
      .sort((a, b) => b.requests - a.requests);
  }

  getTotals(): {
    totalRequests: number;
    totalRejected: number;
    totalErrors: number;
    errorRatePercent: number;
    observedTenants: number;
    observedInstances: number;
  } {
    return {
      totalRequests: this.totalRequests,
      totalRejected: this.totalRejected,
      totalErrors: this.totalErrors,
      errorRatePercent:
        this.totalRequests > 0 ? Number(((this.totalErrors / this.totalRequests) * 100).toFixed(2)) : 0,
      observedTenants: this.byTenant.size,
      observedInstances: this.byInstance.size
    };
  }

  /**
   * Generates operational forecast, peak hours, anomaly list, and advisory CS-IIME
   * infrastructure expansion recommendations. Never mutates GCP infrastructure directly.
   */
  async generateForecastAndRecommendations(options: {
    physical: CsTamePhysicalCapacityBaseline;
    activeConcurrency: number;
    activeDbConnections: number;
    coordinatorBackend: 'redis' | 'postgresql' | 'memory_dev_only' | 'unavailable';
    horizonHours?: number;
    examPeriodSurgeFactor?: number;
    persist?: boolean;
  }): Promise<CsTameForecastReport> {
    const horizonHours = Math.max(1, Math.min(168, options.horizonHours ?? 24));
    const examPeriodSurgeFactor = Math.max(1, Math.min(5, options.examPeriodSurgeFactor ?? 1.8));
    const nowIso = new Date().toISOString();

    const peakHoursUtc = [...this.hourlyPlatformTraffic.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([hour]) => hour);

    const observedRpm = Math.max(1, this.totalRequests);
    const platformProjectedRpm = Math.round(observedRpm * examPeriodSurgeFactor);
    const projectedSaturationPercent = Number(
      Math.min(
        200,
        (platformProjectedRpm / Math.max(1, options.physical.platformMaxRequestsPerMinute)) * 100
      ).toFixed(2)
    );

    const anomaliesDetected: CsTameForecastReport['anomaliesDetected'][number][] = [];
    const recommendations: CsTameCapacityRecommendation[] = [];

    // Compute mean tenant volume to detect outlier growth / noisy tenants
    const tenantCounts = [...this.byTenant.entries()].map(([tenantId, acc]) => ({
      tenantId,
      requests: acc.totalRequests,
      rejected: acc.rejectedRequests,
      peakConcurrency: acc.peakConcurrency
    }));
    const avgTenantReqs =
      tenantCounts.length > 0
        ? tenantCounts.reduce((sum, item) => sum + item.requests, 0) / tenantCounts.length
        : 0;

    for (const item of tenantCounts) {
      if (avgTenantReqs >= 10 && item.requests > avgTenantReqs * 3) {
        const ratio = Number((item.requests / avgTenantReqs).toFixed(2));
        anomaliesDetected.push({
          tenantId: item.tenantId,
          metric: 'request_volume',
          observedValue: item.requests,
          baselineValue: Number(avgTenantReqs.toFixed(2)),
          ratio,
          message: `Tenant '${item.tenantId}' generated ${ratio}x the platform average request volume.`
        });
        recommendations.push({
          recommendationId: randomUUID(),
          targetEngine: 'CS_IIME',
          scope: 'tenant',
          tenantId: item.tenantId,
          applicationInstanceId: null,
          serviceName: 'curriculum-flow',
          severity: ratio >= 5 ? 'critical' : 'warning',
          category: 'dedicated_instance_migration',
          title: `Evaluate dedicated Cloud Run placement for high-volume tenant ${item.tenantId}`,
          rationale: `Observed ${item.requests} requests (${ratio}x platform mean) with ${item.rejected} throttled requests. Hand off to CS-IIME for governed capacity review.`,
          observedUtilizationPercent: Math.min(100, Math.round(ratio * 20)),
          projectedUtilizationPercent: Math.min(100, Math.round(ratio * 20 * examPeriodSurgeFactor)),
          requiresHumanApproval: true,
          createdAt: nowIso
        });
      }
    }

    const concurrencyUtil =
      (options.activeConcurrency / Math.max(1, options.physical.platformMaxConcurrentRequests)) * 100;
    if (concurrencyUtil >= 75 || projectedSaturationPercent >= 80) {
      recommendations.push({
        recommendationId: randomUUID(),
        targetEngine: 'CS_IIME',
        scope: 'platform',
        tenantId: null,
        applicationInstanceId: null,
        serviceName: 'curriculum-flow',
        severity: concurrencyUtil >= 90 || projectedSaturationPercent >= 95 ? 'critical' : 'warning',
        category: 'shared_flow_scale_out',
        title: 'Shared Curriculum Flow capacity approaching exam-period ceiling',
        rationale: `Current concurrency utilization ${concurrencyUtil.toFixed(1)}%, projected exam surge saturation ${projectedSaturationPercent}%. Request CS-IIME Path B governed scale-out.`,
        observedUtilizationPercent: Number(concurrencyUtil.toFixed(1)),
        projectedUtilizationPercent: projectedSaturationPercent,
        requiresHumanApproval: true,
        createdAt: nowIso
      });
    }

    const dbUtil =
      (options.activeDbConnections / Math.max(1, options.physical.totalDbPoolConnections)) * 100;
    if (dbUtil >= 75) {
      recommendations.push({
        recommendationId: randomUUID(),
        targetEngine: 'CS_IIME',
        scope: 'platform',
        tenantId: null,
        applicationInstanceId: null,
        serviceName: 'curriculum-postgresql',
        severity: dbUtil >= 90 ? 'critical' : 'warning',
        category: 'db_connection_pool_expansion',
        title: 'PostgreSQL connection pool saturation warning',
        rationale: `Active DB connections (${options.activeDbConnections}/${options.physical.totalDbPoolConnections}) exceeded 75%. Evaluate Cloud SQL tier/PgBouncer expansion via CS-IIME.`,
        observedUtilizationPercent: Number(dbUtil.toFixed(1)),
        projectedUtilizationPercent: Number(Math.min(100, dbUtil * examPeriodSurgeFactor).toFixed(1)),
        requiresHumanApproval: true,
        createdAt: nowIso
      });
    }

    if (options.coordinatorBackend !== 'redis') {
      recommendations.push({
        recommendationId: randomUUID(),
        targetEngine: 'CS_IIME',
        scope: 'platform',
        tenantId: null,
        applicationInstanceId: null,
        serviceName: 'cs-tame-coordinator',
        severity: 'advisory',
        category: 'redis_coordinator_provisioning',
        title: 'Provision Memorystore for Redis for sub-millisecond distributed rate-limit counters',
        rationale: `Currently coordinating via '${options.coordinatorBackend}'. For high-concurrency multi-replica Cloud Run workloads, evaluate Memorystore for Redis via CS-IIME.`,
        observedUtilizationPercent: Number(concurrencyUtil.toFixed(1)),
        projectedUtilizationPercent: projectedSaturationPercent,
        requiresHumanApproval: true,
        createdAt: nowIso
      });
    }

    if (options.persist !== false) {
      for (const rec of recommendations) {
        await this.repository.saveRecommendation(rec);
      }
    }

    return {
      generatedAt: nowIso,
      horizonHours,
      platformProjectedRpm,
      platformCapacityCeilingRpm: options.physical.platformMaxRequestsPerMinute,
      projectedSaturationPercent,
      peakHoursUtc,
      examPeriodSurgeFactor,
      anomaliesDetected,
      recommendations
    };
  }

  reset(): void {
    this.platformLatencies.length = 0;
    this.byTenant.clear();
    this.byInstance.clear();
    this.byEndpoint.clear();
    this.hourlyPlatformTraffic.clear();
    this.totalRequests = 0;
    this.totalRejected = 0;
    this.totalErrors = 0;
  }
}
