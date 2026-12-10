import express, { type Request, type Response } from 'express';
import type { DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { AuthorizedPrincipal } from './authorizedPrincipal';
import type { createAuthorizationMiddleware } from './middleware';
import { CentralOwnershipError, CentralOwnershipService } from './centralOwnershipService';

export interface CentralOwnershipRoutesDependencies {
  getPool: () => DatabasePool | null;
  authorizationMiddleware: ReturnType<typeof createAuthorizationMiddleware>;
  service?: CentralOwnershipService;
}

function sendOk(req: Request, res: Response, data: unknown, status = 200): void {
  res.status(status).json({
    success: true,
    data,
    correlationId: (req as any).correlationId,
    timestamp: new Date().toISOString()
  });
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof CentralOwnershipError) {
    res.status(err.statusCode).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: (req as any).correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Unexpected Central IAM ownership error.';
  res.status(500).json({
    success: false,
    code: 'CENTRAL_OWNERSHIP_INTERNAL_ERROR',
    error: message,
    correlationId: (req as any).correlationId,
    timestamp: new Date().toISOString()
  });
}

export function createCentralOwnershipRouter(deps: CentralOwnershipRoutesDependencies): express.Router {
  const router = express.Router();
  let cachedService: CentralOwnershipService | null = deps.service ?? null;

  const getService = (): CentralOwnershipService => {
    if (cachedService) return cachedService;
    const pool = deps.getPool();
    if (!pool) {
      throw new CentralOwnershipError(
        'DATABASE_UNAVAILABLE',
        'Central IAM School Ownership Registry requires PostgreSQL.',
        503
      );
    }
    cachedService = new CentralOwnershipService(pool);
    return cachedService;
  };

  // ===========================================================================
  // 1. CENTRAL IAM CONTROL PLANE ROUTES (SUPER ADMIN ONLY)
  // ===========================================================================

  router.get(
    '/platform/central-iam/ownership/records',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().listOwnershipRecords(actor);
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/records',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().registerSchoolOwnership(actor, req.body || {});
        sendOk(req, res, data, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/platform/central-iam/ownership/records/:recordId',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().getOwnershipRecordDetail(actor, String(req.params.recordId || ''));
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/records/:recordId/evidence',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().attachOwnershipEvidence(
          actor,
          String(req.params.recordId || ''),
          req.body || {}
        );
        sendOk(req, res, data, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/records/:recordId/representatives',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().addAuthorisedRepresentative(
          actor,
          String(req.params.recordId || ''),
          req.body || {}
        );
        sendOk(req, res, data, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/records/:recordId/verify',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().verifyAndAuthoriseOwnership(
          actor,
          String(req.params.recordId || ''),
          req.body || {}
        );
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/records/:recordId/assertions',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().issueOwnershipAssertion(
          actor,
          String(req.params.recordId || ''),
          req.body || {}
        );
        sendOk(req, res, data, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/records/:recordId/suspend-or-revoke',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().suspendOrRevokeOwnership(
          actor,
          String(req.params.recordId || ''),
          req.body || {}
        );
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/records/:recordId/appointments',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().recordPrivilegedAppointment(
          actor,
          String(req.params.recordId || ''),
          req.body || {}
        );
        sendOk(req, res, data, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/records/:recordId/transfers',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().initiateOwnershipTransfer(
          actor,
          String(req.params.recordId || ''),
          req.body || {}
        );
        sendOk(req, res, data, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/transfers/:transferId/progress',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().verifyTransferStep(
          actor,
          String(req.params.transferId || ''),
          req.body || {}
        );
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/central-iam/ownership/transfers/:transferId/complete',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().completeOwnershipTransfer(
          actor,
          String(req.params.transferId || ''),
          typeof req.body?.completionNotes === 'string' ? req.body.completionNotes : undefined
        );
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/platform/central-iam/ownership/activation-eligibility/:schoolInstanceId',
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const actor = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().evaluateSchoolActivationEligibility(
          actor,
          String(req.params.schoolInstanceId || '')
        );
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // ===========================================================================
  // 2. SCHOOL-INSTANCE IAM OWNERSHIP VERIFICATION & RECONCILIATION ROUTES
  //    Strictly tenant-scoped; school instances can NEVER mutate central records.
  // ===========================================================================

  router.get(
    '/schools/auth/ownership/status',
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const data = await getService().getSchoolLocalOwnershipStatus(tenant, actor);
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/auth/ownership/activate-proprietor',
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const { assertionToken, schoolInstanceId, applicationInstanceId } = req.body || {};
        // Construct internal verified control-plane verification principal strictly for assertion validation
        const systemVerifier = createVerifiedTenantPrincipal({
          valid: true,
          context: {
            tenantId: 'platform-control-plane',
            appId: 'curriculum-server-control-plane',
            schoolName: 'Curriculum Server Control Plane',
            subscriptionTier: 'platform',
            status: 'ACTIVE',
            databaseName: 'db_control_plane',
            storageNamespace: '/storage/control-plane',
            issuer: 'CurriculumServer-ControlPlane',
            audience: 'platform-control-plane',
            role: 'super_admin',
            email: 'central-iam-verifier@curriculumserver.ng',
            userId: 'central-iam-verifier',
            tokenSignature: 'internal-verified-control-plane',
            permissions: [],
            issuedAt: Math.floor(Date.now() / 1000),
            expiresAt: Math.floor(Date.now() / 1000) + 120
          }
        });
        const data = await getService().validateAssertionAndActivateProprietor(systemVerifier, {
          assertionToken: String(assertionToken || ''),
          tenantId: tenant.tenantId,
          schoolInstanceId: String(schoolInstanceId || ''),
          applicationInstanceId: String(applicationInstanceId || tenant.applicationInstanceId || ''),
          localUserId: actor.userId,
          localUserEmail: tenant.email || '',
          localSessionVerified: true
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // Explicit fail-closed rejection if any school instance attempts to declare, transfer, or override ownership locally
  const rejectLocalOwnershipMutation = (req: Request, res: Response) => {
    res.status(403).json({
      success: false,
      code: 'CENTRAL_IAM_OWNERSHIP_AUTHORITY_REQUIRED',
      error:
        'School instances cannot independently declare, modify, transfer, or override authoritative school ownership. All ownership changes must be verified and authorised by Curriculum Server Central IAM.',
      correlationId: (req as any).correlationId,
      timestamp: new Date().toISOString()
    });
  };

  router.all(
    '/schools/auth/ownership/records',
    deps.authorizationMiddleware.activeMembership,
    rejectLocalOwnershipMutation
  );
  router.all(
    '/schools/auth/ownership/records/:recordId',
    deps.authorizationMiddleware.activeMembership,
    rejectLocalOwnershipMutation
  );
  router.all(
    '/schools/auth/ownership/transfer',
    deps.authorizationMiddleware.activeMembership,
    rejectLocalOwnershipMutation
  );
  router.all(
    '/schools/auth/ownership/override',
    deps.authorizationMiddleware.activeMembership,
    rejectLocalOwnershipMutation
  );

  return router;
}
