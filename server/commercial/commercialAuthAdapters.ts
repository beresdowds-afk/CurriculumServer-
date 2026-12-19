import type { Request, RequestHandler, Response } from 'express';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { isPlatformAdminTokenContext } from '../tenantTokenService';
import {
  detectSpoofedActorHeaders,
  resolveRequestClientIp,
  resolveRequestCorrelationId,
  type PlatformAdminProfileResolution,
  type TokenVerifier,
  type VerifiedPlatformPrincipal
} from '../authorization/middleware';
import { PLATFORM_ADMIN_ROLE, PLATFORM_PERMISSIONS } from '../authorization/permissions';
import type { CommercialRouteAuthGuards } from './commercialRoutes';

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SIRAT_SESSION_COOKIE = 'cf_sirat_session';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const COMMERCIAL_ADMIN_ROLES = new Set([
  'super_admin',
  'platform_owner',
  'platform_admin',
  'finance_controller',
  'finance_approver'
]);

const COMMERCIAL_ADMIN_PERMISSIONS = new Set([
  PLATFORM_PERMISSIONS.controlPlaneAll,
  PLATFORM_PERMISSIONS.adminAccess,
  'platform.commercial.manage',
  'platform.commercial.approve',
  'platform.billing.manage',
  '*'
]);

export interface CommercialPlatformSessionCookie {
  readonly sessionId: string;
  readonly adminId: string;
  readonly email: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly surface?: 'curriculum_server' | 'curriculum_flow';
  readonly centralSessionGroupId?: string;
  readonly canAccessCurriculumServer?: boolean;
  readonly canAccessCurriculumFlow?: boolean;
  readonly mfaVerified?: boolean;
}

export interface CommercialAuthAdapterDeps {
  readonly verifyToken: TokenVerifier;
  readonly signingConfigured: () => boolean;
  readonly platformAdministratorAllowed: (email: string) => boolean;
  readonly resolvePlatformSessionCookie?: (
    cookieHeader: string | undefined
  ) => Promise<CommercialPlatformSessionCookie | null>;
  readonly resolvePlatformAdminProfile?: (
    email: string,
    sessionId?: string
  ) => Promise<PlatformAdminProfileResolution | null>;
  readonly assertPlatformSessionActive?: (sessionId: string) => Promise<boolean>;
  readonly verifyActiveTenantSession?: (
    context: TenantSecurityContext
  ) => Promise<{ active: boolean; reason?: string }>;
}

function reject(req: Request, res: Response, status: number, code: string, error: string): void {
  res.status(status).json({
    success: false,
    error,
    code,
    correlationId: resolveRequestCorrelationId(req),
    timestamp: new Date().toISOString()
  });
}

