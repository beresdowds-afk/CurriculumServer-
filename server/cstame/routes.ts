/**
 * CS-TAME Central Administration & Tenant Traffic Visibility REST API Routers.
 *
 * Namespaces:
 *  - Tenant-facing (school admins — own school ONLY): `/api/v1/server/traffic/*`
 *  - Platform-admin (super_admin ONLY):               `/api/v1/server/admin/traffic/*`
 *
 * Security invariants:
 *  - No school administrator may access `/api/v1/server/admin/traffic/*`.
 *  - No school administrator may inspect or mutate another tenant's records or policy.
 *  - Caller-supplied tenant headers that disagree with verified server-side identity are rejected (403).
 *  - All policy mutations and tenant suspensions are audited in `cs_tame_traffic_events`.
 */

import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import {
  buildCsTameEnforcementKey,
  type CsTameBackgroundJobStatus,
  type CsTamePolicyScope,
  type CsTameWorkloadPriority
} from '../../packages/shared-types/src/cstame';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS, PLATFORM_ADMIN_ROLE } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { CsTamePolicyError, DEFAULT_PLATFORM_ID } from './policyEngine';
import { CsTameQueueError } from './workloadScheduler';
import {
  CsTameGovernanceManager,
  getDefaultCsTameManager
} from './trafficGovernanceManager';

export interface CreateCsTameRoutersOptions {
  readonly manager?: CsTameGovernanceManager;
  readonly getPool?: () => DatabasePool | undefined;
  readonly authorizationMiddleware?: Pick<
    AuthorizationMiddleware,
    'platformAdministrator' | 'activeMembership' | 'requirePermission'
  >;
  readonly resolveCaller?: (req: Request) => {
    authenticated: boolean;
    userId: string;
    role: string;
    tenantId: string | null;
    applicationInstanceId?: string | null;
    isPlatformAdmin: boolean;
    permissions?: readonly string[];
    principal?: VerifiedTenantPrincipal;
  };
}

function getCorrelationId(req: Request): string {
  const existing = req.correlationId;
  if (typeof existing === 'string' && existing.trim()) return existing.trim();
  const hdr = req.headers['x-correlation-id'];
  if (typeof hdr === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(hdr.trim())) return hdr.trim();
  return `tame_${randomUUID()}`;
}

function defaultResolveCaller(req: Request) {
  const reqAny = req as Request & {
    trustedTenantContext?: VerifiedTenantPrincipal;
    authorizedPrincipal?: AuthorizedPrincipal;
    tenantContext?: { userId?: string; email?: string; role?: string; tenantId?: string; applicationInstanceId?: string };
  };
  const trusted = reqAny.trustedTenantContext;
  const authPrincipal = reqAny.authorizedPrincipal;
  const fallback = reqAny.tenantContext;

  const role = String(trusted?.role || authPrincipal?.roles?.[0] || fallback?.role || '');
  const userId = String(trusted?.userId || authPrincipal?.userId || fallback?.userId || fallback?.email || '');
  const tenantId =
    role === PLATFORM_ADMIN_ROLE
      ? null
      : (trusted?.tenantId || authPrincipal?.tenantId || fallback?.tenantId || null);
  const permissions = authPrincipal
    ? [...new Set(authPrincipal.grants.flatMap(g => g.permissions))]
    : role === PLATFORM_ADMIN_ROLE
    ? ['*']
    : [];

  return {
    authenticated: Boolean(userId || role),
    userId: userId || 'anonymous',
    role,
    tenantId,
    applicationInstanceId: req.applicationInstanceId || trusted?.applicationInstanceId || fallback?.applicationInstanceId || null,
    isPlatformAdmin: Boolean(role === PLATFORM_ADMIN_ROLE && (trusted || fallback)),
    permissions,
    principal: trusted
  };
}

