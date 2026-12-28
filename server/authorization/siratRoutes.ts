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
import type { CsIamIdentityService } from '../scme/csIamIdentityService';

export interface SiratRouterDependencies {
  getPool: () => DatabasePool;
  isConfigured: () => boolean;
  getDeliveryEngine?: () => CmagDeliveryEngine;
  getCsIamService?: () => CsIamIdentityService | undefined;
  authorizationMiddleware: AuthorizationMiddleware;
  serviceOverride?: SiratAuthService;
}

function sendError(req: Request, res: Response, err: unknown): void {
  const correlationId = req.correlationId;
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
    correlationId: req.correlationId,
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

export const SIRAT_SESSION_COOKIE_NAME = 'cf_sirat_session';
export const SIRAT_REFRESH_COOKIE_NAME = 'cf_sirat_refresh';

function isSecureCookieRequest(req: Request): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return false;
}

export function readCookieValue(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(eqIdx + 1).trim());
      } catch {
        return part.slice(eqIdx + 1).trim();
      }
    }
  }
  return '';
}

export function setSiratAuthCookies(
  req: Request,
  res: Response,
  tokens: {
    tenantToken?: string;
    refreshToken?: string;
    expiresAt?: string;
    refreshExpiresAt?: string;
  }
): void {
  const secure = isSecureCookieRequest(req);
  const cookies: string[] = [];
  if (tokens.tenantToken) {
    const maxAge = tokens.expiresAt
      ? Math.max(60, Math.floor((Date.parse(tokens.expiresAt) - Date.now()) / 1000))
      : 3600;
    cookies.push(
      `${SIRAT_SESSION_COOKIE_NAME}=${encodeURIComponent(tokens.tenantToken)}; Path=/api/v1; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
    );
  }
  if (tokens.refreshToken) {
    const refreshMaxAge = tokens.refreshExpiresAt
      ? Math.max(60, Math.floor((Date.parse(tokens.refreshExpiresAt) - Date.now()) / 1000))
      : 604800;
    cookies.push(
      `${SIRAT_REFRESH_COOKIE_NAME}=${encodeURIComponent(tokens.refreshToken)}; Path=/api/v1/schools/auth; HttpOnly; SameSite=Lax; Max-Age=${refreshMaxAge}${secure ? '; Secure' : ''}`
    );
  }
  if (cookies.length > 0) {
    res.append('Set-Cookie', cookies);
  }
}

export function clearSiratAuthCookies(req: Request, res: Response): void {
  const secure = isSecureCookieRequest(req);
  res.append('Set-Cookie', [
    `${SIRAT_SESSION_COOKIE_NAME}=; Path=/api/v1; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`,
    `${SIRAT_REFRESH_COOKIE_NAME}=; Path=/api/v1/schools/auth; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
  ]);
}

