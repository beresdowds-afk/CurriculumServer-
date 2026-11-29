import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  evaluateAllRemediatedFeaturesReadiness,
  evaluateAuthoritativeFeatureReadiness,
  resolveFeatureDependencyGraph
} from './provisioningReadinessEngine';
import {
  FeatureProvisioningOrchestrator,
  ProvisioningOrchestrationError
} from './provisioningOrchestrator';

export interface CreateProvisioningReadinessRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission' | 'platformAdministrator'>;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof ProvisioningOrchestrationError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
      correlationId: (req as any).correlationId
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'PROVISIONING_ORCHESTRATOR_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Provisioning readiness service unavailable.',
    correlationId: (req as any).correlationId
  });
}

export function createProvisioningReadinessRouter(
  options: CreateProvisioningReadinessRouterOptions
): Router {
  const router = express.Router();

  router.get(
    '/provisioning-readiness/features',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (_req: Request, res: Response) => {
      try {
        const evaluations = await evaluateAllRemediatedFeaturesReadiness({ pool: options.getPool() });
        res.json({ success: true, features: evaluations });
      } catch (err) {
        sendError(_req, res, err);
      }
    }
  );

  router.get(
    '/provisioning-readiness/features/:featureId',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      try {
        const evaluation = await evaluateAuthoritativeFeatureReadiness(req.params.featureId, {
          pool: options.getPool()
        });
        res.json({ success: true, feature: evaluation });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/provisioning-readiness/plan',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    (req: Request, res: Response) => {
      const requestedFeatures = Array.isArray(req.body?.requestedFeatures)
        ? req.body.requestedFeatures.map(String)
        : [];
      const resolution = resolveFeatureDependencyGraph(requestedFeatures);
      res.status(resolution.valid ? 200 : 422).json({ success: resolution.valid, resolution });
    }
  );

  router.get(
    '/provisioning-readiness/runs',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const orchestrator = new FeatureProvisioningOrchestrator(pool);
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const appInstanceId = typeof req.query.applicationInstanceId === 'string'
          ? req.query.applicationInstanceId.trim() || undefined
          : undefined;
        const runs = await orchestrator.listRuns(principal, appInstanceId);
        res.json({ success: true, runs });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/provisioning-readiness/runs',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const orchestrator = new FeatureProvisioningOrchestrator(pool);
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
        const run = await orchestrator.createProvisioningRun(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          requestedFeatures: Array.isArray(req.body?.requestedFeatures) ? req.body.requestedFeatures.map(String) : [],
          featureSettings: req.body?.featureSettings && typeof req.body.featureSettings === 'object' ? req.body.featureSettings : undefined,
          idempotencyKey,
          requiresGcpProjectCreation: Boolean(req.body?.requiresGcpProjectCreation),
          requiresBillingAssociation: Boolean(req.body?.requiresBillingAssociation)
        });
        res.status(201).json({ success: true, run });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/provisioning-readiness/runs/:runId/approve',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const orchestrator = new FeatureProvisioningOrchestrator(pool);
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const decision = req.body?.decision === 'rejected' ? 'rejected' : 'approved';
        const approver = String(req.body?.approverIdentity || principal.email || principal.userId || '');
        const run = await orchestrator.approveRun(principal, req.params.runId, decision, approver);
        res.json({ success: true, run });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/provisioning-readiness/runs/:runId/execute',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const orchestrator = new FeatureProvisioningOrchestrator(pool);
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const run = await orchestrator.executeRun(principal, req.params.runId);
        res.json({ success: true, run });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/provisioning-readiness/runs/:runId/rollback',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const orchestrator = new FeatureProvisioningOrchestrator(pool);
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const run = await orchestrator.rollbackRun(
          principal,
          req.params.runId,
          String(req.body?.reason || 'Rollback requested')
        );
        res.json({ success: true, run });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
