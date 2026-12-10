import express, { type Request, type Response, type Router } from 'express';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { AuthorizationMiddleware } from './middleware';
import type { AuthorizedPrincipal } from './authorizedPrincipal';
import { PERMISSIONS } from './permissions';
import { CmagOtpError, CmagOtpService } from '../messaging/otpService';
import type { CmagDeliveryEngine } from '../messaging/deliveryEngine';
import {
  SiratAuthError,
  SiratAuthService,
  createSiratWorkerPrincipal
} from './siratAuthService';

export interface SiratRouterDependencies {
  getPool: () => DatabasePool;
  isConfigured: () => boolean;
  getDeliveryEngine?: () => CmagDeliveryEngine;
  authorizationMiddleware: AuthorizationMiddleware;
  serviceOverride?: SiratAuthService;
}

function sendError(req: Request, res: Response, err: unknown): void {
  const correlationId = (req as any).correlationId;
  if (err instanceof SiratAuthError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  if (err instanceof CmagOtpError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(500).json({
    success: false,
    error: 'An unexpected authentication error occurred.',
    code: 'SIRAT_INTERNAL_ERROR',
    correlationId,
    timestamp: new Date().toISOString()
  });
}

function sendOk(req: Request, res: Response, data: unknown, status = 200): void {
  res.status(status).json({
    success: true,
    data,
    correlationId: (req as any).correlationId,
    timestamp: new Date().toISOString()
  });
}

function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

export function createSiratAuthRouter(deps: SiratRouterDependencies): {
  router: Router;
  getService: () => SiratAuthService;
} {
  const router = express.Router();
  let cachedService: SiratAuthService | undefined = deps.serviceOverride;

  const getService = (): SiratAuthService => {
    if (!cachedService) {
      const pool = deps.getPool();
      const otpService = deps.getDeliveryEngine
        ? new CmagOtpService(pool, deps.getDeliveryEngine())
        : undefined;
      cachedService = new SiratAuthService({ pool, otpService });
    }
    return cachedService;
  };

  const requireDb: express.RequestHandler = (req, res, next) => {
    if (!deps.isConfigured() && !deps.serviceOverride) {
      res.status(503).json({
        success: false,
        error: 'Authentication persistence is temporarily unavailable.',
        code: 'DATABASE_UNAVAILABLE',
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    next();
  };

  // =========================================================================
  // 1. PUBLIC / PRE-SESSION SCHOOL-INSTANCE AUTHENTICATION ENDPOINTS
  // =========================================================================

  router.get('/schools/auth/portal-config', requireDb, async (req, res) => {
    try {
      const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
      const applicationInstanceId =
        typeof req.query.applicationInstanceId === 'string'
          ? req.query.applicationInstanceId.trim()
          : '';
      const data = await getService().getPublicSchoolAuthConfig(tenantId, applicationInstanceId);
      sendOk(req, res, data);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  router.post('/schools/auth/google/instance/start', requireDb, async (req, res) => {
    try {
      const { tenantId, applicationInstanceId, redirectUri, intent } = req.body || {};
      const data = await getService().startGoogleSsoForInstance({
        tenantId: String(tenantId || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        redirectUri: String(redirectUri || ''),
        intent: intent === 'link_account' ? 'link_account' : 'login'
      });
      sendOk(req, res, data);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  router.post('/schools/auth/google/instance/callback', requireDb, async (req, res) => {
    try {
      const { tenantId, applicationInstanceId, state, code, redirectUri } = req.body || {};
      const data = await getService().completeGoogleSsoForInstance({
        tenantId: String(tenantId || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        state: String(state || ''),
        code: String(code || ''),
        redirectUri: String(redirectUri || ''),
        ipAddress: extractClientIp(req),
        userAgent: req.headers['user-agent']
      });
      sendOk(req, res, data);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  router.post('/schools/auth/refresh', requireDb, async (req, res) => {
    try {
      const { tenantId, applicationInstanceId, refreshToken } = req.body || {};
      const data = await getService().rotateRefreshToken({
        tenantId: String(tenantId || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        refreshToken: String(refreshToken || ''),
        ipAddress: extractClientIp(req),
        userAgent: req.headers['user-agent']
      });
      sendOk(req, res, data);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  router.post('/schools/auth/recovery/request', requireDb, async (req, res) => {
    try {
      const { tenantId, applicationInstanceId, email, preferredChannel } = req.body || {};
      const data = await getService().requestPasswordRecovery({
        tenantId: String(tenantId || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        email: String(email || ''),
        preferredChannel,
        ipAddress: extractClientIp(req),
        workerPrincipal: createSiratWorkerPrincipal()
      });
      sendOk(req, res, data);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  router.post('/schools/auth/recovery/complete', requireDb, async (req, res) => {
    try {
      const { tenantId, applicationInstanceId, email, challengeId, code, newPassword } = req.body || {};
      const data = await getService().completePasswordRecovery({
        tenantId: String(tenantId || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        email: String(email || ''),
        challengeId: String(challengeId || ''),
        code: String(code || ''),
        newPassword: String(newPassword || '')
      });
      sendOk(req, res, data);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  router.post('/schools/auth/register', requireDb, async (req, res) => {
    try {
      const { tenantId, applicationInstanceId, fullName, email, password, requestedRole, dateOfBirth } =
        req.body || {};
      const data = await getService().selfRegisterSchoolUser({
        tenantId: String(tenantId || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        fullName: String(fullName || ''),
        email: String(email || ''),
        password: String(password || ''),
        requestedRole: String(requestedRole || ''),
        dateOfBirth: typeof dateOfBirth === 'string' ? dateOfBirth : undefined
      });
      sendOk(req, res, data, 201);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 2. AUTHENTICATED SCHOOL-INSTANCE AUTH MANAGEMENT ENDPOINTS
  // =========================================================================

  router.get(
    '/schools/auth/config',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.authConfigRead),
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const applicationInstanceId =
          typeof req.query.applicationInstanceId === 'string'
            ? req.query.applicationInstanceId.trim()
            : tenant.applicationInstanceId || '';
        const data = await getService().getSchoolAuthConfig(tenant, actor, applicationInstanceId);
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.patch(
    '/schools/auth/config',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.authConfigManage),
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, ...patch } = req.body || {};
        const instanceId = String(applicationInstanceId || tenant.applicationInstanceId || '');
        const data = await getService().updateSchoolAuthConfig(tenant, actor, instanceId, patch);
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/auth/google/link',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.authGoogleLink),
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, idToken, expectedNonce } = req.body || {};
        const data = await getService().linkGoogleIdentity(tenant, actor, {
          applicationInstanceId: String(applicationInstanceId || tenant.applicationInstanceId || ''),
          idToken: String(idToken || ''),
          expectedNonce: String(expectedNonce || '')
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/auth/session/validate',
    requireDb,
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId } = req.body || {};
        const data = await getService().validateInstanceSessionBinding(
          tenant,
          actor,
          String(applicationInstanceId || '')
        );
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/auth/reauthenticate',
    requireDb,
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, password } = req.body || {};
        const data = await getService().reauthenticateSession(tenant, actor, {
          applicationInstanceId: String(applicationInstanceId || tenant.applicationInstanceId || ''),
          password: String(password || '')
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/auth/password/change',
    requireDb,
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, currentPassword, newPassword } = req.body || {};
        const data = await getService().changePassword(tenant, actor, {
          applicationInstanceId: String(applicationInstanceId || tenant.applicationInstanceId || ''),
          currentPassword: String(currentPassword || ''),
          newPassword: String(newPassword || '')
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/schools/auth/custom-roles',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.authConfigRead),
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const applicationInstanceId =
          typeof req.query.applicationInstanceId === 'string'
            ? req.query.applicationInstanceId.trim()
            : tenant.applicationInstanceId || '';
        const data = await getService().listCustomRoles(tenant, actor, applicationInstanceId);
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/auth/custom-roles',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.authRolesCustomManage),
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, roleCode, displayName, description, baseRoleCode, grantedPermissions } =
          req.body || {};
        const data = await getService().createCustomRole(tenant, actor, {
          applicationInstanceId: String(applicationInstanceId || tenant.applicationInstanceId || ''),
          roleCode: String(roleCode || ''),
          displayName: String(displayName || ''),
          description: typeof description === 'string' ? description : undefined,
          baseRoleCode: String(baseRoleCode || ''),
          grantedPermissions: Array.isArray(grantedPermissions) ? grantedPermissions : []
        });
        sendOk(req, res, data, 201);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/schools/auth/guardian/wards',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.guardiansRead),
    async (req, res) => {
      try {
        const tenant = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const actor = (req as any).authorizedPrincipal as AuthorizedPrincipal;
        const applicationInstanceId =
          typeof req.query.applicationInstanceId === 'string'
            ? req.query.applicationInstanceId.trim()
            : tenant.applicationInstanceId || '';
        const data = await getService().getAuthorizedGuardianWards(tenant, actor, applicationInstanceId);
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // =========================================================================
  // 3. CENTRAL IAM PRIVILEGED IDENTITY VERIFICATION BRIDGE (CONTROL PLANE)
  //    Strictly records Central IAM attestation — NEVER issues a school session.
  // =========================================================================

  router.post(
    '/platform/auth/central-iam/verify',
    requireDb,
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const platformPrincipal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const { tenantId, applicationInstanceId, targetEmail, privilegedRole } = req.body || {};
        const data = await getService().verifyCentralIamPrivilegedIdentity({
          platformPrincipal,
          tenantId: String(tenantId || ''),
          applicationInstanceId: String(applicationInstanceId || ''),
          targetEmail: String(targetEmail || ''),
          privilegedRole
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return { router, getService };
}
