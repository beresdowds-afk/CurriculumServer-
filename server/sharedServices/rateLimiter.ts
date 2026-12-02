import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { CsTameGovernanceManager } from '../cstame/trafficGovernanceManager';
import { DEFAULT_PLATFORM_ID } from '../cstame/policyEngine';

export interface SlidingWindowRateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  serviceLabel: string;
  keyGenerator?: (req: Request) => string;
  skip?: (req: Request) => boolean;
  csTameManager?: CsTameGovernanceManager;
}

interface BucketEntry {
  timestamps: number[];
  lastSeen: number;
}

export function createSlidingWindowRateLimiter(
  options: SlidingWindowRateLimiterOptions
): RequestHandler & { reset(): void; inspectKey(key: string): number } {
  const windowMs = Math.max(1_000, Math.floor(options.windowMs));
  const maxRequests = Math.max(1, Math.floor(options.maxRequests));
  const buckets = new Map<string, BucketEntry>();
  let requestCounter = 0;

  const pruneStale = (now: number) => {
    const cutoff = now - windowMs;
    for (const [key, entry] of buckets.entries()) {
      if (entry.lastSeen < cutoff) {
        buckets.delete(key);
      }
    }
  };

  /**
   * Resolves the rate-limit key strictly from verified server-side tenant identity
   * (`req.trustedTenantContext`) or client IP — NEVER from untrusted `x-tenant-id` headers.
   */
  const resolveKey = (req: Request): string => {
    if (options.keyGenerator) return options.keyGenerator(req);
    const verifiedTenantId = (req as any).trustedTenantContext?.tenantId;
    const actorScope = verifiedTenantId || req.ip || 'anonymous';
    return `${options.serviceLabel}:${actorScope}`;
  };

  const handler = ((req: Request, res: Response, next: NextFunction) => {
    if (options.skip?.(req) || req.method === 'OPTIONS') {
      next();
      return;
    }

    // Security guard: reject mismatched x-tenant-id when verified tenant context exists
    const verifiedTenant = (req as any).trustedTenantContext;
    const rawHeaderTenant = typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'].trim() : '';
    if (
      verifiedTenant &&
      verifiedTenant.role !== 'super_admin' &&
      rawHeaderTenant &&
      rawHeaderTenant.toLowerCase() !== String(verifiedTenant.tenantId).toLowerCase()
    ) {
      res.status(403).json({
        success: false,
        error: 'Client-supplied x-tenant-id header conflicts with verified server-side tenant identity.',
        code: 'FORGED_TENANT_HEADER',
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }

    if (options.csTameManager) {
      const tenantId =
        verifiedTenant?.tenantId ||
        `unauthenticated-ip-${(req.ip || 'anonymous').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const instanceId = (req as any).applicationInstanceId || verifiedTenant?.applicationInstanceId || 'global';
      const correlationId = (req as any).correlationId || `rl_${Date.now()}`;
      const startedAt = Date.now();
      void options.csTameManager
        .evaluateAndAcquire({
          dimensions: {
            platformId: DEFAULT_PLATFORM_ID,
            tenantId,
            applicationInstanceId: instanceId,
            serviceId: options.serviceLabel,
            capabilityId: 'shared_service.http'
          },
          correlationId,
          actorUserId: verifiedTenant?.userId,
          actorRole: verifiedTenant?.role,
          endpoint: `${req.method} ${req.baseUrl}${req.path}`
        })
        .then(lease => {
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
              error: lease.decision.reason,
              code: lease.decision.condition || 'RATE_LIMIT_EXCEEDED',
              retryAfterSeconds: lease.decision.retryAfterSeconds,
              correlationId,
              timestamp: new Date().toISOString()
            });
            return;
          }
          const done = () => {
            void lease.release({ statusCode: res.statusCode, latencyMs: Date.now() - startedAt });
          };
          res.once('finish', done);
          res.once('close', done);
          next();
        })
        .catch(next);
      return;
    }

    const now = Date.now();
    requestCounter += 1;
    if (requestCounter % 250 === 0) {
      pruneStale(now);
    }

    const key = resolveKey(req);
    const cutoff = now - windowMs;
    const entry = buckets.get(key) ?? { timestamps: [], lastSeen: now };
    entry.timestamps = entry.timestamps.filter(ts => ts > cutoff);
    entry.lastSeen = now;

    if (entry.timestamps.length >= maxRequests) {
      const oldest = entry.timestamps[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      buckets.set(key, entry);
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('X-RateLimit-Reset', String(Math.ceil((oldest + windowMs) / 1000)));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        success: false,
        error: `Rate limit exceeded for ${options.serviceLabel}. Retry after ${retryAfterSeconds}s.`,
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfterSeconds,
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }

    entry.timestamps.push(now);
    buckets.set(key, entry);
    const remaining = Math.max(0, maxRequests - entry.timestamps.length);
    const resetAt = Math.ceil(((entry.timestamps[0] ?? now) + windowMs) / 1000);
    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetAt));
    next();
  }) as RequestHandler & { reset(): void; inspectKey(key: string): number };

  handler.reset = () => {
    buckets.clear();
    requestCounter = 0;
  };
  handler.inspectKey = (key: string) => {
    const entry = buckets.get(key);
    if (!entry) return 0;
    const cutoff = Date.now() - windowMs;
    return entry.timestamps.filter(ts => ts > cutoff).length;
  };

  return handler;
}

