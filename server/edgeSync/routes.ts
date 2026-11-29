import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { HybridEdgeSyncError, HybridEdgeSyncService } from './hybridEdgeSyncService';

export interface CreateHybridEdgeSyncRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof HybridEdgeSyncError) {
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
    code: 'EDGE_SYNC_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Hybrid edge sync service unavailable.',
    correlationId: (req as any).correlationId
  });
}

export function createHybridEdgeSyncRouter(options: CreateHybridEdgeSyncRouterOptions): Router {
  const router = express.Router();

  const requireService = (res: Response): HybridEdgeSyncService | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
      return null;
    }
    return new HybridEdgeSyncService(pool);
  };

  router.get(
    '/edge-sync/nodes',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const nodes = await service.listNodes(
          principal,
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined
        );
        res.json({ success: true, nodes });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/edge-sync/nodes',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncNodesManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const registered = await service.registerNode(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          nodeLabel: String(req.body?.nodeLabel || ''),
          hardwareFingerprint: String(req.body?.hardwareFingerprint || '')
        });
        res.status(201).json({ success: true, ...registered });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/edge-sync/nodes/:nodeId/rotate',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncNodesManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const rotated = await service.rotateNodeCredentials(principal, req.params.nodeId);
        res.json({ success: true, ...rotated });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/edge-sync/nodes/:nodeId/revoke',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncNodesManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const node = await service.revokeNode(principal, req.params.nodeId, String(req.body?.reason || ''));
        res.json({ success: true, node });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/edge-sync/push',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncExecute),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const nodeSecret = String(req.headers['x-edge-node-secret'] || req.body?.nodeSecret || '');
        const signatureHex = typeof req.headers['x-edge-signature'] === 'string'
          ? req.headers['x-edge-signature']
          : undefined;
        const result = await service.pushOfflineMutations(principal, {
          edgeNodeId: String(req.body?.edgeNodeId || ''),
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          nodeSecret,
          payloadSignatureHex: signatureHex,
          rawPayload: signatureHex ? JSON.stringify(req.body?.mutations ?? []) : undefined,
          mutations: Array.isArray(req.body?.mutations) ? req.body.mutations : []
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/edge-sync/pull',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncExecute),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const pulled = await service.pullIncrementalDeltas(principal, {
          edgeNodeId: String(req.query.edgeNodeId || ''),
          applicationInstanceId: String(req.query.applicationInstanceId || ''),
          sinceSequence: Number(req.query.sinceSequence || 0),
          limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined
        });
        res.json({ success: true, ...pulled });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/edge-sync/conflicts',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const conflicts = await service.listConflicts(
          principal,
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined
        );
        res.json({ success: true, conflicts });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/edge-sync/conflicts/:conflictId/resolve',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncConflictsResolve),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const conflict = await service.resolveConflict(principal, req.params.conflictId, {
          resolution: req.body?.resolution,
          mergedPayload: req.body?.mergedPayload,
          notes: req.body?.notes
        });
        res.json({ success: true, conflict });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/edge-sync/health',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.edgeSyncRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const health = await service.getSyncHealth(principal, String(req.query.applicationInstanceId || ''));
        res.json({ success: true, health });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
