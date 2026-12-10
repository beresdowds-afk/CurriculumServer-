/**
 * CS-TAME Noisy-Neighbour Protection & Platform Overload Engine.
 *
 * Detects and isolates per-tenant abusive/runaway patterns:
 *  - Request frequency floods & burst spikes
 *  - High concurrency & DB connection saturation
 *  - Long-running request storms
 *  - Repeated failure/error storms
 *  - Abnormal upload/download payload volumes
 *
 * Guarantees:
 *  - A tenant-level overload NEVER throttles other healthy tenants.
 *  - Platform-wide emergency overload protection is tracked separately and
 *    ALWAYS preserves `critical` authentication/security/control-plane traffic.
 */

import type {
  CsTameEffectivePolicy,
  CsTameOverloadCondition,
  CsTamePhysicalCapacityBaseline,
  CsTameWorkloadPriority
} from '../../packages/shared-types/src/cstame';

interface TenantHealthWindow {
  totalRequests: number;
  failedRequests: number;
  longRequests: number;
  bytesDownloaded: number;
  dbConnectionsActive: number;
  throttledCount: number;
  windowStartMs: number;
  flaggedUntilMs: number;
  lastReason: string | null;
}

export interface NoisyNeighbourAssessment {
  readonly flagged: boolean;
  readonly condition?: CsTameOverloadCondition;
  readonly reason?: string;
  readonly retryAfterSeconds?: number;
  readonly errorRatePercent: number;
  readonly dbConnectionsActive: number;
}

export class CsTameNoisyNeighbourEngine {
  private readonly tenantWindows = new Map<string, TenantHealthWindow>();
  private platformActiveConcurrency = 0;
  private platformDbConnectionsActive = 0;

  private getOrResetWindow(tenantId: string, windowMs: number, nowMs: number): TenantHealthWindow {
    let win = this.tenantWindows.get(tenantId);
    if (!win || nowMs - win.windowStartMs >= windowMs) {
      win = {
        totalRequests: 0,
        failedRequests: 0,
        longRequests: 0,
        bytesDownloaded: 0,
        dbConnectionsActive: win?.dbConnectionsActive ?? 0,
        throttledCount: 0,
        windowStartMs: nowMs,
        flaggedUntilMs: win?.flaggedUntilMs ?? 0,
        lastReason: win?.lastReason ?? null
      };
      this.tenantWindows.set(tenantId, win);
    }
    return win;
  }

  /**
   * Evaluates platform-wide emergency overload protection independently of individual tenants.
   * Preserves `critical` workloads (auth, security, control plane) while shedding lower-priority
   * traffic when physical capacity crosses emergency saturation thresholds.
   */
  evaluatePlatformOverload(
    priority: CsTameWorkloadPriority,
    physical: CsTamePhysicalCapacityBaseline
  ): { shed: boolean; reason?: string; retryAfterSeconds?: number } {
    const concurrencyRatio = this.platformActiveConcurrency / Math.max(1, physical.platformMaxConcurrentRequests);
    const dbRatio =
      this.platformDbConnectionsActive /
      Math.max(1, physical.totalDbPoolConnections - physical.reservedControlPlaneConnections);

    const saturation = Math.max(concurrencyRatio, dbRatio);

    // Critical workloads are protected up to 100% hard physical limit
    if (priority === 'critical') {
      if (this.platformActiveConcurrency >= physical.platformMaxConcurrentRequests) {
        return {
          shed: true,
          reason: 'Platform hard physical concurrency ceiling reached.',
          retryAfterSeconds: 2
        };
      }
      return { shed: false };
    }

    if (priority === 'opportunistic' && saturation >= 0.75) {
      return {
        shed: true,
        reason: `Platform emergency protection shedding opportunistic traffic (${Math.round(saturation * 100)}% utilized).`,
        retryAfterSeconds: 10
      };
    }
    if (priority === 'background' && saturation >= 0.85) {
      return {
        shed: true,
        reason: `Platform emergency protection shedding background traffic (${Math.round(saturation * 100)}% utilized).`,
        retryAfterSeconds: 8
      };
    }
    if ((priority === 'standard' || priority === 'normal') && saturation >= 0.92) {
      return {
        shed: true,
        reason: `Platform emergency protection shedding standard/normal traffic (${Math.round(saturation * 100)}% utilized).`,
        retryAfterSeconds: 5
      };
    }
    if (priority === 'high' && saturation >= 0.98) {
      return {
        shed: true,
        reason: `Platform emergency saturation (${Math.round(saturation * 100)}%) reached.`,
        retryAfterSeconds: 3
      };
    }
    return { shed: false };
  }

