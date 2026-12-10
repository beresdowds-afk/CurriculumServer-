import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { ALL_QA_SUITES, QaExecutionEngine, QaExecutionError } from './qaExecutionEngine';

export interface CreateQaRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof QaExecutionError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: (req as any).correlationId
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'QA_ENGINE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Quality Assurance execution engine unavailable.',
    correlationId: (req as any).correlationId
  });
}

export function createQaRouter(options: CreateQaRouterOptions): Router {
  const router = express.Router();

  const requireEngine = (res: Response): QaExecutionEngine | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
      return null;
    }
    return new QaExecutionEngine(pool);
  };

  router.get(
    '/qa/suites',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.qaRunsRead),
    (_req: Request, res: Response) => {
      res.json({ success: true, suites: ALL_QA_SUITES });
    }
  );

  router.get(
    '/qa/runs',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.qaRunsRead),
    async (req: Request, res: Response) => {
      try {
        const engine = requireEngine(res);
        if (!engine) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const runs = await engine.listRuns(
          principal,
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined
        );
        res.json({ success: true, runs });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/qa/runs',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.qaRunsExecute),
    async (req: Request, res: Response) => {
      try {
        const engine = requireEngine(res);
        if (!engine) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const run = await engine.executeRun(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          triggerMode: req.body?.triggerMode,
          targetFeatures: Array.isArray(req.body?.targetFeatures) ? req.body.targetFeatures.map(String) : undefined,
          suites: Array.isArray(req.body?.suites) ? req.body.suites : undefined
        });
        res.status(201).json({ success: true, run });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/qa/runs/:runId',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.qaRunsRead),
    async (req: Request, res: Response) => {
      try {
        const engine = requireEngine(res);
        if (!engine) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const run = await engine.getRunWithChecks(principal, req.params.runId);
        res.json({ success: true, run });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
