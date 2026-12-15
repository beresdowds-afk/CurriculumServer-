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

import type { CsIimeExecutionEngine } from '../csiime/executionEngine';
import type { ShellScriptGovernanceService } from '../csiime/shellScriptGovernanceService';

export interface CreateProvisioningReadinessRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission' | 'platformAdministrator'>;
  getCsIimeEngine?: () => CsIimeExecutionEngine | undefined;
  shellScriptGovernance?: ShellScriptGovernanceService;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof ProvisioningOrchestrationError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
      correlationId: req.correlationId
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'PROVISIONING_ORCHESTRATOR_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Provisioning readiness service unavailable.',
    correlationId: req.correlationId
  });
}

export function createProvisioningReadinessRouter(
  options: CreateProvisioningReadinessRouterOptions
): Router {
  const router = express.Router();
  const buildOrchestrator = (pool: DatabasePool) =>
    new FeatureProvisioningOrchestrator(pool, process.env, {
      csiimeEngine: options.getCsIimeEngine?.() ?? null,
      shellScriptGovernance: options.shellScriptGovernance ?? null
    });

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
        const orchestrator = buildOrchestrator(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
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
        const orchestrator = buildOrchestrator(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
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
        const orchestrator = buildOrchestrator(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const decision = req.body?.decision === 'rejected' ? 'rejected' : 'approved';
        const approver = String(req.body?.approverIdentity || principal.email || principal.userId || '');
        const run = await orchestrator.approveRun(principal, req.params.runId, decision, approver, {
          piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
          targetProjectId: typeof req.body?.targetProjectId === 'string' ? req.body.targetProjectId : null
        });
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
        const orchestrator = buildOrchestrator(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const run = await orchestrator.executeRun(principal, req.params.runId, {
          targetProjectId: typeof req.body?.targetProjectId === 'string' ? req.body.targetProjectId : undefined,
          region: typeof req.body?.region === 'string' ? req.body.region : undefined,
          authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : null,
          piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
          dryRun: Boolean(req.body?.dryRun)
        });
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
        const orchestrator = buildOrchestrator(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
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

  router.post(
    '/provisioning-readiness/scripts/request',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const orchestrator = new FeatureProvisioningOrchestrator(
          pool as DatabasePool,
          process.env,
          {
            csiimeEngine: options.getCsIimeEngine?.() ?? null,
            shellScriptGovernance: options.shellScriptGovernance ?? null
          }
        );
        const result = await orchestrator.requestGovernedScriptExecution(principal, {
          operationKey: req.body?.operationKey,
          operation: req.body?.operation ?? 'dry_run',
          targetEnvironment: req.body?.targetEnvironment ?? 'staging',
          targetResourceScope: String(req.body?.targetResourceScope || ''),
          targetProjectId: typeof req.body?.targetProjectId === 'string' ? req.body.targetProjectId : undefined,
          targetRegion: typeof req.body?.targetRegion === 'string' ? req.body.targetRegion : undefined,
          executionIdentity: typeof req.body?.executionIdentity === 'string' ? req.body.executionIdentity : undefined,
          databaseProvider: req.body?.databaseProvider,
          usesSeparateMigrationCredentials: Boolean(req.body?.usesSeparateMigrationCredentials),
          adoptBeforeCreateVerified: Boolean(req.body?.adoptBeforeCreateVerified),
          approvalRef: typeof req.body?.approvalRef === 'string' ? req.body.approvalRef : null,
          commitSha: typeof req.body?.commitSha === 'string' ? req.body.commitSha : null,
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          evaluateOnly: Boolean(req.body?.evaluateOnly)
        });
        res.status(result.submission ? 202 : 200).json({ success: true, ...result });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