  /**
   * Evaluates tenant-scoped noisy-neighbour checks (payload size, DB connection allocation,
   * active cooldown from error storms or long-request storms).
   */
  assessTenantAdmission(
    tenantId: string,
    effectivePolicy: CsTameEffectivePolicy,
    input: {
      requestBytes?: number;
      dbConnectionsRequested?: number;
      nowMs?: number;
    }
  ): NoisyNeighbourAssessment {
    const nowMs = input.nowMs ?? Date.now();
    const win = this.getOrResetWindow(tenantId, effectivePolicy.effectiveQuotas.windowMs, nowMs);
    const errorRatePercent = win.totalRequests >= 10 ? (win.failedRequests / win.totalRequests) * 100 : 0;

    if (
      typeof input.requestBytes === 'number' &&
      input.requestBytes > effectivePolicy.effectiveQuotas.maxUploadBytesPerRequest
    ) {
      win.throttledCount += 1;
      return {
        flagged: true,
        condition: 'TENANT_PAYLOAD_LIMIT_EXCEEDED',
        reason: `Upload payload (${input.requestBytes} bytes) exceeds tenant allocation (${effectivePolicy.effectiveQuotas.maxUploadBytesPerRequest} bytes).`,
        retryAfterSeconds: 5,
        errorRatePercent,
        dbConnectionsActive: win.dbConnectionsActive
      };
    }

    const dbRequested = input.dbConnectionsRequested ?? 0;
    if (
      dbRequested > 0 &&
      win.dbConnectionsActive + dbRequested > effectivePolicy.effectiveQuotas.dbConnectionAllocation
    ) {
      win.throttledCount += 1;
      return {
        flagged: true,
        condition: 'TENANT_DB_BUDGET_EXHAUSTED',
        reason: `Tenant database connection allocation (${effectivePolicy.effectiveQuotas.dbConnectionAllocation}) reached (${win.dbConnectionsActive} active).`,
        retryAfterSeconds: 2,
        errorRatePercent,
        dbConnectionsActive: win.dbConnectionsActive
      };
    }

    if (effectivePolicy.noisyNeighbour.autoThrottleOnAnomaly && win.flaggedUntilMs > nowMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((win.flaggedUntilMs - nowMs) / 1000));
      return {
        flagged: true,
        condition: 'TENANT_QUOTA_EXHAUSTED',
        reason: win.lastReason || 'Tenant temporarily throttled due to noisy-neighbour anomaly.',
        retryAfterSeconds,
        errorRatePercent,
        dbConnectionsActive: win.dbConnectionsActive
      };
    }

    return {
      flagged: false,
      errorRatePercent,
      dbConnectionsActive: win.dbConnectionsActive
    };
  }

  acquirePlatformConcurrency(tenantId: string, dbConnections = 0): () => void {
    this.platformActiveConcurrency += 1;
    if (dbConnections > 0) {
      this.platformDbConnectionsActive += dbConnections;
      const win = this.getOrResetWindow(tenantId, 60_000, Date.now());
      win.dbConnectionsActive += dbConnections;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.platformActiveConcurrency = Math.max(0, this.platformActiveConcurrency - 1);
      if (dbConnections > 0) {
        this.platformDbConnectionsActive = Math.max(0, this.platformDbConnectionsActive - dbConnections);
        const win = this.tenantWindows.get(tenantId);
        if (win) {
          win.dbConnectionsActive = Math.max(0, win.dbConnectionsActive - dbConnections);
        }
      }
    };
  }

  recordOutcome(
    tenantId: string,
    effectivePolicy: CsTameEffectivePolicy,
    outcome: {
      latencyMs: number;
      failed: boolean;
      bytesDownloaded?: number;
      nowMs?: number;
    }
  ): { anomalyTriggered: boolean; reason?: string } {
    const nowMs = outcome.nowMs ?? Date.now();
    const win = this.getOrResetWindow(tenantId, effectivePolicy.effectiveQuotas.windowMs, nowMs);
    win.totalRequests += 1;
    if (outcome.failed) win.failedRequests += 1;
    if (outcome.latencyMs >= effectivePolicy.noisyNeighbour.maxLongRequestMs) {
      win.longRequests += 1;
    }
    if (outcome.bytesDownloaded && outcome.bytesDownloaded > 0) {
      win.bytesDownloaded += outcome.bytesDownloaded;
    }

    if (win.bytesDownloaded > effectivePolicy.effectiveQuotas.maxDownloadBytesPerWindow) {
      const reason = `Abnormal download volume detected (${win.bytesDownloaded} bytes > ${effectivePolicy.effectiveQuotas.maxDownloadBytesPerWindow}).`;
      win.flaggedUntilMs = nowMs + 15_000;
      win.lastReason = reason;
      return { anomalyTriggered: true, reason };
    }

    if (win.totalRequests >= 20) {
      const errPct = (win.failedRequests / win.totalRequests) * 100;
      if (errPct >= effectivePolicy.noisyNeighbour.maxErrorRatePercent) {
        const reason = `Repeated failure storm detected (${errPct.toFixed(1)}% error rate across ${win.totalRequests} requests).`;
        win.flaggedUntilMs = nowMs + 10_000;
        win.lastReason = reason;
        return { anomalyTriggered: true, reason };
      }
    }

    if (win.longRequests >= 5) {
      const reason = `Sustained long-running request saturation (${win.longRequests} slow requests > ${effectivePolicy.noisyNeighbour.maxLongRequestMs}ms).`;
      win.flaggedUntilMs = nowMs + 10_000;
      win.lastReason = reason;
      return { anomalyTriggered: true, reason };
    }

    return { anomalyTriggered: false };
  }

  getPlatformActiveConcurrency(): number {
    return this.platformActiveConcurrency;
  }

  getPlatformDbConnectionsActive(): number {
    return this.platformDbConnectionsActive;
  }

  getTenantDbConnectionsActive(tenantId: string): number {
    return this.tenantWindows.get(tenantId)?.dbConnectionsActive ?? 0;
  }

  reset(): void {
    this.tenantWindows.clear();
    this.platformActiveConcurrency = 0;
    this.platformDbConnectionsActive = 0;
  }
}