function extractBearer(req: Request): string {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function readCookieToken(req: Request, name: string): string {
  const raw = req.headers.cookie;
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

function hasInternalServiceAuthMaterial(req: Request): boolean {
  const serverless = req.headers['x-serverless-authorization'];
  const internalKey = req.headers['x-internal-service-key'];
  return Boolean(
    req.internalServiceIdentity ||
      (typeof serverless === 'string' && serverless.trim().length > 0) ||
      (typeof internalKey === 'string' && internalKey.trim().length > 0)
  );
}

function hasValidCookieCsrfProtection(req: Request): boolean {
  if (SAFE_HTTP_METHODS.has(req.method.toUpperCase())) return true;
  if (req.headers['x-requested-with'] || req.headers['x-csrf-token']) return true;

  const allowedHosts = new Set<string>();
  const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  if (rawHost) allowedHosts.add(rawHost);
  const forwardedHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim().toLowerCase()
      : '';
  if (forwardedHost) allowedHosts.add(forwardedHost);

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  if (origin && allowedHosts.size > 0) {
    try {
      return allowedHosts.has(new URL(origin).host.toLowerCase());
    } catch {
      return false;
    }
  }

  const referer = typeof req.headers.referer === 'string' ? req.headers.referer : '';
  if (referer && allowedHosts.size > 0) {
    try {
      return allowedHosts.has(new URL(referer).host.toLowerCase());
    } catch {
      return false;
    }
  }
  return false;
}

function hasCommercialAdminAuthorization(
  roles: readonly string[],
  permissions: readonly string[]
): boolean {
  if (roles.some(r => COMMERCIAL_ADMIN_ROLES.has(r.trim().toLowerCase()))) {
    return true;
  }
  if (permissions.some(p => COMMERCIAL_ADMIN_PERMISSIONS.has(p.trim().toLowerCase()))) {
    return true;
  }
  return false;
}

function resolveEffectiveCommercialRole(roles: readonly string[], fallback = 'platform_admin'): string {
  const normalized = roles.map(r => r.trim().toLowerCase()).filter(Boolean);
  for (const preferred of [
    'super_admin',
    'platform_owner',
    'finance_controller',
    'finance_approver',
    'platform_admin'
  ]) {
    if (normalized.includes(preferred)) return preferred;
  }
  return normalized[0] || fallback;
}

function logAuthzBlocked(
  req: Request,
  actor: string,
  actorRole: string,
  reason: string,
  tenantId = 'platform_control_plane'
): void {
  const spoofedHeaders = detectSpoofedActorHeaders(req);
  TamperEvidentAuditService.logPlatformAction({
    actor,
    actorId: actor,
    actorRole,
    tenantId,
    action: 'commercial_auth_blocked',
    target: req.originalUrl || req.path,
    resourceType: 'commercial_price_book',
    resourceId: req.originalUrl || req.path,
    result: 'BLOCKED',
    outcome: 'BLOCKED',
    reason,
    details: reason,
    correlationId: resolveRequestCorrelationId(req),
    ipAddress: resolveRequestClientIp(req),
    deviceMetadata:
      (typeof req.headers['user-agent'] === 'string' && req.headers['user-agent']) || 'API Client',
    metadata: {
      httpMethod: req.method,
      httpPath: req.originalUrl || req.path,
      ...(spoofedHeaders.length > 0 ? { spoofedActorHeadersIgnored: spoofedHeaders } : {})
    }
  });
}

function attachVerifiedPlatformAdminContext(
  req: Request,
  input: {
    adminId: string;
    email: string;
    actorRole: string;
    roles: readonly string[];
    permissions: readonly string[];
    sessionId?: string;
    authMethod: 'platform_session_cookie' | 'platform_bearer_token';
    mfaVerified: boolean;
    existingContext?: TenantSecurityContext;
    cookieSession?: CommercialPlatformSessionCookie;
  }
): VerifiedPlatformPrincipal {
  const correlationId = resolveRequestCorrelationId(req);
  const ipAddress = resolveRequestClientIp(req);
  const nowSec = Math.floor(Date.now() / 1000);

  const context: TenantSecurityContext = input.existingContext
    ? {
        ...input.existingContext,
        role: input.actorRole,
        email: input.email,
        userId: input.adminId,
        sessionId: input.sessionId || input.existingContext.sessionId,
        permissions: [...input.permissions]
      }
    : {
        tenantId: 'platform-control-plane',
        appId: 'curriculum-server',
        schoolName: 'Curriculum Server Control Plane',
        subscriptionTier: 'platform',
        status: 'ACTIVE',
        databaseName: 'control_plane',
        storageNamespace: 'control_plane',
        role: input.actorRole,
        email: input.email,
        userId: input.adminId,
        sessionId: input.sessionId,
        issuer: 'CurriculumServer-ControlPlane',
        audience: 'platform-control-plane',
        issuedAt: nowSec,
        expiresAt: nowSec + 3600,
        tokenSignature: 'cookie-session-verified',
        permissions: [...input.permissions]
      };

  const principal: VerifiedPlatformPrincipal = Object.freeze({
    principalType: 'platform_admin',
    actorId: input.email,
    email: input.email,
    actorRole: input.actorRole,
    roles: Object.freeze([...input.roles]),
    permissions: Object.freeze([...input.permissions]),
    sessionId: input.sessionId,
    authMethod: input.authMethod,
    mfaVerified: input.mfaVerified,
    ipAddress,
    correlationId
  });

  req.tenantContext = context;
  req.trustedTenantContext = createVerifiedTenantPrincipal({
    valid: true,
    context
  });
  req.platformPrincipal = principal;
  if (input.cookieSession) {
    req.platformAdminSession = input.cookieSession;
  }
  return principal;
}

/**
 * Creates production-ready Central IAM authorization adapters for the
 * Authoritative Commercial Price Book, Billing, and School Commercial routes.
 *
 * Guarantees:
 *  - Supports first-party HttpOnly Platform Admin Google SSO session cookies
 *    (`cs_admin_session`) with CSRF protection on mutations.
 *  - Supports cryptographically verified Central IAM Control Plane Bearer JWTs
 *    (`ServerTenantTokenService.verifyTenantToken`) verified against active
 *    administrator profiles / allowlists.
 *  - Supports Finance Controller / Finance Approver / Super Admin governance
 *    roles so maker-checker dual approval and publication work cleanly.
 *  - Never trusts client-spoofable role/email headers (`x-user-role`, etc.).
 *  - Strictly blocks tenant users from commercial admin routes (`403`) and
 *    enforces cross-tenant isolation on school commercial routes (`403`).
 */
export function createCommercialAuthAdapters(
  deps: CommercialAuthAdapterDeps
): CommercialRouteAuthGuards {
  const tryAuthenticatePlatformAdmin = async (
    req: Request,
    res: Response,
    options: { failOnMissing: boolean }
  ): Promise<'authenticated' | 'responded' | 'not_applicable'> => {
    if (hasInternalServiceAuthMaterial(req)) {
      logAuthzBlocked(
        req,
        'internal_service_caller',
        'internal_service',
        'Internal service authentication cannot be used on commercial governance routes.'
      );
      reject(
        req,
        res,
        403,
        'INTERNAL_SERVICE_NOT_HUMAN_ADMIN',
        'Internal service authentication is not permitted for commercial governance operations.'
      );
      return 'responded';
    }

    const token = extractBearer(req);

    // 1. First-party HttpOnly Platform Admin Google SSO session cookie (preferred human path)
    if (!token && deps.resolvePlatformSessionCookie) {
      let cookieSession: CommercialPlatformSessionCookie | null = null;
      try {
        cookieSession = await deps.resolvePlatformSessionCookie(req.headers.cookie);
      } catch {
        if (!options.failOnMissing) {
          return 'not_applicable';
        }
        logAuthzBlocked(
          req,
          'unauthenticated_caller',
          'anonymous',
          'Administration Plane session cookie is invalid, expired, or revoked.'
        );
        reject(
          req,
          res,
          401,
          'UNAUTHENTICATED',
          'Administration Plane session is invalid, expired, or revoked.'
        );
        return 'responded';
      }

      if (cookieSession) {
        if (!hasValidCookieCsrfProtection(req)) {
          logAuthzBlocked(
            req,
            cookieSession.email,
            cookieSession.roles[0] || 'platform_admin',
            'Cross-site cookie mutation rejected by CSRF protection.'
          );
          reject(req, res, 403, 'CSRF_PROTECTION_REQUIRED', 'Cross-site cookie mutation rejected.');
          return 'responded';
        }

        const authorized =
          cookieSession.canAccessCurriculumServer !== false &&
          hasCommercialAdminAuthorization(cookieSession.roles, cookieSession.permissions);
        if (!authorized) {
          logAuthzBlocked(
            req,
            cookieSession.email,
            cookieSession.roles[0] || 'platform_unauthorized',
            'Platform administrator session lacks commercial governance authorization.'
          );
          reject(
            req,
            res,
            403,
            'PLATFORM_ACCESS_FORBIDDEN',
            'Authorized Curriculum Server Platform Administrator or Finance Controller role is required.'
          );
          return 'responded';
        }

        const actorRole = resolveEffectiveCommercialRole(cookieSession.roles, PLATFORM_ADMIN_ROLE);
        attachVerifiedPlatformAdminContext(req, {
          adminId: cookieSession.adminId,
          email: cookieSession.email,
          actorRole,
          roles: cookieSession.roles,
          permissions: cookieSession.permissions,
          sessionId: cookieSession.sessionId,
          authMethod: 'platform_session_cookie',
          mfaVerified: Boolean(cookieSession.mfaVerified),
          cookieSession
        });
        return 'authenticated';
      }
    }

    // 2. Cryptographically verified Central IAM Control Plane Bearer JWT
    if (!token) {
      if (!options.failOnMissing) {
        return 'not_applicable';
      }
      logAuthzBlocked(
        req,
        'unauthenticated_caller',
        'anonymous',
        'Platform administrator authentication is required for commercial price book administration.'
      );
      reject(req, res, 401, 'UNAUTHENTICATED', 'Platform administrator authentication is required.');
      return 'responded';
    }

    try {
      if (!deps.signingConfigured()) {
        reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
        return 'responded';
      }
    } catch {
      reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
      return 'responded';
    }

    let verification: ReturnType<TokenVerifier>;
    try {
      verification = deps.verifyToken(token);
    } catch {
      reject(req, res, 503, 'AUTHENTICATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
      return 'responded';
    }

    if (!verification.valid || !verification.context) {
      logAuthzBlocked(
        req,
        'invalid_token_caller',
        'anonymous',
        'Authentication token is invalid or expired.'
      );
      reject(req, res, 401, 'UNAUTHENTICATED', 'Authentication token is invalid or expired.');
      return 'responded';
    }

    const context = verification.context;
    const isPlatformToken = isPlatformAdminTokenContext(context);
    if (!isPlatformToken) {
      if (!options.failOnMissing) {
        return 'not_applicable';
      }
      logAuthzBlocked(
        req,
        context.email || context.userId || context.tenantId || 'tenant_caller',
        context.role || 'tenant_user',
        `Tenant token (role='${context.role || 'unknown'}') attempted commercial admin operation.`,
        context.tenantId || 'unknown_tenant'
      );
      reject(
        req,
        res,
        403,
        'PLATFORM_ADMIN_REQUIRED',
        'Platform administrator authorization is required; tenant user tokens are not permitted.'
      );
      return 'responded';
    }

    const email = (context.email || '').trim().toLowerCase();
    const sessionId = context.sessionId as string | undefined;
    let resolvedRoles: readonly string[] = [PLATFORM_ADMIN_ROLE];
    let resolvedPermissions: readonly string[] = [PLATFORM_PERMISSIONS.controlPlaneAll];
    let adminId = context.userId || email;
    let mfaVerified = Boolean((context as { mfaAssurance?: { evidenceHash?: string } }).mfaAssurance?.evidenceHash);
    let allowed = false;

    try {
      if (deps.resolvePlatformAdminProfile) {
        const profile = await deps.resolvePlatformAdminProfile(email, sessionId);
        if (profile) {
          if (profile.status && profile.status !== 'active') {
            allowed = false;
          } else if (profile.canAccessCurriculumServer === false) {
            allowed = false;
          } else {
            adminId = profile.adminId || adminId;
            resolvedRoles = profile.roles;
            resolvedPermissions = profile.permissions;
            mfaVerified = mfaVerified || Boolean(profile.mfaVerified);
            allowed = hasCommercialAdminAuthorization(resolvedRoles, resolvedPermissions);
          }
        } else if (sessionId && deps.assertPlatformSessionActive) {
          allowed = await deps.assertPlatformSessionActive(sessionId);
        } else {
          allowed = Boolean(deps.platformAdministratorAllowed(email));
        }
      } else if (sessionId && deps.assertPlatformSessionActive) {
        allowed = await deps.assertPlatformSessionActive(sessionId);
      } else {
        allowed = Boolean(deps.platformAdministratorAllowed(email));
      }
    } catch {
      allowed = false;
    }

    if (!allowed) {
      logAuthzBlocked(
        req,
        email || 'platform_unauthorized',
        resolvedRoles[0] || 'platform_unauthorized',
        'Platform administrator account or session is not active or not authorized for commercial administration.'
      );
      reject(
        req,
        res,
        403,
        'PLATFORM_ACCESS_FORBIDDEN',
        'Platform administrator account or session is not active or not authorized.'
      );
      return 'responded';
    }

    const actorRole = resolveEffectiveCommercialRole(resolvedRoles, PLATFORM_ADMIN_ROLE);
    req.verifiedToken = verification;
    attachVerifiedPlatformAdminContext(req, {
      adminId,
      email,
      actorRole,
      roles: resolvedRoles,
      permissions: resolvedPermissions,
      sessionId,
      authMethod: 'platform_bearer_token',
      mfaVerified,
      existingContext: context
    });
    return 'authenticated';
  };

  const requireSuperAdmin: RequestHandler = async (req, res, next) => {
    const outcome = await tryAuthenticatePlatformAdmin(req, res, { failOnMissing: true });
    if (outcome === 'authenticated') {
      next();
    }
  };

  const requireSchoolAuth: RequestHandler = async (req, res, next) => {
    // 1. Allow verified Platform Administrators to inspect/operate school commercial profiles
    const adminOutcome = await tryAuthenticatePlatformAdmin(req, res, { failOnMissing: false });
    if (adminOutcome === 'authenticated') {
      next();
      return;
    }
    if (adminOutcome === 'responded') {
      return;
    }

    // 2. Authenticate school/tenant user via Bearer JWT or SIRAT HttpOnly cookie
    let token = extractBearer(req);
    let fromCookie = false;
    if (!token) {
      token = readCookieToken(req, SIRAT_SESSION_COOKIE);
      fromCookie = Boolean(token);
    }
    if (!token) {
      reject(req, res, 401, 'UNAUTHENTICATED', 'School or platform administrator authentication is required.');
      return;
    }
    if (fromCookie && !hasValidCookieCsrfProtection(req)) {
      reject(req, res, 403, 'CSRF_PROTECTION_REQUIRED', 'Cross-site cookie mutation rejected.');
      return;
    }

    try {
      if (!deps.signingConfigured()) {
        reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
        return;
      }
    } catch {
      reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
      return;
    }

    let verification: ReturnType<TokenVerifier>;
    try {
      verification = deps.verifyToken(token);
    } catch {
      reject(req, res, 503, 'AUTHENTICATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
      return;
    }

    if (!verification.valid || !verification.context) {
      reject(req, res, 401, 'UNAUTHENTICATED', 'Authentication token is invalid or expired.');
      return;
    }

    const context = verification.context;
    if (!context.tenantId || context.tenantId === 'platform-control-plane') {
      reject(req, res, 403, 'FORBIDDEN', 'A valid school tenant session is required.');
      return;
    }

    if (
      deps.verifyActiveTenantSession &&
      context.userId &&
      context.sessionId &&
      UUID_RE.test(context.tenantId) &&
      UUID_RE.test(context.userId) &&
      UUID_RE.test(context.sessionId)
    ) {
      try {
        const sessionStatus = await deps.verifyActiveTenantSession(context);
        if (!sessionStatus.active) {
          reject(
            req,
            res,
            401,
            'SESSION_REVOKED',
            sessionStatus.reason || 'School user session is no longer active.'
          );
          return;
        }
      } catch {
        reject(
          req,
          res,
          503,
          'AUTHORIZATION_UNAVAILABLE',
          'School session authorization could not be verified.'
        );
        return;
      }
    }

    // Strict cross-tenant boundary enforcement across params, body, and header
    const requestedTenantIds = [
      typeof req.params?.tenantId === 'string' ? req.params.tenantId.trim() : '',
      typeof req.body?.tenantId === 'string' ? req.body.tenantId.trim() : '',
      typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'].trim() : ''
    ].filter(Boolean);

    const tokenTenantNormalized = context.tenantId.trim().toLowerCase();
    for (const targetTenantId of requestedTenantIds) {
      if (targetTenantId.toLowerCase() !== tokenTenantNormalized) {
        logAuthzBlocked(
          req,
          context.email || context.userId || context.tenantId,
          context.role || 'tenant_user',
          `Cross-tenant commercial access attempt from '${context.tenantId}' to '${targetTenantId}'.`,
          context.tenantId
        );
        reject(
          req,
          res,
          403,
          'CROSS_TENANT_ACCESS_DENIED',
          'Cross-tenant access denied: session does not authorize access to the requested school.'
        );
        return;
      }
    }

    req.tenantContext = context;
    req.verifiedToken = verification;
    req.trustedTenantContext = createVerifiedTenantPrincipal(verification);
    next();
  };

  return {
    requireSuperAdmin,
    requireSchoolAuth
  };
}