function sendCsTameError(res: Response, err: unknown, correlationId: string): void {
  if (err instanceof CsTamePolicyError || err instanceof CsTameQueueError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(500).json({
    success: false,
    code: 'CSTAME_INTERNAL_ERROR',
    error: err instanceof Error ? err.message : 'CS-TAME operation failed.',
    correlationId,
    timestamp: new Date().toISOString()
  });
}

export function createCsTameRouters(options: CreateCsTameRoutersOptions = {}): {
  tenantRouter: Router;
  adminRouter: Router;
  manager: CsTameGovernanceManager;
} {
  const manager = options.manager ?? getDefaultCsTameManager(options.getPool?.());
  const resolveCaller = options.resolveCaller ?? defaultResolveCaller;

  // Middleware: require authenticated platform administrator (super_admin ONLY)
  const requirePlatformAdmin = (req: Request, res: Response, next: NextFunction) => {
    if (options.authorizationMiddleware && !options.resolveCaller) {
      options.authorizationMiddleware.platformAdministrator(req, res, next);
      return;
    }
    const caller = resolveCaller(req);
    const correlationId = getCorrelationId(req);
    if (!caller.authenticated) {
      res.status(401).json({
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Platform administrator authentication is required.',
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    if (!caller.isPlatformAdmin) {
      res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        error: 'Platform administrator authorization is required for central traffic controls.',
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    next();
  };

  // Middleware: require authenticated school tenant user (with permission)
  const requireTenantTrafficRead = (permission: string) => (req: Request, res: Response, next: NextFunction) => {
    if (options.authorizationMiddleware && !options.resolveCaller) {
      options.authorizationMiddleware.requirePermission(permission)(req, res, next);
      return;
    }
    const caller = resolveCaller(req);
    const correlationId = getCorrelationId(req);
    if (!caller.authenticated) {
      res.status(401).json({
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Authentication is required to inspect school traffic records.',
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    if (caller.isPlatformAdmin) {
      next();
      return;
    }
    if (!caller.tenantId) {
      res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        error: 'A verified tenant identity is required.',
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    if (
      caller.permissions &&
      caller.permissions.length > 0 &&
      !caller.permissions.includes('*') &&
      !caller.permissions.includes(permission)
    ) {
      res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        error: `Missing required permission '${permission}'.`,
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    next();
  };

  /**
   * Enforces strict tenant isolation on tenant-facing endpoints:
   * rejects any query/header tenantId that does not match the caller's verified tenantId.
   */
  const resolveVerifiedTenantScope = async (
    req: Request,
    res: Response,
    correlationId: string
  ): Promise<{ tenantId: string; userId: string; principal?: VerifiedTenantPrincipal } | null> => {
    const caller = resolveCaller(req);
    const queryTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
    const headerTenant = typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'].trim() : '';

    if (caller.isPlatformAdmin) {
      const target = queryTenant || headerTenant || 'platform-control-plane';
      return { tenantId: target, userId: caller.userId, principal: caller.principal };
    }

    const verifiedTenantId = caller.tenantId;
    if (!verifiedTenantId) {
      res.status(403).json({
        success: false,
        code: 'TENANT_ISOLATION_VIOLATION',
        error: 'Verified tenant context is required.',
        correlationId,
        timestamp: new Date().toISOString()
      });
      return null;
    }

    for (const candidate of [queryTenant, headerTenant].filter(Boolean)) {
      if (candidate.toLowerCase() !== verifiedTenantId.toLowerCase()) {
        await manager.repository.recordEvent({
          eventType: 'cross_tenant_attempt_blocked',
          severity: 'critical',
          platformId: DEFAULT_PLATFORM_ID,
          tenantId: verifiedTenantId,
          applicationInstanceId: caller.applicationInstanceId ?? null,
          serviceId: 'cs-tame-api',
          capabilityId: 'tenant.traffic.read',
          enforcementKey: `api:cross-tenant:${verifiedTenantId}`,
          condition: null,
          correlationId,
          actorUserId: caller.userId,
          details: { verifiedTenantId, attemptedTenantId: candidate, path: req.originalUrl || req.path }
        });
        res.status(403).json({
          success: false,
          code: 'CROSS_TENANT_FORBIDDEN',
          error: 'Cross-tenant traffic access is strictly forbidden.',
          correlationId,
          timestamp: new Date().toISOString()
        });
        return null;
      }
    }

    return { tenantId: verifiedTenantId, userId: caller.userId, principal: caller.principal };
  };

  // ===========================================================================
  // 1. TENANT-FACING ROUTER: `/api/v1/server/traffic/*`
  // ===========================================================================
  const tenantRouter = express.Router();
  tenantRouter.use(express.json({ limit: '128kb' }));

  tenantRouter.get('/health', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const coordinator = await manager.coordinator.checkHealth();
      res.status(coordinator.reachable ? 200 : 503).json({
        success: coordinator.reachable,
        engine: 'CS-TAME',
        coordinator: {
          backend: coordinator.backend,
          reachable: coordinator.reachable,
          circuitState: coordinator.circuitState,
          latencyMs: coordinator.latencyMs
        },
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  tenantRouter.get('/summary', requireTenantTrafficRead(PERMISSIONS.trafficSummaryRead), async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const scope = await resolveVerifiedTenantScope(req, res, correlationId);
      if (!scope) return;
      const instanceId = typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId.trim() : undefined;
      const summary = await manager.getTenantSummary(scope.tenantId, {
        applicationInstanceId: instanceId,
        principal: scope.principal
      });
      res.json({ success: true, data: summary, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  tenantRouter.get('/instances/:instanceId', requireTenantTrafficRead(PERMISSIONS.trafficSummaryRead), async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const scope = await resolveVerifiedTenantScope(req, res, correlationId);
      if (!scope) return;
      const summary = await manager.getTenantSummary(scope.tenantId, {
        applicationInstanceId: req.params.instanceId,
        principal: scope.principal
      });
      res.json({
        success: true,
        data: { applicationInstanceId: req.params.instanceId, ...summary },
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  tenantRouter.get('/policy', requireTenantTrafficRead(PERMISSIONS.trafficPoliciesRead), async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const scope = await resolveVerifiedTenantScope(req, res, correlationId);
      if (!scope) return;
      const effective = await manager.policyEngine.resolveEffectivePolicy({
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: scope.tenantId,
        applicationInstanceId:
          typeof req.query.applicationInstanceId === 'string' && req.query.applicationInstanceId.trim()
            ? req.query.applicationInstanceId.trim()
            : 'global',
        serviceId: typeof req.query.serviceId === 'string' && req.query.serviceId.trim() ? req.query.serviceId.trim() : 'curriculum-flow',
        capabilityId: typeof req.query.capabilityId === 'string' && req.query.capabilityId.trim() ? req.query.capabilityId.trim() : 'http.api'
      });
      res.json({ success: true, data: effective, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  tenantRouter.get('/usage', requireTenantTrafficRead(PERMISSIONS.trafficSummaryRead), async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const scope = await resolveVerifiedTenantScope(req, res, correlationId);
      if (!scope) return;
      const limit = Number(req.query.limit) || 100;
      const usage = await manager.repository.listConsumption({ tenantId: scope.tenantId, limit }, scope.principal);
      res.json({ success: true, data: usage, count: usage.length, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  tenantRouter.get('/events', requireTenantTrafficRead(PERMISSIONS.trafficSummaryRead), async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const scope = await resolveVerifiedTenantScope(req, res, correlationId);
      if (!scope) return;
      const limit = Number(req.query.limit) || 100;
      const events = await manager.repository.listEvents({ tenantId: scope.tenantId, limit }, scope.principal);
      res.json({ success: true, data: events, count: events.length, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  tenantRouter.get('/jobs', requireTenantTrafficRead(PERMISSIONS.trafficSummaryRead), async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const scope = await resolveVerifiedTenantScope(req, res, correlationId);
      if (!scope) return;
      const status = (typeof req.query.status === 'string' ? req.query.status : 'all') as CsTameBackgroundJobStatus | 'all';
      const jobs = await manager.repository.listJobs({ tenantId: scope.tenantId, status, limit: 200 }, scope.principal);
      res.json({ success: true, data: jobs, count: jobs.length, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  tenantRouter.post('/jobs', requireTenantTrafficRead(PERMISSIONS.trafficSummaryRead), async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const scope = await resolveVerifiedTenantScope(req, res, correlationId);
      if (!scope) return;
      const body = (req.body || {}) as Record<string, unknown>;
      // Prevent tenants from submitting 'critical' control-plane priority
      const rawPriority = typeof body.priority === 'string' ? body.priority : 'background';
      const safePriority: CsTameWorkloadPriority =
        rawPriority === 'critical' ? 'normal' : (rawPriority as CsTameWorkloadPriority);

      const job = await manager.scheduler.enqueue({
        tenantId: scope.tenantId,
        applicationInstanceId: typeof body.applicationInstanceId === 'string' ? body.applicationInstanceId : undefined,
        serviceId: typeof body.serviceId === 'string' ? body.serviceId : 'background-workers',
        capabilityId: typeof body.capabilityId === 'string' ? body.capabilityId : 'background.task',
        jobType: typeof body.jobType === 'string' ? body.jobType : '',
        priority: safePriority,
        payload: body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : {},
        idempotencyKey:
          typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key']
            : typeof body.idempotencyKey === 'string'
            ? body.idempotencyKey
            : undefined,
        correlationId,
        createdBy: scope.userId
      });
      res.status(202).json({ success: true, data: job, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  tenantRouter.post('/jobs/:jobId/cancel', requireTenantTrafficRead(PERMISSIONS.trafficSummaryRead), async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const scope = await resolveVerifiedTenantScope(req, res, correlationId);
      if (!scope) return;
      const job = await manager.scheduler.cancelJob(req.params.jobId, scope.tenantId);
      res.json({ success: true, data: job, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  // ===========================================================================
  // 2. PLATFORM ADMINISTRATOR ROUTER: `/api/v1/server/admin/traffic/*`
  // ===========================================================================
  const adminRouter = express.Router();
  adminRouter.use(express.json({ limit: '256kb' }));
  adminRouter.use(requirePlatformAdmin);

  adminRouter.get('/health', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const coordinator = await manager.coordinator.checkHealth();
      const physical = manager.policyEngine.getPhysicalCapacity();
      res.status(coordinator.reachable ? 200 : 503).json({
        success: coordinator.reachable,
        engine: 'CS-TAME',
        replicaId: manager.replicaId,
        coordinator,
        physicalCapacity: physical,
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/overview', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const overview = await manager.getPlatformOverview();
      res.json({ success: true, data: overview, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/metrics', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const [overview, queueStats] = await Promise.all([
        manager.getPlatformOverview(),
        manager.scheduler.getQueueStats()
      ]);
      res.json({
        success: true,
        data: {
          overview,
          latencyMs: manager.intelligence.getPlatformLatencyPercentiles(),
          totals: manager.intelligence.getTotals(),
          endpoints: manager.intelligence.getEndpointBreakdown(),
          queue: queueStats,
          physicalCapacity: manager.policyEngine.getPhysicalCapacity()
        },
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/tenants/:tenantId/summary', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const summary = await manager.getTenantSummary(req.params.tenantId);
      res.json({ success: true, data: summary, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/instances/:instanceId/summary', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const tenantId = typeof req.query.tenantId === 'string' && req.query.tenantId.trim()
        ? req.query.tenantId.trim()
        : 'platform-control-plane';
      const summary = await manager.getTenantSummary(tenantId, {
        applicationInstanceId: req.params.instanceId
      });
      res.json({
        success: true,
        data: { applicationInstanceId: req.params.instanceId, ...summary },
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/policies', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const policies = await manager.repository.listPolicies({
        tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined,
        scope: typeof req.query.scope === 'string' ? req.query.scope : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined
      });
      res.json({ success: true, data: policies, count: policies.length, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.post('/policies', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const caller = resolveCaller(req);
      const body = (req.body || {}) as Record<string, unknown>;
      const policy = await manager.policyEngine.createOrVersionPolicy({
        scope: body.scope as CsTamePolicyScope,
        platformId: typeof body.platformId === 'string' ? body.platformId : DEFAULT_PLATFORM_ID,
        tenantId: typeof body.tenantId === 'string' ? body.tenantId : null,
        applicationInstanceId: typeof body.applicationInstanceId === 'string' ? body.applicationInstanceId : null,
        serviceId: typeof body.serviceId === 'string' ? body.serviceId : null,
        capabilityId: typeof body.capabilityId === 'string' ? body.capabilityId : null,
        subscriptionTier: typeof body.subscriptionTier === 'string' ? body.subscriptionTier : null,
        deploymentModel: typeof body.deploymentModel === 'string' ? (body.deploymentModel as Parameters<typeof manager.policyEngine.createOrVersionPolicy>[0]['deploymentModel']) : undefined,
        status: typeof body.status === 'string' ? (body.status as Parameters<typeof manager.policyEngine.createOrVersionPolicy>[0]['status']) : 'active',
        defaultPriority: typeof body.defaultPriority === 'string' ? (body.defaultPriority as CsTameWorkloadPriority) : undefined,
        quotas: body.quotas && typeof body.quotas === 'object' ? (body.quotas as Parameters<typeof manager.policyEngine.createOrVersionPolicy>[0]['quotas']) : undefined,
        noisyNeighbour: body.noisyNeighbour && typeof body.noisyNeighbour === 'object' ? (body.noisyNeighbour as Parameters<typeof manager.policyEngine.createOrVersionPolicy>[0]['noisyNeighbour']) : undefined,
        failClosedOnCoordinatorOutage:
          typeof body.failClosedOnCoordinatorOutage === 'boolean' ? body.failClosedOnCoordinatorOutage : undefined,
        effectiveFrom: typeof body.effectiveFrom === 'string' ? body.effectiveFrom : undefined,
        effectiveUntil: typeof body.effectiveUntil === 'string' ? body.effectiveUntil : null,
        actorUserId: caller.userId
      });

      await manager.repository.recordEvent({
        eventType: policy.version === 1 ? 'policy_created' : 'policy_updated',
        severity: 'info',
        platformId: policy.platformId,
        tenantId: policy.tenantId,
        applicationInstanceId: policy.applicationInstanceId,
        serviceId: policy.serviceId || 'cs-tame-admin',
        capabilityId: policy.capabilityId,
        enforcementKey: buildCsTameEnforcementKey({
          platformId: policy.platformId,
          tenantId: policy.tenantId || 'platform-control-plane',
          applicationInstanceId: policy.applicationInstanceId || 'global',
          serviceId: policy.serviceId || 'all',
          capabilityId: policy.capabilityId || 'all'
        }),
        condition: null,
        correlationId,
        actorUserId: caller.userId,
        details: { policyId: policy.policyId, scope: policy.scope, version: policy.version, status: policy.status }
      });

      res.status(201).json({ success: true, data: policy, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.post('/tenants/:tenantId/suspend', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const caller = resolveCaller(req);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
      const policy = await manager.policyEngine.suspendTenant(req.params.tenantId, reason, caller.userId);
      await manager.repository.recordEvent({
        eventType: 'tenant_suspended',
        severity: 'critical',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: req.params.tenantId,
        applicationInstanceId: null,
        serviceId: 'cs-tame-admin',
        capabilityId: 'tenant.suspend',
        enforcementKey: `tenant:${req.params.tenantId}:suspended`,
        condition: 'TENANT_SUSPENDED',
        correlationId,
        actorUserId: caller.userId,
        details: { policyId: policy.policyId, reason }
      });
      res.json({ success: true, data: policy, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.post('/tenants/:tenantId/restore', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const caller = resolveCaller(req);
      const policy = await manager.policyEngine.restoreTenant(req.params.tenantId, caller.userId);
      await manager.repository.recordEvent({
        eventType: 'tenant_restored',
        severity: 'info',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: req.params.tenantId,
        applicationInstanceId: null,
        serviceId: 'cs-tame-admin',
        capabilityId: 'tenant.restore',
        enforcementKey: `tenant:${req.params.tenantId}:restored`,
        condition: null,
        correlationId,
        actorUserId: caller.userId,
        details: { policyId: policy.policyId }
      });
      res.json({ success: true, data: policy, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.post('/routing/resolve', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const hostname = typeof req.body?.hostname === 'string' ? req.body.hostname : '';
      const decision = await manager.router.resolveRoute({
        hostname,
        correlationId,
        verifiedTenantId: typeof req.body?.verifiedTenantId === 'string' ? req.body.verifiedTenantId : undefined,
        clientSuppliedTenantHeader:
          typeof req.body?.clientSuppliedTenantHeader === 'string' ? req.body.clientSuppliedTenantHeader : undefined
      });
      res.status(decision.httpStatus).json({
        success: decision.allowed,
        data: decision,
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/usage', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const usage = await manager.repository.listConsumption({
        tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined,
        applicationInstanceId:
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined,
        limit: Number(req.query.limit) || 100
      });
      res.json({ success: true, data: usage, count: usage.length, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/events', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const events = await manager.repository.listEvents({
        tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined,
        eventType: typeof req.query.eventType === 'string' ? req.query.eventType : undefined,
        limit: Number(req.query.limit) || 100
      });
      res.json({ success: true, data: events, count: events.length, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/recommendations', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const recs = await manager.repository.listRecommendations(Number(req.query.limit) || 50);
      res.json({ success: true, data: recs, count: recs.length, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.post('/forecast', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const report = await manager.intelligence.generateForecastAndRecommendations({
        physical: manager.policyEngine.getPhysicalCapacity(),
        activeConcurrency: manager.noisyNeighbour.getPlatformActiveConcurrency(),
        activeDbConnections: manager.noisyNeighbour.getPlatformDbConnectionsActive(),
        coordinatorBackend: manager.coordinator.backendKind,
        horizonHours: Number(req.body?.horizonHours) || 24,
        examPeriodSurgeFactor: Number(req.body?.examPeriodSurgeFactor) || 1.8
      });
      res.json({ success: true, data: report, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/jobs', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const status = (typeof req.query.status === 'string' ? req.query.status : 'all') as CsTameBackgroundJobStatus | 'all';
      const [jobs, stats] = await Promise.all([
        manager.repository.listJobs({
          tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined,
          status,
          limit: Number(req.query.limit) || 200
        }),
        manager.scheduler.getQueueStats()
      ]);
      res.json({ success: true, data: { jobs, stats }, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  // ===========================================================================
  // Priority 2 — Cloud SQL Telemetry, BigQuery Billing, Config, Fairness, Alerts & Readiness
  // ===========================================================================

  adminRouter.get('/cloudsql/telemetry', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const snapshot = await manager.cloudSqlTelemetry.captureSnapshot();
      res.json({ success: true, data: snapshot, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/billing/status', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const status = manager.billingService.getLastStatus();
      res.json({ success: true, data: status, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.post('/billing/validate', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const validation = await manager.billingService.validateExportSchema();
      res.status(validation.operational ? 200 : 422).json({
        success: validation.operational,
        data: validation,
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.post('/billing/ingest', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const billingPeriod =
        typeof req.body?.billingPeriod === 'string' && /^\d{4}-\d{2}$/.test(req.body.billingPeriod.trim())
          ? req.body.billingPeriod.trim()
          : new Date().toISOString().slice(0, 7);
      const result = await manager.billingService.ingestBillingExport({
        billingPeriod,
        sinceExportTime: typeof req.body?.sinceExportTime === 'string' ? req.body.sinceExportTime : undefined,
        projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined
      });
      res.json({ success: true, data: result, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/billing/attribution', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const billingPeriod =
        typeof req.query.billingPeriod === 'string' && /^\d{4}-\d{2}$/.test(req.query.billingPeriod.trim())
          ? req.query.billingPeriod.trim()
          : new Date().toISOString().slice(0, 7);
      const consumptionRecords = await manager.repository.listConsumption({ limit: 5000 });
      const report = await manager.billingService.generateTransparentCostAttribution({
        billingPeriod,
        consumptionRecords,
        projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined
      });
      res.json({ success: true, data: report, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/config/validation', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      res.status(manager.validatedConfig.valid ? 200 : 422).json({
        success: manager.validatedConfig.valid,
        data: manager.validatedConfig,
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/alerts', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const alerts = await manager.evaluateOperationalAlerts();
      const activeAlerts = alerts.filter(a => a.active);
      res.json({
        success: true,
        data: { alerts, activeCount: activeAlerts.length, totalEvaluated: alerts.length },
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/fairness', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const report = manager.getFairnessReport();
      res.json({ success: true, data: report, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  adminRouter.get('/readiness', async (req: Request, res: Response) => {
    const correlationId = getCorrelationId(req);
    try {
      const report = await manager.buildProductionReadinessReport();
      res.status(report.readinessClassification === 'PRODUCTION_READY' ? 200 : 503).json({
        success: report.readinessClassification === 'PRODUCTION_READY',
        data: report,
        correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      sendCsTameError(res, err, correlationId);
    }
  });

  return { tenantRouter, adminRouter, manager };
}