function resolveStrictInstanceId(
  tenant: VerifiedTenantPrincipal,
  requestedInstanceId: string | undefined
): string {
  const requested = typeof requestedInstanceId === 'string' ? requestedInstanceId.trim() : '';
  if (tenant.applicationInstanceId && requested && requested !== tenant.applicationInstanceId) {
    throw new SiratAuthError(
      'CROSS_INSTANCE_SESSION_DENIED',
      'Session is bound to another school application instance.',
      403
    );
  }
  return requested || tenant.applicationInstanceId || '';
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
      cachedService = new SiratAuthService({
        pool,
        otpService,
        csIamService: deps.getCsIamService?.()
      });
    }
    return cachedService;
  };

  const requireDb: express.RequestHandler = (req, res, next) => {
    if (!deps.isConfigured() && !deps.serviceOverride) {
      res.status(503).json({
        success: false,
        error: 'Authentication persistence is temporarily unavailable.',
        code: 'DATABASE_UNAVAILABLE',
        correlationId: req.correlationId,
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
      if (intent === 'link_account') {
        throw new SiratAuthError(
          'AUTHENTICATION_REQUIRED',
          'Account linking requires an authenticated school session via /api/v1/schools/auth/google/link/start.',
          401
        );
      }
      const data = await getService().startGoogleSsoForInstance({
        tenantId: String(tenantId || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        redirectUri: String(redirectUri || ''),
        intent: 'login'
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
      setSiratAuthCookies(req, res, {
        tenantToken: data.tenantToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
        refreshExpiresAt: data.refreshExpiresAt
      });
      sendOk(req, res, data);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  router.post('/schools/auth/refresh', requireDb, async (req, res) => {
    try {
      const { tenantId, applicationInstanceId, refreshToken } = req.body || {};
      const effectiveRefreshToken =
        (typeof refreshToken === 'string' && refreshToken.trim()) ||
        readCookieValue(req.headers.cookie, SIRAT_REFRESH_COOKIE_NAME);
      const data = await getService().rotateRefreshToken({
        tenantId: String(tenantId || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        refreshToken: effectiveRefreshToken,
        ipAddress: extractClientIp(req),
        userAgent: req.headers['user-agent']
      });
      setSiratAuthCookies(req, res, {
        tenantToken: data.tenantToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
        refreshExpiresAt: data.refreshExpiresAt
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
      clearSiratAuthCookies(req, res);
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

  router.post('/schools/auth/first-admin/onboard', requireDb, async (req, res) => {
    try {
      const {
        invitationToken,
        applicationInstanceId,
        password,
        centralOwnershipAssertionToken,
        schoolInstanceId
      } = req.body || {};
      const data = await getService().completeFirstAdministratorOnboarding({
        invitationToken: String(invitationToken || ''),
        applicationInstanceId: String(applicationInstanceId || ''),
        password: String(password || ''),
        centralOwnershipAssertionToken:
          typeof centralOwnershipAssertionToken === 'string' ? centralOwnershipAssertionToken : undefined,
        schoolInstanceId: typeof schoolInstanceId === 'string' ? schoolInstanceId : undefined
      });
      // First-administrator onboarding NEVER issues a school session or activates the instance.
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const applicationInstanceId = resolveStrictInstanceId(
          tenant,
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined
        );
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, ...patch } = req.body || {};
        const instanceId = resolveStrictInstanceId(
          tenant,
          typeof applicationInstanceId === 'string' ? applicationInstanceId : undefined
        );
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, idToken, expectedNonce } = req.body || {};
        const instanceId = resolveStrictInstanceId(
          tenant,
          typeof applicationInstanceId === 'string' ? applicationInstanceId : undefined
        );
        const data = await getService().linkGoogleIdentity(tenant, actor, {
          applicationInstanceId: instanceId,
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
    '/schools/auth/google/link/start',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.authGoogleLink),
    async (req, res) => {
      try {
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, redirectUri } = req.body || {};
        const instanceId = resolveStrictInstanceId(
          tenant,
          typeof applicationInstanceId === 'string' ? applicationInstanceId : undefined
        );
        const data = await getService().startAuthenticatedGoogleLink(tenant, actor, {
          applicationInstanceId: instanceId,
          redirectUri: String(redirectUri || '')
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/schools/auth/google/link/complete',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.authGoogleLink),
    async (req, res) => {
      try {
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, state, code, redirectUri } = req.body || {};
        const instanceId = resolveStrictInstanceId(
          tenant,
          typeof applicationInstanceId === 'string' ? applicationInstanceId : undefined
        );
        const data = await getService().completeAuthenticatedGoogleLink(tenant, actor, {
          applicationInstanceId: instanceId,
          state: String(state || ''),
          code: String(code || ''),
          redirectUri: String(redirectUri || '')
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/schools/auth/identities',
    requireDb,
    deps.authorizationMiddleware.activeMembership,
    async (req, res) => {
      try {
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const instanceId = resolveStrictInstanceId(
          tenant,
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined
        );
        const data = await getService().listExternalIdentities(tenant, actor, instanceId);
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.delete(
    '/schools/auth/google/link/:identityId',
    requireDb,
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.authGoogleLink),
    async (req, res) => {
      try {
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const requestedInstanceId =
          typeof req.query.applicationInstanceId === 'string'
            ? req.query.applicationInstanceId
            : typeof req.body?.applicationInstanceId === 'string'
              ? req.body.applicationInstanceId
              : undefined;
        const instanceId = resolveStrictInstanceId(tenant, requestedInstanceId);
        const data = await getService().unlinkGoogleIdentity(tenant, actor, {
          applicationInstanceId: instanceId,
          identityId: String(req.params.identityId || ''),
          reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, password } = req.body || {};
        const instanceId = resolveStrictInstanceId(
          tenant,
          typeof applicationInstanceId === 'string' ? applicationInstanceId : undefined
        );
        const data = await getService().reauthenticateSession(tenant, actor, {
          applicationInstanceId: instanceId,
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, currentPassword, newPassword } = req.body || {};
        const instanceId = resolveStrictInstanceId(
          tenant,
          typeof applicationInstanceId === 'string' ? applicationInstanceId : undefined
        );
        const data = await getService().changePassword(tenant, actor, {
          applicationInstanceId: instanceId,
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const applicationInstanceId = resolveStrictInstanceId(
          tenant,
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined
        );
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const { applicationInstanceId, roleCode, displayName, description, baseRoleCode, grantedPermissions } =
          req.body || {};
        const instanceId = resolveStrictInstanceId(
          tenant,
          typeof applicationInstanceId === 'string' ? applicationInstanceId : undefined
        );
        const data = await getService().createCustomRole(tenant, actor, {
          applicationInstanceId: instanceId,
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
        const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actor = req.authorizedPrincipal as AuthorizedPrincipal;
        const applicationInstanceId = resolveStrictInstanceId(
          tenant,
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined
        );
        const data = await getService().getAuthorizedGuardianWards(tenant, actor, applicationInstanceId);
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  // =========================================================================
  // 3. CENTRAL IAM PRIVILEGED IDENTITY VERIFICATION & SIRAT READINESS (CONTROL PLANE)
  //    Strictly records Central IAM attestation / evaluates readiness — NEVER issues a school session.
  // =========================================================================

  router.post(
    '/platform/auth/central-iam/verify',
    requireDb,
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const platformPrincipal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const {
          tenantId,
          applicationInstanceId,
          targetEmail,
          privilegedRole,
          centralOwnershipAssertionToken,
          schoolInstanceId
        } = req.body || {};
        const data = await getService().verifyCentralIamPrivilegedIdentity({
          platformPrincipal,
          tenantId: String(tenantId || ''),
          applicationInstanceId: String(applicationInstanceId || ''),
          targetEmail: String(targetEmail || ''),
          privilegedRole,
          centralOwnershipAssertionToken:
            typeof centralOwnershipAssertionToken === 'string' ? centralOwnershipAssertionToken : undefined,
          schoolInstanceId: typeof schoolInstanceId === 'string' ? schoolInstanceId : undefined
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/platform/auth/sirat/readiness/:tenantId/:applicationInstanceId',
    requireDb,
    deps.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const platformPrincipal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const data = await getService().evaluateSiratActivationReadiness({
          platformPrincipal,
          tenantId: String(req.params.tenantId || ''),
          applicationInstanceId: String(req.params.applicationInstanceId || '')
        });
        sendOk(req, res, data);
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return { router, getService };
}
