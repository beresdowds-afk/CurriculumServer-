import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  IndependentLogisticsError,
  IndependentLogisticsService
} from './independentLogisticsService';

export interface CreateIndependentLogisticsRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof IndependentLogisticsError) {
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
    code: 'INDEPENDENT_LOGISTICS_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Independent logistics service unavailable.',
    correlationId: (req as any).correlationId
  });
}

export function createIndependentLogisticsRouter(
  options: CreateIndependentLogisticsRouterOptions
): Router {
  const router = express.Router();

  const requireService = (res: Response): IndependentLogisticsService | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
      return null;
    }
    return new IndependentLogisticsService(pool);
  };

  router.get(
    '/logistics/independent/gate/readiness',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.logisticsGateRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const readiness = await service.getGateSecurityReadiness(principal, String(req.query.schoolId || ''));
        res.json({ success: true, readiness });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/logistics/independent/gate/handoff',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.logisticsGateManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const handoff = await service.recordParentHubGateHandoff(principal, {
          schoolId: String(req.body?.schoolId || ''),
          studentId: String(req.body?.studentId || ''),
          pickupPassId: String(req.body?.pickupPassId || ''),
          gateCheckpoint: String(req.body?.gateCheckpoint || ''),
          verificationMethod: req.body?.verificationMethod || 'qr_pass'
        });
        res.status(201).json({ success: true, handoff });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/logistics/independent/library/quota',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.logisticsLibraryRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const quota = await service.getLibraryStorageQuota(principal, String(req.query.applicationInstanceId || ''));
        res.json({ success: true, quota });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/logistics/independent/boarding/roll-calls',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.logisticsHostelRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const rollCalls = await service.listCurfewRollCalls(
          principal,
          String(req.query.schoolId || ''),
          typeof req.query.rollCallDate === 'string' ? req.query.rollCallDate : undefined
        );
        res.json({ success: true, rollCalls });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/logistics/independent/boarding/roll-calls',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.logisticsHostelManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const rollCall = await service.recordCurfewRollCall(principal, {
          schoolId: String(req.body?.schoolId || ''),
          buildingId: String(req.body?.buildingId || ''),
          rollCallDate: req.body?.rollCallDate,
          curfewTime: String(req.body?.curfewTime || ''),
          studentId: String(req.body?.studentId || ''),
          presenceStatus: req.body?.presenceStatus,
          exeatRequestId: req.body?.exeatRequestId ?? null,
          notes: req.body?.notes
        });
        res.status(201).json({ success: true, rollCall });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/logistics/independent/transport/telemetry/ingest',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.logisticsGpsManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const signatureHex = String(req.headers['x-telemetry-signature'] || req.body?.signatureHex || '').trim();
        const canonicalPayload = JSON.stringify({
          vehicleId: req.body?.vehicleId,
          nonce: req.body?.nonce,
          timestampIso: req.body?.timestampIso,
          latitude: req.body?.latitude,
          longitude: req.body?.longitude
        });
        const result = await service.ingestAuthenticatedTelemetry(principal, {
          vehicleId: String(req.body?.vehicleId || ''),
          nonce: String(req.body?.nonce || ''),
          timestampIso: String(req.body?.timestampIso || ''),
          latitude: Number(req.body?.latitude),
          longitude: Number(req.body?.longitude),
          campusLatitude: Number(req.body?.campusLatitude),
          campusLongitude: Number(req.body?.campusLongitude),
          geofenceRadiusMeters: req.body?.geofenceRadiusMeters !== undefined ? Number(req.body.geofenceRadiusMeters) : undefined,
          routeDeviationThresholdMeters: req.body?.routeDeviationThresholdMeters !== undefined ? Number(req.body.routeDeviationThresholdMeters) : undefined,
          rawBodyForSignature: canonicalPayload,
          signatureHex
        });
        res.status(202).json({ success: true, telemetry: result });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
