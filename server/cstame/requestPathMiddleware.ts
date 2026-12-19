/**
 * CS-TAME Authoritative Request-Path Governance Middleware & Workload Classifier (Priority 2 — P0).
 *
 * Enforces the complete 12-stage request governance pipeline on EVERY `/api/*` route
 * before resource-intensive business logic, database queries, or external AI/provider calls execute:
 *
 *  1. Authenticate caller via server-side signed token verifier (or pre-verified `req.trustedTenantContext`).
 *  2. Resolve authoritative tenant identity — NEVER trust raw `x-tenant-id`, `?tenantId=`, or `body.tenantId`.
 *  3. Validate any caller-supplied tenant identifier against verified membership (reject forgery with HTTP 403).
 *  4. Establish isolated per-request governance context (preventing cross-tenant async leakage).
 *  5. Classify workload class with explicit weights, DB connection budgets, execution timeouts, and fail-closed policy.
 *  6. Evaluate tenant traffic policy & noisy-neighbour health.
 *  7. Evaluate global infrastructure protection & Cloud SQL connection admission control.
 *  8. Acquire distributed rate-limit capacity & TTL-protected concurrency lease (with optional heartbeat renewal).
 *  9. Execute downstream route handler.
 * 10. Account for latency, status, bytes, and workload consumption.
 * 11. Release distributed execution capacity idempotently on `finish` / `close`.
 * 12. Record redacted structured governance telemetry & fairness observations (zero secrets/PII).
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type {
  CsTameWorkloadClassification,
  CsTameWorkloadClass
} from '../../packages/shared-types/src/cstame';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { DEFAULT_PLATFORM_ID } from './policyEngine';
import type { CsTameGovernanceManager } from './trafficGovernanceManager';

export interface VerifyBearerTokenFn {
  (token: string): { valid: boolean; context?: TenantSecurityContext };
}

export interface AuthoritativeCsTameGatewayOptions {
  readonly manager: CsTameGovernanceManager;
  readonly verifyBearerToken: VerifyBearerTokenFn;
  readonly serviceName?: string;
  readonly enableLeaseHeartbeat?: boolean;
}

/**
 * Deterministic workload classifier mapping EVERY Curriculum Server route to an explicit
 * governance class with tailored weights, DB estimates, timeout bounds, and fail-closed rules.
 *
 * Health probes, public endpoints, auth, financial, provisioning, AI-expensive, DB-heavy,
 * and security-admin routes each receive distinct, auditable governance policies.
 */
