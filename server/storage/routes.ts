import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  CentralStorageError,
  CentralStorageService,
  type CentralStorageConsumerModule
} from './centralStorageService';

export interface CreateCentralStorageRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof CentralStorageError) {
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
    code: 'CENTRAL_STORAGE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Central storage service unavailable.',
    correlationId: (req as any).correlationId
  });
}

export function createCentralStorageRouter(options: CreateCentralStorageRouterOptions): Router {
  const router = express.Router();

  const requireService = (res: Response): CentralStorageService | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
      return null;
    }
    return new CentralStorageService(pool);
  };

  router.get(
    '/central-storage/entitlement',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const instanceId = String(req.query.applicationInstanceId || '');
        const summary = await service.getEntitlementSummary(principal, instanceId);
        res.json({ success: true, ...summary });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.put(
    '/central-storage/entitlement',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const entitlement = await service.upsertEntitlement(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          strategy: req.body?.strategy,
          quotaBytes: Number(req.body?.quotaBytes),
          maxSingleFileBytes: Number(req.body?.maxSingleFileBytes),
          retentionDays: req.body?.retentionDays !== undefined ? Number(req.body.retentionDays) : undefined,
          enforceChecksum: req.body?.enforceChecksum,
          enforceMalwareScan: req.body?.enforceMalwareScan,
          allowedConsumerModules: req.body?.allowedConsumerModules
        });
        res.json({ success: true, entitlement });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/entitlement/decommission',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageDecommissionApprove),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const entitlement = await service.approveDecommission(
          principal,
          String(req.body?.applicationInstanceId || ''),
          String(req.body?.approverIdentity || principal.email || principal.userId || ''),
          String(req.body?.reason || '')
        );
        res.json({ success: true, entitlement });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/allocations',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const allocation = await service.createAllocation(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          provider: req.body?.provider,
          bucketOrFolderIdentifier: String(req.body?.bucketOrFolderIdentifier || ''),
          credentialPayloadJson: typeof req.body?.credentialPayloadJson === 'string'
            ? req.body.credentialPayloadJson
            : undefined
        });
        res.status(201).json({ success: true, allocation });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/allocations/:allocationId/rotate-credentials',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const allocation = await service.rotateAllocationCredentials(
          principal,
          req.params.allocationId,
          String(req.body?.credentialPayloadJson || '')
        );
        res.json({ success: true, allocation });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/allocations/:allocationId/suspend',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const allocation = await service.setAllocationSuspension(
          principal,
          req.params.allocationId,
          true,
          typeof req.body?.reason === 'string' ? req.body.reason : undefined
        );
        res.json({ success: true, allocation });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/allocations/:allocationId/restore',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const allocation = await service.setAllocationSuspension(
          principal,
          req.params.allocationId,
          false,
          typeof req.body?.reason === 'string' ? req.body.reason : undefined
        );
        res.json({ success: true, allocation });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/allocations/:allocationId/verify-backup',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const allocation = await service.verifyBackup(
          principal,
          req.params.allocationId,
          String(req.body?.backupArtifactUri || ''),
          String(req.body?.checksumSha256 || '')
        );
        res.json({ success: true, allocation });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/central-storage/objects',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const objects = await service.listObjects(
          principal,
          String(req.query.applicationInstanceId || ''),
          typeof req.query.consumerModule === 'string'
            ? (req.query.consumerModule as CentralStorageConsumerModule)
            : undefined
        );
        res.json({ success: true, objects });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/objects',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageObjectsWrite),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const object = await service.registerObjectUpload(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          allocationId: String(req.body?.allocationId || ''),
          consumerModule: req.body?.consumerModule,
          objectKey: String(req.body?.objectKey || ''),
          fileName: String(req.body?.fileName || ''),
          mimeType: String(req.body?.mimeType || ''),
          sizeBytes: Number(req.body?.sizeBytes),
          sha256Hex: String(req.body?.sha256Hex || '')
        });
        res.status(201).json({ success: true, object });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/objects/:objectId/scan-result',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageObjectsWrite),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const object = await service.recordMalwareScanResult(
          principal,
          req.params.objectId,
          req.body?.scanStatus,
          String(req.body?.scannerEngine || '')
        );
        res.json({ success: true, object });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/central-storage/objects/:objectId/download-authorization',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const authorization = await service.authorizeObjectDownload(principal, req.params.objectId);
        res.json({ success: true, authorization });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/central-storage/objects/:objectId/archive',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.centralStorageObjectsWrite),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const object = await service.archiveObject(principal, req.params.objectId);
        res.json({ success: true, object });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
