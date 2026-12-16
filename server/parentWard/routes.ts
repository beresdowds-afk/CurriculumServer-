import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { resolveApplicationInstanceIdFromRequest } from '../features/featureLifecycleService';
import { ParentWardSecurityError, ParentWardSecurityHubService } from './parentWardService';

function sendParentWardError(req: Request, res: Response, err: unknown): void {
  if (err instanceof ParentWardSecurityError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'PARENT_WARD_SERVICE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Parent-Ward Security Hub unavailable.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

export interface CreateParentWardRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

export function createParentWardRouter(options: CreateParentWardRouterOptions): Router {
  const router = express.Router();

  const getService = () => {
    const pool = options.getPool();
    if (!pool) {
      throw new ParentWardSecurityError('FEATURE_NOT_ENABLED', 'PostgreSQL persistence is not configured.', 503);
    }
    return new ParentWardSecurityHubService(pool);
  };

  router.get(
    '/parent-ward/my-wards',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubWardsRead),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const wardStudentId = typeof req.query.studentId === 'string' && req.query.studentId.trim()
          ? req.query.studentId.trim()
          : undefined;
        const result = await getService().getMyWardsScopedSummary(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          wardStudentId
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  router.post(
    '/parent-ward/bindings',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubGuardiansBind),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const binding = await getService().bindGuardianIdentity(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          guardianId: String(body.guardianId || ''),
          userId: String(body.userId || ''),
          verificationMethod: String(body.verificationMethod || 'school_admin_verified') as Parameters<ReturnType<typeof getService>['bindGuardianIdentity']>[1]['verificationMethod']
        });
        res.status(201).json({ success: true, binding });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  router.post(
    '/parent-ward/bindings/:bindingId/revoke',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubGuardiansBind),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const binding = await getService().revokeGuardianIdentityBinding(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          bindingId: req.params.bindingId
        });
        res.json({ success: true, binding });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  router.put(
    '/parent-ward/permissions',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubPermissionsManage),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const m = (body.matrix || body) as Record<string, unknown>;
        const record = await getService().upsertWardPermissions(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          guardianId: String(body.guardianId || ''),
          studentId: String(body.studentId || ''),
          matrix: {
            canViewAcademics: m.canViewAcademics !== false,
            canViewAttendance: m.canViewAttendance !== false,
            canViewBehavior: m.canViewBehavior !== false,
            canViewMedicalSummary: Boolean(m.canViewMedicalSummary),
            canViewFinance: m.canViewFinance !== false,
            canReceiveCommunications: m.canReceiveCommunications !== false,
            canManageConsent: Boolean(m.canManageConsent),
            canAuthorizePickup: m.canAuthorizePickup !== false,
            canTriggerEmergencyContact: m.canTriggerEmergencyContact !== false
          },
          relationshipStatus: String(body.relationshipStatus || 'active') as Parameters<ReturnType<typeof getService>['upsertWardPermissions']>[1]['relationshipStatus'],
          validUntil: typeof body.validUntil === 'string' ? body.validUntil : null
        });
        res.json({ success: true, permissionMatrix: record });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  router.post(
    '/parent-ward/delegates',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubPickupPassesIssue),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const delegate = await getService().registerAuthorizedPickupDelegate(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          guardianId: String(body.guardianId || ''),
          studentId: String(body.studentId || ''),
          delegateFullName: String(body.delegateFullName || ''),
          delegateRelationship: String(body.delegateRelationship || ''),
          delegatePhone: String(body.delegatePhone || ''),
          idDocumentType: String(body.idDocumentType || 'National ID'),
          idDocumentLast4: String(body.idDocumentLast4 || '0000'),
          validUntil: typeof body.validUntil === 'string' ? body.validUntil : undefined
        });
        res.status(201).json({ success: true, delegate });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  router.post(
    '/parent-ward/pickup-passes',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubPickupPassesIssue),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const idempotencyKey =
          typeof body.idempotencyKey === 'string'
            ? body.idempotencyKey
            : typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key']
            : `pass_${Date.now()}`;
        const pass = await getService().issuePickupPass(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          guardianId: String(body.guardianId || ''),
          studentId: String(body.studentId || ''),
          pin: String(body.pin || ''),
          ttlMinutes: typeof body.ttlMinutes === 'number' ? body.ttlMinutes : undefined,
          maxUses: typeof body.maxUses === 'number' ? body.maxUses : undefined,
          idempotencyKey
        });
        res.status(201).json({ success: true, pass });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  router.post(
    '/parent-ward/pickup-passes/:passId/revoke',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubPickupPassesRevoke),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const result = await getService().revokePickupPass(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          passId: req.params.passId
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  router.post(
    '/parent-ward/gate/redeem',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubGateVerify),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().redeemPickupPassAtGate(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          gateLocationId: String(body.gateLocationId || ''),
          qrToken: String(body.qrToken || ''),
          pin: String(body.pin || '')
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  router.post(
    '/parent-ward/gate/emergency-release',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.parentHubEmergencyReleaseExecute),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const release = await getService().executeEmergencyRelease(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          studentId: String(body.studentId || ''),
          requestedByName: String(body.requestedByName || ''),
          requestedByPhone: String(body.requestedByPhone || ''),
          relationshipClaim: String(body.relationshipClaim || ''),
          authorizingAdminUserId: String(body.authorizingAdminUserId || ''),
          justification: String(body.justification || '')
        });
        res.status(201).json({ success: true, release });
      } catch (err) {
        sendParentWardError(req, res, err);
      }
    }
  );

  return router;
}