export function classifyRequestWorkload(req: Pick<Request, 'method' | 'path' | 'originalUrl'>): CsTameWorkloadClassification {
  const method = (req.method || 'GET').toUpperCase();
  const fullPath = ((req.originalUrl || req.path || '/').split('?')[0] || '/').toLowerCase();

  // 1. Health & service identity probes (explicitly exempt from tenant quotas, never accidentally blocked)
  if (
    fullPath === '/healthz' ||
    fullPath === '/api/health' ||
    fullPath === '/api/v1/health' ||
    fullPath === '/api/v1/identity' ||
    fullPath === '/api/v1/agent/health' ||
    fullPath === '/api/v1/server/traffic/health' ||
    fullPath === '/api/v1/sync/status'
  ) {
    return {
      workloadClass: 'health_probe',
      serviceId: 'platform-health',
      capabilityId: 'health.probe',
      priority: 'critical',
      capacityWeight: 1,
      estimatedDbConnections: 0,
      maxExecutionTimeMs: 5_000,
      failClosedOnCoordinatorOutage: false,
      exemptFromTenantQuotas: true,
      allowPublicUnauthenticated: true
    };
  }

  // 2. Security-sensitive platform admin & governance control plane (FAIL CLOSED)
  if (
    fullPath.startsWith('/api/v1/server/admin/') ||
    fullPath.startsWith('/api/v1/admin/commercial') ||
    fullPath.startsWith('/api/v1/csiime') ||
    fullPath.startsWith('/api/v1/central-ownership') ||
    fullPath.startsWith('/api/v1/platform/')
  ) {
    return {
      workloadClass: 'security_admin',
      serviceId: 'platform-control-plane',
      capabilityId: `${method.toLowerCase()}.admin`,
      priority: 'critical',
      capacityWeight: 2,
      estimatedDbConnections: 1,
      maxExecutionTimeMs: 30_000,
      failClosedOnCoordinatorOutage: true,
      exemptFromTenantQuotas: false,
      allowPublicUnauthenticated: false
    };
  }

  // 3. Tenant / infrastructure provisioning operations (FAIL CLOSED)
  if (
    fullPath.startsWith('/api/v1/cfipre') ||
    fullPath.startsWith('/api/v1/agent/') ||
    fullPath.includes('/provision') ||
    fullPath.startsWith('/api/v1/domains')
  ) {
    return {
      workloadClass: 'provisioning_operation',
      serviceId: 'tenant-provisioning',
      capabilityId: `${method.toLowerCase()}.provisioning`,
      priority: 'high',
      capacityWeight: 4,
      estimatedDbConnections: 2,
      maxExecutionTimeMs: 60_000,
      failClosedOnCoordinatorOutage: true,
      exemptFromTenantQuotas: false,
      allowPublicUnauthenticated: false
    };
  }

  // 4. Financial, bursary, fee settlement & billing operations (FAIL CLOSED)
  if (
    fullPath.includes('/finance') ||
    fullPath.includes('/bursary') ||
    fullPath.includes('/payment') ||
    fullPath.includes('/billing') ||
    fullPath.includes('/settlement')
  ) {
    return {
      workloadClass: 'financial_operation',
      serviceId: 'school-finance',
      capabilityId: `${method.toLowerCase()}.financial`,
      priority: 'high',
      capacityWeight: 2,
      estimatedDbConnections: 1,
      maxExecutionTimeMs: 25_000,
      failClosedOnCoordinatorOutage: true,
      exemptFromTenantQuotas: false,
      allowPublicUnauthenticated: false
    };
  }

  // 5. Expensive AI operations (weighted capacity = 5, fail closed)
  if (
    fullPath.startsWith('/api/v1/ai') ||
    fullPath.includes('/ai-') ||
    fullPath.includes('/generate') ||
    fullPath.startsWith('/api/v1/remedial') ||
    (fullPath.startsWith('/api/v1/assessments') && method === 'POST')
  ) {
    return {
      workloadClass: 'ai_expensive',
      serviceId: 'ai-gateway',
      capabilityId: `${method.toLowerCase()}.ai_inference`,
      priority: 'opportunistic',
      capacityWeight: 5,
      estimatedDbConnections: 1,
      maxExecutionTimeMs: 60_000,
      failClosedOnCoordinatorOutage: true,
      exemptFromTenantQuotas: false,
      allowPublicUnauthenticated: false
    };
  }

  // 6. Authentication & login endpoints (critical priority, fail-closed brute-force protection)
  if (
    fullPath.includes('/auth/') ||
    fullPath.includes('/login') ||
    fullPath.startsWith('/api/v1/sirat')
  ) {
    return {
      workloadClass: 'auth_login',
      serviceId: 'school-auth',
      capabilityId: `${method.toLowerCase()}.auth`,
      priority: 'critical',
      capacityWeight: 1,
      estimatedDbConnections: 1,
      maxExecutionTimeMs: 10_000,
      failClosedOnCoordinatorOutage: true,
      exemptFromTenantQuotas: false,
      allowPublicUnauthenticated: true
    };
  }

  // 7. Database-heavy analytics, reports, exports, and CBT question banks (weight = 3)
  if (
    fullPath.includes('/analytics') ||
    fullPath.includes('/export') ||
    fullPath.includes('/report') ||
    fullPath.includes('/question-bank') ||
    fullPath.includes('/cbt')
  ) {
    return {
      workloadClass: 'database_heavy',
      serviceId: 'curriculum-flow',
      capabilityId: `${method.toLowerCase()}.db_heavy`,
      priority: 'standard',
      capacityWeight: 3,
      estimatedDbConnections: 2,
      maxExecutionTimeMs: 30_000,
      failClosedOnCoordinatorOutage: false,
      exemptFromTenantQuotas: false,
      allowPublicUnauthenticated: false
    };
  }

  // 8. Public read-only endpoints (homepage, landing pages, public career listings, public commercial catalog)
  if (
    method === 'GET' &&
    (fullPath.includes('/public/') ||
      fullPath.startsWith('/api/v1/homepage') ||
      fullPath.startsWith('/api/v1/landing') ||
      fullPath.startsWith('/api/v1/catalog') ||
      fullPath.startsWith('/api/v1/commercial/catalog'))
  ) {
    return {
      workloadClass: 'public_read',
      serviceId: 'curriculum-public',
      capabilityId: 'get.public',
      priority: 'standard',
      capacityWeight: 1,
      estimatedDbConnections: 0,
      maxExecutionTimeMs: 10_000,
      failClosedOnCoordinatorOutage: false,
      exemptFromTenantQuotas: false,
      allowPublicUnauthenticated: true
    };
  }

  // 9. Standard state-mutating API writes (weight = 2)
  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
    return {
      workloadClass: 'standard_write',
      serviceId: 'curriculum-flow',
      capabilityId: `${method.toLowerCase()}.api_write`,
      priority: 'normal',
      capacityWeight: 2,
      estimatedDbConnections: 1,
      maxExecutionTimeMs: 20_000,
      failClosedOnCoordinatorOutage: false,
      exemptFromTenantQuotas: false,
      allowPublicUnauthenticated: false
    };
  }

  // 10. Lightweight read operations (e.g., attendance lookup, profile fetch — weight = 1)
  return {
    workloadClass: 'lightweight_read',
    serviceId: 'curriculum-flow',
    capabilityId: 'get.api_read',
    priority: 'normal',
    capacityWeight: 1,
    estimatedDbConnections: 1,
    maxExecutionTimeMs: 12_000,
    failClosedOnCoordinatorOutage: false,
    exemptFromTenantQuotas: false,
    allowPublicUnauthenticated: false
  };
}

