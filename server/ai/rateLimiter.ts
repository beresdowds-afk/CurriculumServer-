import type { CsTameGovernanceManager } from '../cstame/trafficGovernanceManager';
import { DEFAULT_PLATFORM_ID } from '../cstame/policyEngine';
import { AiGatewayError } from './types';

interface BucketEntry {
  timestamps: number[];
}

export interface AiTameEnforcementInput {
  readonly tenantId: string | null;
  readonly applicationInstanceId: string | null;
  readonly capability: string;
  readonly limitPerMinute: number;
  readonly maxConcurrency: number;
  readonly correlationId: string;
  readonly idempotencyKey?: string;
  readonly actorUserId?: string;
  readonly actorRole?: string;
}

/**
 * Per-tenant & per-capability traffic controller for Central AI Gateway.
 * Delegates authoritative runtime enforcement to CS-TAME when configured so the
 * AI Gateway never operates as an isolated, uncoordinated traffic authority.
 */
export class AiGatewayTrafficController {
  private readonly windows = new Map<string, BucketEntry>();
  private readonly activeConcurrency = new Map<string, number>();

  constructor(private readonly csTameManager?: CsTameGovernanceManager) {}

  /**
   * Authoritative CS-TAME-backed async admission + distributed concurrency lease acquisition.
   * Falls back cleanly to local sliding-window + concurrency checks only when no
   * CS-TAME manager is injected (e.g., isolated unit tests).
   */
  async enforceWithCsTame(
    input: AiTameEnforcementInput
  ): Promise<() => Promise<void>> {
    const tenantScope = input.tenantId || 'platform-control-plane';
    const localKey = `${input.tenantId || 'platform'}:${input.capability}`;

    if (this.csTameManager) {
      const lease = await this.csTameManager.evaluateAndAcquire({
        dimensions: {
          platformId: DEFAULT_PLATFORM_ID,
          tenantId: tenantScope,
          applicationInstanceId: input.applicationInstanceId || 'global',
          serviceId: 'ai-gateway',
          capabilityId: input.capability
        },
        priority: tenantScope === 'platform-control-plane' ? 'critical' : 'normal',
        securityCritical: false,
        idempotencyKey: input.idempotencyKey,
        correlationId: input.correlationId,
        actorUserId: input.actorUserId,
        actorRole: input.actorRole,
        endpoint: `/api/ai/v1/${input.capability}`
      });

      if (!lease.decision.allowed) {
        const errCode =
          lease.decision.condition === 'TENANT_CONCURRENCY_EXHAUSTED'
            ? 'CONCURRENCY_LIMIT_EXCEEDED'
            : lease.decision.condition === 'TENANT_SUSPENDED'
            ? 'FORBIDDEN'
            : 'RATE_LIMIT_EXCEEDED';
        throw new AiGatewayError(
          errCode,
          lease.decision.reason,
          lease.decision.httpStatus === 403 ? 403 : lease.decision.httpStatus === 503 ? 503 : 429,
          {
            key: lease.decision.enforcementKey,
            limitPerMinute: lease.decision.limit,
            maxConcurrency: lease.decision.maxConcurrency,
            retryAfterSeconds: lease.decision.retryAfterSeconds ?? 5,
            condition: lease.decision.condition,
            coordinatorBackend: lease.decision.coordinatorBackend
          }
        );
      }

      // Also enforce stricter capability-specific ceiling if capability policy is tighter than tenant policy
      try {
        this.checkAndConsumeRateLimit(localKey, input.limitPerMinute);
        const releaseLocal = this.acquireConcurrencySlot(localKey, input.maxConcurrency);
        return async () => {
          releaseLocal();
          await lease.release({ statusCode: 200 });
        };
      } catch (err) {
        await lease.release({ statusCode: 429 });
        throw err;
      }
    }

    // Isolated non-CS-TAME path (unit tests passing standalone AiGatewayTrafficController)
    this.checkAndConsumeRateLimit(localKey, input.limitPerMinute);
    const releaseLocal = this.acquireConcurrencySlot(localKey, input.maxConcurrency);
    return async () => {
      releaseLocal();
    };
  }

  checkAndConsumeRateLimit(key: string, limitPerMinute: number, now = Date.now()): void {
    const windowMs = 60_000;
    const cutoff = now - windowMs;
    const entry = this.windows.get(key) || { timestamps: [] };
    entry.timestamps = entry.timestamps.filter(ts => ts > cutoff);

    if (entry.timestamps.length >= limitPerMinute) {
      const oldest = entry.timestamps[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      this.windows.set(key, entry);
      throw new AiGatewayError(
        'RATE_LIMIT_EXCEEDED',
        `AI Gateway rate limit exceeded for '${key}'. Retry after ${retryAfterSeconds}s.`,
        429,
        { key, limitPerMinute, retryAfterSeconds }
      );
    }

    entry.timestamps.push(now);
    this.windows.set(key, entry);
  }

  acquireConcurrencySlot(key: string, maxConcurrency: number): () => void {
    const current = this.activeConcurrency.get(key) || 0;
    if (current >= maxConcurrency) {
      throw new AiGatewayError(
        'CONCURRENCY_LIMIT_EXCEEDED',
        `Concurrent AI request limit (${maxConcurrency}) reached for '${key}'.`,
        429,
        { key, maxConcurrency, active: current }
      );
    }
    this.activeConcurrency.set(key, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const latest = this.activeConcurrency.get(key) || 1;
      if (latest <= 1) {
        this.activeConcurrency.delete(key);
      } else {
        this.activeConcurrency.set(key, latest - 1);
      }
    };
  }

  reset(): void {
    this.windows.clear();
    this.activeConcurrency.clear();
  }
}

export const defaultAiTrafficController = new AiGatewayTrafficController();