/**
 * Extracts caller-supplied untrusted tenant candidates strictly for forgery detection.
 * NEVER used as authoritative identity.
 */
function extractUntrustedTenantCandidates(req: Request): string[] {
  const candidates: string[] = [];
  const headerVal = req.headers['x-tenant-id'];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    candidates.push(headerVal.trim());
  }
  const queryVal = req.query?.tenantId;
  if (typeof queryVal === 'string' && queryVal.trim()) {
    candidates.push(queryVal.trim());
  }
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body === 'object' && !Array.isArray(body) && typeof body.tenantId === 'string' && body.tenantId.trim()) {
    candidates.push(body.tenantId.trim());
  }
  return candidates;
}

/**
 * Authoritative Express middleware integrating CS-TAME into the real request execution path.
 * Mounted at the top of `/api` in `server.ts` so NO business route can bypass CS-TAME.
 */
export function createAuthoritativeCsTameGatewayMiddleware(
  options: AuthoritativeCsTameGatewayOptions
): RequestHandler {
  const serviceName = options.serviceName || process.env.K_SERVICE || 'unified-backend';

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'OPTIONS') {
      next();
      return;
    }

    // Prevent double-gating if a nested router also invokes CS-TAME on the same request
    if (req.csTameGoverned === true) {
      next();
      return;
    }

    const classification = classifyRequestWorkload(req);
    res.setHeader('X-CS-TAME-Workload-Class', classification.workloadClass);
    res.setHeader('X-CS-TAME-Service', serviceName);

    if (classification.exemptFromTenantQuotas) {
      req.csTameGoverned = true;
      req.csTameWorkloadClass = classification.workloadClass;
      next();
      return;
    }

    void (async () => {
      const correlationId =
        req.correlationId ||
        (typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id'].trim()) ||
        `tame_${randomUUID()}`;

      // Stage 1 & 2: Resolve authoritative identity ONLY from verified server-side context or signed token
      let verifiedTenantId: string | null = null;
      let verifiedRole: string | undefined;
      let verifiedUserId: string | undefined;
      let verifiedInstanceId: string | undefined;

      const trusted = req.trustedTenantContext as VerifiedTenantPrincipal | undefined;
      if (trusted?.tenantId) {
        verifiedTenantId = trusted.role === 'super_admin' ? 'platform-control-plane' : trusted.tenantId;
        verifiedRole = trusted.role;
        verifiedUserId = trusted.userId || trusted.email;
        verifiedInstanceId = trusted.applicationInstanceId;
      } else {
        const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        if (token) {
          const verification = options.verifyBearerToken(token);
          if (verification.valid && verification.context?.tenantId) {
            verifiedRole = verification.context.role;
            verifiedTenantId =
              verification.context.role === 'super_admin'
                ? 'platform-control-plane'
                : verification.context.tenantId;
            verifiedUserId = verification.context.userId || verification.context.email;
            verifiedInstanceId = verification.context.applicationInstanceId;
          }
        }
      }

      // Stage 3: Reject forged tenant substitution (header, query, or body disagrees with verified tenant)
      if (verifiedTenantId && verifiedRole !== 'super_admin') {
        const untrustedCandidates = extractUntrustedTenantCandidates(req);
        for (const candidate of untrustedCandidates) {
          if (candidate.toLowerCase() !== verifiedTenantId.toLowerCase()) {
            await options.manager.repository.recordEvent({
              eventType: 'forged_header_rejected',
              severity: 'critical',
              platformId: DEFAULT_PLATFORM_ID,
              tenantId: verifiedTenantId,
              applicationInstanceId: verifiedInstanceId ?? null,
              serviceId: classification.serviceId,
              capabilityId: classification.capabilityId,
              enforcementKey: `forged:${verifiedTenantId}:${classification.serviceId}`,
              condition: null,
              correlationId,
              actorUserId: verifiedUserId ?? null,
              details: {
                verifiedTenantId,
                forgedCandidateTenantId: candidate,
                workloadClass: classification.workloadClass,
                path: (req.originalUrl || req.path).split('?')[0]
              }
            });
            res.status(403).json({
              success: false,
              code: 'FORGED_TENANT_IDENTITY',
              error: 'Supplied tenant identifier does not match verified server-side tenant membership.',
              correlationId,
              timestamp: new Date().toISOString()
            });
            return;
          }
        }
      }

      // Never trust raw x-tenant-id / query / body when unauthenticated; isolate unauthenticated traffic by IP bucket
      const effectiveTenantId =
        verifiedTenantId ||
        `unauthenticated-ip-${(req.ip || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const effectiveInstanceId = verifiedInstanceId || 'global';
      const contentLength = Number(req.headers['content-length'] || 0);
      const startedAt = Date.now();

      // Stages 5–8: Evaluate tenant policy, Cloud SQL budget, weighted rate limit & distributed concurrency lease
      const lease = await options.manager.evaluateAndAcquire({
        dimensions: {
          platformId: DEFAULT_PLATFORM_ID,
          tenantId: effectiveTenantId,
          applicationInstanceId: effectiveInstanceId,
          serviceId: classification.serviceId,
          capabilityId: classification.capabilityId
        },
        priority: classification.priority,
        workloadClass: classification.workloadClass,
        capacityWeight: classification.capacityWeight,
        maxExecutionTimeMs: classification.maxExecutionTimeMs,
        securityCritical: classification.failClosedOnCoordinatorOutage,
        dbConnectionsRequested: classification.estimatedDbConnections,
        idempotencyKey:
          typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key'].trim()
            : undefined,
        requestBytes: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined,
        correlationId,
        actorUserId: verifiedUserId,
        actorRole: verifiedRole,
        endpoint: `${req.method} ${(req.originalUrl || req.path).split('?')[0]}`
      });

      res.setHeader('X-RateLimit-Limit', String(lease.decision.limit));
      res.setHeader('X-RateLimit-Remaining', String(lease.decision.remaining));
      res.setHeader('X-RateLimit-Reset', String(lease.decision.resetAtEpochSeconds));
      res.setHeader('X-CS-TAME-Backend', lease.decision.coordinatorBackend);
      res.setHeader('X-CS-TAME-Weight', String(classification.capacityWeight));
      if (lease.decision.degradedMode) {
        res.setHeader('X-CS-TAME-Degraded', 'true');
      }

      if (!lease.decision.allowed) {
        if (lease.decision.retryAfterSeconds) {
          res.setHeader('Retry-After', String(lease.decision.retryAfterSeconds));
        }
        res.status(lease.decision.httpStatus).json({
          success: false,
          code: lease.decision.condition || 'RATE_LIMIT_EXCEEDED',
          error: lease.decision.reason,
          workloadClass: classification.workloadClass,
          retryAfterSeconds: lease.decision.retryAfterSeconds,
          correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }

      req.csTameGoverned = true;
      req.csTameWorkloadClass = classification.workloadClass;
      req.csTameLeaseId = lease.decision.leaseId;
      req.csTameVerifiedTenantId = verifiedTenantId ?? undefined;

      // Optional safe lease heartbeat renewal for long-running AI/provisioning operations
      let renewTimer: ReturnType<typeof setInterval> | null = null;
      const leaseId = lease.decision.leaseId;
      if (
        options.enableLeaseHeartbeat !== false &&
        leaseId &&
        classification.maxExecutionTimeMs >= 30_000
      ) {
        renewTimer = setInterval(() => {
          void options.manager.coordinator
            .renewConcurrencyLease(
              lease.decision.enforcementKey,
              leaseId,
              30_000
            )
            .catch(() => undefined);
        }, 15_000);
        if (typeof renewTimer.unref === 'function') {
          renewTimer.unref();
        }
      }

      let finalized = false;
      const finalize = () => {
        if (finalized) return;
        finalized = true;
        if (renewTimer) {
          clearInterval(renewTimer);
          renewTimer = null;
        }
        const bytesDownloaded = Number(res.getHeader('content-length') || 0);
        void lease.release({
          statusCode: res.statusCode,
          latencyMs: Date.now() - startedAt,
          bytesDownloaded: Number.isFinite(bytesDownloaded) && bytesDownloaded > 0 ? bytesDownloaded : undefined
        });
      };

      res.once('finish', finalize);
      res.once('close', finalize);
      next();
    })().catch(next);
  };
}

/**
 * Reusable execution wrapper for background workers and internal service jobs so async
 * execution paths CANNOT bypass CS-TAME distributed concurrency & tenant isolation.
 */
export async function executeUnderCsTameWorkerGovernance<T>(
  manager: CsTameGovernanceManager,
  input: {
    readonly tenantId: string;
    readonly applicationInstanceId?: string;
    readonly serviceId: string;
    readonly capabilityId: string;
    readonly workloadClass?: CsTameWorkloadClass;
    readonly capacityWeight?: number;
    readonly dbConnectionsRequested?: number;
    readonly correlationId?: string;
    readonly idempotencyKey?: string;
    readonly actorUserId?: string;
  },
  work: () => Promise<T>
): Promise<T> {
  if (!input.tenantId?.trim()) {
    throw new Error('CS-TAME worker execution requires a verified tenantId.');
  }
  const correlationId = input.correlationId || `worker_${randomUUID()}`;
  const startedAt = Date.now();
  const lease = await manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: input.tenantId.trim(),
      applicationInstanceId: input.applicationInstanceId?.trim() || 'global',
      serviceId: input.serviceId,
      capabilityId: input.capabilityId
    },
    priority: 'background',
    workloadClass: input.workloadClass ?? 'background_worker',
    capacityWeight: input.capacityWeight ?? 2,
    dbConnectionsRequested: input.dbConnectionsRequested ?? 1,
    securityCritical: false,
    correlationId,
    idempotencyKey: input.idempotencyKey,
    actorUserId: input.actorUserId,
    endpoint: `WORKER ${input.serviceId}:${input.capabilityId}`
  });

  if (!lease.decision.allowed) {
    const err = new Error(lease.decision.reason) as Error & { code?: string; httpStatus?: number };
    err.code = lease.decision.condition || 'WORKER_GOVERNANCE_REJECTED';
    err.httpStatus = lease.decision.httpStatus;
    throw err;
  }

  let statusCode = 200;
  try {
    return await work();
  } catch (err) {
    statusCode = 500;
    throw err;
  } finally {
    await lease.release({
      statusCode,
      latencyMs: Date.now() - startedAt
    });
  }
}
