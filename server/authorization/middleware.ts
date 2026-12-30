import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import {
  TamperEvidentAuditService,
  UNKNOWN_CLIENT_IP,
  resolveAuditClientIp
} from '../../src/services/tamperEvidentAuditService';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { AuthorizedPrincipal } from './authorizedPrincipal';
import type { AuthorizationSource } from './authorizationRepository';
import {
  isPlatformOnlyPermission,
  PLATFORM_ADMIN_ROLE,
  PLATFORM_PERMISSIONS,
  SCME_PLATFORM_PERMISSIONS,
  TENANT_ROLES,
  type PlatformPermissionCode
} from './permissions';
import { isPlatformAdminTokenContext } from '../tenantTokenService';
import {
  verifyGoogleServiceIdentityToken,
  type GoogleServiceIdentity
} from './googleServiceIdentity';
import {
  createPrivilegedMfaMiddleware,
  createProductionPrivilegedMfaVerifier,
  type PrivilegedMfaAssuranceVerifier,
  type PrivilegedMfaOperationClass
} from '../security/privilegedMfaAssurance';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const UNTRUSTED_CLIENT_IDENTITY_HEADERS = [
  'x-user-role',
  'x-role',
  'x-actor-id',
  'x-actor-role',
  'x-admin-email',
  'x-authenticated-user',
  'x-permissions',
  'x-platform-role'
] as const;

export interface VerifiedPlatformPrincipal {
  readonly principalType: 'platform_admin';
  readonly actorId: string;
  readonly email: string;
  readonly actorRole: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly sessionId?: string;
  readonly authMethod: 'platform_session_cookie' | 'platform_bearer_token';
  readonly mfaVerified: boolean;
  readonly ipAddress: string;
  readonly correlationId: string;
}

export interface VerifiedInternalServicePrincipal {
  readonly principalType: 'internal_service';
  readonly actorId: string;
  readonly actorRole: 'internal_service';
  readonly authMethod: 'google_oidc_identity_token' | 'legacy_shared_key';
  readonly email?: string;
  readonly subject?: string;
  readonly audience?: string;
  readonly operation?: string;
  readonly type?: 'google_oidc' | 'legacy_shared_key';
  readonly ipAddress: string;
  readonly correlationId: string;
}

export interface PlatformPermissionCheckOptions {
  readonly resourceType?: string;
  readonly operation?: string;
  readonly resolveResourceId?: (req: Request) => string | undefined;
}

export interface PlatformAdminProfileResolution {
  readonly adminId: string;
  readonly email: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly status?: 'active' | 'suspended' | 'revoked';
  readonly canAccessCurriculumServer?: boolean;
  readonly mfaVerified?: boolean;
}

export interface TokenVerifier {
  (token: string): { valid: boolean; context?: TenantSecurityContext; error?: string };
}

export interface AuthorizationMiddlewareDependencies {
  verifyToken: TokenVerifier;
  signingConfigured: () => boolean;
  authorization: () => AuthorizationSource;
  platformAdministratorAllowed?: (email: string) => boolean;
  resolvePlatformSessionCookie?: (cookieHeader: string | undefined) => Promise<{
    sessionId: string;
    adminId: string;
    email: string;
    roles: readonly string[];
    permissions: readonly string[];
    surface?: 'curriculum_server' | 'curriculum_flow';
    centralSessionGroupId?: string;
    canAccessCurriculumServer?: boolean;
    canAccessCurriculumFlow?: boolean;
    mfaVerified?: boolean;
  } | null>;
  resolvePlatformAdminProfile?: (
    email: string,
    sessionId?: string
  ) => Promise<PlatformAdminProfileResolution | null>;
  assertPlatformSessionActive?: (sessionId: string) => Promise<boolean>;
  privilegedMfaVerifier?: () => PrivilegedMfaAssuranceVerifier;
  internalServiceKey?: () => string | undefined;
  internalServiceAudience?: () => string | undefined;
  authorizedInternalCallers?: () => readonly string[];
  authorizedInternalOperations?: () => Readonly<Record<string, readonly string[]>>;
  verifyInternalServiceIdentity?: (
    token: string,
    audience: string
  ) => Promise<GoogleServiceIdentity | undefined>;
}

export interface ResourceReference {
  resourceType: string;
  resourceId: string;
}

/**
 * Resolves the client IP address from the Express request without ever fabricating
 * loopback ("127.0.0.1") when the client IP is absent or unknown.
 */
export function resolveRequestClientIp(req: Request): string {
  const raw =
    (typeof req.ip === 'string' && req.ip.trim()) ||
    (typeof req.socket?.remoteAddress === 'string' && req.socket.remoteAddress.trim()) ||
    '';
  if (!raw) return UNKNOWN_CLIENT_IP;
  return resolveAuditClientIp(raw);
}

/**
 * Ensures every security-relevant request carries a deterministic correlation ID.
 */
export function resolveRequestCorrelationId(req: Request): string {
  const existing = req.correlationId;
  if (typeof existing === 'string' && existing.trim()) {
    return existing.trim().slice(0, 128);
  }
  const generated = `corr_${randomUUID()}`;
  req.correlationId = generated;
  return generated;
}

/**
 * Detects untrusted client-supplied actor/role headers (always ignored for auth,
 * captured as provenance metadata on audit events).
 */
export function detectSpoofedActorHeaders(req: Request): string[] {
  const present: string[] = [];
  for (const headerName of UNTRUSTED_CLIENT_IDENTITY_HEADERS) {
    const val = req.headers[headerName];
    if (typeof val === 'string' ? val.trim().length > 0 : Array.isArray(val) && val.length > 0) {
      present.push(headerName);
    }
  }
  return present;
}

function hasPlatformPermission(
  roles: readonly string[],
  permissions: readonly string[],
  required: string
): boolean {
  if (
    roles.includes(PLATFORM_ADMIN_ROLE) ||
    permissions.includes(PLATFORM_PERMISSIONS.controlPlaneAll) ||
    permissions.includes('*')
  ) {
    return true;
  }
  if (permissions.includes(required)) {
    return true;
  }
  // Treat scme.approvals.manage and scme.credentials.approve as equivalent approval permissions
  if (
    required === SCME_PLATFORM_PERMISSIONS.approvalsManage &&
    permissions.includes(SCME_PLATFORM_PERMISSIONS.credentialsApprove)
  ) {
    return true;
  }
  if (
    required === SCME_PLATFORM_PERMISSIONS.credentialsApprove &&
    permissions.includes(SCME_PLATFORM_PERMISSIONS.approvalsManage)
  ) {
    return true;
  }
  return false;
}

function recordPlatformAuthzAudit(input: {
  req: Request;
  actor: string;
  actorId?: string;
  actorRole: string;
  principalType: 'platform_admin' | 'internal_service' | 'tenant_user' | 'anonymous';
  action: string;
  resourceType: string;
  resourceId: string;
  outcome: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  reason: string;
  tenantId?: string;
  metadata?: Record<string, unknown>;
}): void {
  const correlationId = resolveRequestCorrelationId(input.req);
  const ipAddress = resolveRequestClientIp(input.req);
  const spoofedHeaders = detectSpoofedActorHeaders(input.req);
  TamperEvidentAuditService.logPlatformAction({
    actor: input.actor,
    actorId: input.actorId || input.actor,
    actorRole: input.actorRole,
    tenantId: input.tenantId || 'platform_control_plane',
    action: input.action as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
    target: input.resourceId,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    result: input.outcome === 'SUCCESS' ? 'SUCCESS' : input.outcome === 'BLOCKED' ? 'BLOCKED' : 'FAILED',
    outcome: input.outcome,
    reason: input.reason,
    details: input.reason,
    correlationId,
    ipAddress,
    deviceMetadata:
      (typeof input.req.headers['user-agent'] === 'string' && input.req.headers['user-agent']) ||
      'API Client',
    metadata: {
      principalType: input.principalType,
      httpMethod: input.req.method,
      httpPath: input.req.originalUrl || input.req.path,
      ...(spoofedHeaders.length > 0 ? { spoofedActorHeadersIgnored: spoofedHeaders } : {}),
      ...(input.metadata || {})
    }
  });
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

const SIRAT_SESSION_COOKIE = 'cf_sirat_session';
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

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

function hasValidCookieCsrfProtection(req: Request): boolean {
  if (SAFE_HTTP_METHODS.has(req.method.toUpperCase())) return true;
  if (req.headers['x-requested-with'] || req.headers['x-csrf-token']) return true;
  const host = (req.headers.host || '').toLowerCase();
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  const referer = typeof req.headers.referer === 'string' ? req.headers.referer : '';
  if (origin && host) {
    try {
      return new URL(origin).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  if (referer && host) {
    try {
      return new URL(referer).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  return false;
}

function bearer(req: Request): string {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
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

function internalServiceOperationForRequest(req: Request): string | undefined {
  if (req.method === 'POST' && /^\/api\/v1\/scme\/access\/authorize\/?$/.test(req.path)) {
    return SCME_PLATFORM_PERMISSIONS.credentialsAccess;
  }
  if (req.method === 'POST' && /^\/api\/v1\/internal\/provisioning\/verify-gates\/?$/.test(req.path)) {
    return 'provisioning.verify_gates';
  }
  if (req.method === 'POST' && /^\/api\/v1\/internal\/provisioning\/record-checkpoint\/?$/.test(req.path)) {
    return 'provisioning.record_checkpoint';
  }
  const match = req.path.match(/^\/api\/v1\/shared\/(curriculum|textbooks|vehicle-tracking|messaging)(?:\/|$)/);
  if (!match) return undefined;
  const service = match[1].replace(/-/g, '_');
  if (req.method === 'GET' && req.path === `/api/v1/shared/${match[1]}/discovery`) {
    return `shared.${service}.discover`;
  }
  if (req.method === 'POST' && req.path === `/api/v1/shared/${match[1]}/authorization`) {
    return `shared.${service}.authorize`;
  }
  if (req.method === 'GET' && req.path === `/api/v1/shared/${match[1]}/health`) {
    return `shared.${service}.health`;
  }
  if (req.method === 'GET' && req.path.startsWith(`/api/v1/shared/${match[1]}/`)) {
    return `shared.${service}.consume`;
  }
  return undefined;
}

/**
 * Reusable authentication and authorization middleware.
 *
 * Authentication (signed token) only establishes who the caller is and which
 * session they claim. Membership, roles, permissions and resource scopes are
 * always read from PostgreSQL on each request, so revocation is immediate.
 *
 * Platform administrator authentication & platform-level permissions (`requirePlatformPermission`)
 * are strictly isolated from tenant RBAC (`requirePermission`) and from internal service
 * workload authentication (`internalService`).
 */
export function createAuthorizationMiddleware(deps: AuthorizationMiddlewareDependencies) {
  const authenticated: RequestHandler = (req, res, next) => {
    let token = bearer(req);
    let fromCookie = false;
    if (!token) {
      token = readCookieToken(req, SIRAT_SESSION_COOKIE);
      fromCookie = Boolean(token);
    }
    if (!token) {
      reject(req, res, 401, 'UNAUTHENTICATED', 'Authentication is required.');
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
      reject(req, res, 401, 'UNAUTHENTICATED', 'Authentication is invalid or expired.');
      return;
    }
    req.tenantContext = verification.context;
    req.verifiedToken = verification;
    next();
  };

  const activeMembership: RequestHandler = (req, res, next) => {
    authenticated(req, res, async () => {
      const context = req.tenantContext as TenantSecurityContext;
      if (context.role === PLATFORM_ADMIN_ROLE || !context.userId || !context.sessionId ||
          !UUID.test(context.tenantId) || !UUID.test(context.userId) || !UUID.test(context.sessionId)) {
        reject(req, res, 403, 'FORBIDDEN', 'A tenant user session is required.');
        return;
      }
      const verifiedToken = req.verifiedToken;
      if (!verifiedToken) {
        reject(req, res, 401, 'UNAUTHENTICATED', 'Authentication is invalid or expired.');
        return;
      }
      // Reject client-supplied cross-school or cross-instance header spoofing
      const claimedTenantHeader = typeof req.headers['x-tenant-id'] === 'string'
        ? req.headers['x-tenant-id'].trim()
        : '';
      if (claimedTenantHeader && claimedTenantHeader !== context.tenantId) {
        reject(req, res, 403, 'CROSS_TENANT_ACCESS_DENIED', 'Session is not authorized for the requested school.');
        return;
      }
      const claimedInstanceHeader = typeof req.headers['x-application-instance-id'] === 'string'
        ? req.headers['x-application-instance-id'].trim()
        : '';
      if (
        claimedInstanceHeader &&
        context.applicationInstanceId &&
        claimedInstanceHeader !== context.applicationInstanceId
      ) {
        reject(req, res, 403, 'CROSS_INSTANCE_SESSION_DENIED', 'Session is bound to another school instance.');
        return;
      }
      try {
        const tenant = createVerifiedTenantPrincipal(verifiedToken);
        const result = await deps.authorization().authorize(tenant, context.userId, context.sessionId);
        if (result.ok === false) {
          reject(req, res, 403, result.reason, result.reason === 'SESSION_REVOKED'
            ? 'The session is no longer active.'
            : result.reason === 'MEMBERSHIP_INACTIVE'
              ? 'Tenant membership is not active.'
              : 'The tenant identity is inconsistent.');
          return;
        }
        req.trustedTenantContext = tenant;
        req.authorizedPrincipal = result.principal;
        next();
      } catch {
        reject(req, res, 503, 'DATABASE_UNAVAILABLE', 'Authorization is temporarily unavailable.');
      }
    });
  };

  const requirePermission = (permission: string): RequestHandler => (req, res, next) => {
    if (isPlatformOnlyPermission(permission)) {
      recordPlatformAuthzAudit({
        req,
        actor: 'misconfigured_route_guard',
        actorRole: 'system',
        principalType: 'anonymous',
        action: 'platform_permission_boundary_violation',
        resourceType: 'platform_route',
        resourceId: req.originalUrl || req.path,
        outcome: 'BLOCKED',
        reason: `Tenant requirePermission() cannot authorize platform-only permission '${permission}'. Use requirePlatformPermission().`,
        metadata: { attemptedPermission: permission }
      });
      reject(
        req,
        res,
        403,
        'PLATFORM_PERMISSION_REQUIRES_PLATFORM_AUTH',
        'Platform security permissions cannot be evaluated via tenant authorization.'
      );
      return;
    }
    activeMembership(req, res, () => {
      const principal = req.authorizedPrincipal as AuthorizedPrincipal;
      if (!principal.hasPermission(permission)) {
        reject(req, res, 403, 'FORBIDDEN', 'You do not have permission to perform this operation.');
        return;
      }
      next();
    });
  };

  // The repository must still filter or verify the actual resource against these scopes.
  const requirePermissionWithinScopes = (
    permission: string,
    resourceTypes: readonly string[]
  ): RequestHandler => (req, res, next) => {
    if (isPlatformOnlyPermission(permission)) {
      reject(
        req,
        res,
        403,
        'PLATFORM_PERMISSION_REQUIRES_PLATFORM_AUTH',
        'Platform security permissions cannot be evaluated via tenant authorization.'
      );
      return;
    }
    activeMembership(req, res, () => {
      const principal = req.authorizedPrincipal as AuthorizedPrincipal;
      if (!principal.hasPermission(permission) && !principal.grants.some(grant =>
        grant.permissions.includes(permission) &&
        grant.scopes.some(scope => resourceTypes.includes(scope.resourceType))
      )) {
        reject(req, res, 403, 'FORBIDDEN', 'You do not have permission to perform this operation.');
        return;
      }
      next();
    });
  };

  // Resource-scoped checks run after the DB-derived principal is established.
  const requireResourcePermission = (
    permission: string,
    resolve: (req: Request) => ResourceReference | undefined
  ): RequestHandler => (req, res, next) => {
    if (isPlatformOnlyPermission(permission)) {
      reject(
        req,
        res,
        403,
        'PLATFORM_PERMISSION_REQUIRES_PLATFORM_AUTH',
        'Platform security permissions cannot be evaluated via tenant authorization.'
      );
      return;
    }
    activeMembership(req, res, () => {
      const principal = req.authorizedPrincipal as AuthorizedPrincipal;
      let resource: ResourceReference | undefined;
      try {
        resource = resolve(req);
      } catch {
        reject(req, res, 403, 'FORBIDDEN', 'You do not have access to this resource.');
        return;
      }
      if (!resource || !/^[a-z_]+$/.test(resource.resourceType) ||
          !UUID.test(resource.resourceId) ||
          !principal.hasPermissionFor(permission, resource.resourceType, resource.resourceId)) {
        reject(req, res, 403, 'FORBIDDEN', 'You do not have access to this resource.');
        return;
      }
      next();
    });
  };

  const tenantAdministrator: RequestHandler = (req, res, next) => {
    activeMembership(req, res, () => {
      const principal = req.authorizedPrincipal as AuthorizedPrincipal;
      if (!principal.grants.some(grant =>
        grant.roleCode === TENANT_ROLES.tenantAdmin && grant.scopes.length === 0
      )) {
        reject(req, res, 403, 'FORBIDDEN', 'Tenant administrator access is required.');
        return;
      }
      next();
    });
  };

  /**
   * Shared human platform-administrator authentication resolver.
   *
   * Security invariants:
   *  - Strictly rejects internal service credentials (never confuses service auth with human admin).
   *  - Strictly rejects tenant user tokens (never confuses tenant users with platform admins).
   *  - Ignores all client-supplied actor/role/permission headers.
   *  - Produces an immutable `VerifiedPlatformPrincipal` with verified identity, role, permissions,
   *    real IP (never fabricating `127.0.0.1`), and correlation ID.
   */
  const resolveVerifiedPlatformPrincipal = async (
    req: Request,
    res: Response,
    options: {
      requireSuperAdminRoleOnly?: boolean;
      resourceType?: string;
      operation?: string;
      resolveResourceId?: (req: Request) => string;
    } = {}
  ): Promise<VerifiedPlatformPrincipal | null> => {
    const correlationId = resolveRequestCorrelationId(req);
    const ipAddress = resolveRequestClientIp(req);
    const resourceType = options.resourceType || 'platform_control_plane';
    const resourceId = options.resolveResourceId?.(req) || req.originalUrl || req.path;
    const operation = options.operation || 'platform_admin_access';

    // 1. Explicitly reject internal service credentials presented to human platform admin routes
    const token = bearer(req);
    if (hasInternalServiceAuthMaterial(req)) {
      const svc = req.internalServiceIdentity as Partial<VerifiedInternalServicePrincipal> | undefined;
      recordPlatformAuthzAudit({
        req,
        actor: svc?.email || svc?.actorId || 'internal_service_caller',
        actorRole: 'internal_service',
        principalType: 'internal_service',
        action: `${operation}_blocked`,
        resourceType,
        resourceId,
        outcome: 'BLOCKED',
        reason: 'Internal service authentication cannot be used on human platform administrator routes.'
      });
      reject(
        req,
        res,
        403,
        'INTERNAL_SERVICE_NOT_HUMAN_ADMIN',
        'Internal service authentication is not permitted for human platform administrator operations.'
      );
      return null;
    }

    // 2. First-party HttpOnly Administration Plane session cookie (preferred human auth path)
    if (!token && deps.resolvePlatformSessionCookie) {
      try {
        const cookieSession = await deps.resolvePlatformSessionCookie(req.headers.cookie);
        if (cookieSession) {
          if (cookieSession.canAccessCurriculumServer === false || cookieSession.roles.length === 0) {
            recordPlatformAuthzAudit({
              req,
              actor: cookieSession.email,
              actorId: cookieSession.adminId,
              actorRole: cookieSession.roles[0] || 'platform_unauthorized',
              principalType: 'platform_admin',
              action: `${operation}_blocked`,
              resourceType,
              resourceId,
              outcome: 'BLOCKED',
              reason: 'Platform administrator session is not authorized for the Curriculum Server control plane.'
            });
            reject(
              req,
              res,
              403,
              options.requireSuperAdminRoleOnly ? 'SUPER_ADMIN_REQUIRED' : 'PLATFORM_ACCESS_FORBIDDEN',
              options.requireSuperAdminRoleOnly
                ? 'Platform super-administrator authorization is required.'
                : 'Platform administrator authorization for Curriculum Server is required.'
            );
            return null;
          }

          const isSuperAdmin = cookieSession.roles.includes(PLATFORM_ADMIN_ROLE);
          if (options.requireSuperAdminRoleOnly && !isSuperAdmin) {
            recordPlatformAuthzAudit({
              req,
              actor: cookieSession.email,
              actorId: cookieSession.adminId,
              actorRole: cookieSession.roles[0] || 'platform_user',
              principalType: 'platform_admin',
              action: `${operation}_blocked`,
              resourceType,
              resourceId,
              outcome: 'BLOCKED',
              reason: 'Platform super_admin role is required for this endpoint.'
            });
            reject(req, res, 403, 'SUPER_ADMIN_REQUIRED', 'Platform super-administrator authorization is required.');
            return null;
          }

          const principal: VerifiedPlatformPrincipal = Object.freeze({
            principalType: 'platform_admin',
            actorId: cookieSession.email,
            email: cookieSession.email,
            actorRole: isSuperAdmin ? PLATFORM_ADMIN_ROLE : cookieSession.roles[0],
            roles: Object.freeze([...cookieSession.roles]),
            permissions: Object.freeze([...cookieSession.permissions]),
            sessionId: cookieSession.sessionId,
            authMethod: 'platform_session_cookie',
            mfaVerified: Boolean(cookieSession.mfaVerified),
            ipAddress,
            correlationId
          });

          const nowSec = Math.floor(Date.now() / 1000);
          req.trustedTenantContext = createVerifiedTenantPrincipal({
            valid: true,
            context: {
              tenantId: 'platform-control-plane',
              appId: 'curriculum-server',
              schoolName: 'Curriculum Server Control Plane',
              subscriptionTier: 'platform',
              status: 'ACTIVE',
              databaseName: 'control_plane',
              storageNamespace: 'control_plane',
              role: principal.actorRole,
              email: cookieSession.email,
              userId: cookieSession.adminId,
              sessionId: cookieSession.sessionId,
              issuer: 'CurriculumServer-ControlPlane',
              audience: 'platform-control-plane',
              issuedAt: nowSec,
              expiresAt: nowSec + 3600,
              tokenSignature: 'cookie-session-verified',
              permissions: [...cookieSession.permissions]
            }
          });
          req.platformAdminSession = cookieSession;
          req.platformPrincipal = principal;
          return principal;
        }
      } catch {
        recordPlatformAuthzAudit({
          req,
          actor: 'unauthenticated_caller',
          actorRole: 'anonymous',
          principalType: 'anonymous',
          action: `${operation}_blocked`,
          resourceType,
          resourceId,
          outcome: 'BLOCKED',
          reason: 'Administration Plane session cookie is invalid, expired, or revoked.'
        });
        reject(req, res, 401, 'UNAUTHENTICATED', 'Administration Plane session is invalid, expired, or revoked.');
        return null;
      }
    }

    // 3. Cryptographically verified platform-admin Bearer token
    if (!token) {
      recordPlatformAuthzAudit({
        req,
        actor: 'unauthenticated_caller',
        actorRole: 'anonymous',
        principalType: 'anonymous',
        action: `${operation}_blocked`,
        resourceType,
        resourceId,
        outcome: 'BLOCKED',
        reason: 'Platform administrator authentication is required.'
      });
      reject(req, res, 401, 'UNAUTHENTICATED', 'Authentication is required.');
      return null;
    }

    try {
      if (!deps.signingConfigured()) {
        reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
        return null;
      }
    } catch {
      reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
      return null;
    }

    let verification: ReturnType<TokenVerifier>;
    try {
      verification = deps.verifyToken(token);
    } catch {
      reject(req, res, 503, 'AUTHENTICATION_UNAVAILABLE', 'Authentication is temporarily unavailable.');
      return null;
    }

    if (!verification.valid || !verification.context) {
      recordPlatformAuthzAudit({
        req,
        actor: 'invalid_token_caller',
        actorRole: 'anonymous',
        principalType: 'anonymous',
        action: `${operation}_blocked`,
        resourceType,
        resourceId,
        outcome: 'BLOCKED',
        reason: 'Platform administrator authentication token is invalid or expired.'
      });
      reject(req, res, 401, 'UNAUTHENTICATED', 'Authentication is invalid or expired.');
      return null;
    }

    const context = verification.context;
    const email = context.email;
    const sessionId = context.sessionId as string | undefined;

    // Explicitly detect and block tenant users attempting platform operations
    if (!email || !isPlatformAdminTokenContext(context)) {
      recordPlatformAuthzAudit({
        req,
        actor: context.email || context.userId || context.tenantId || 'tenant_caller',
        actorId: context.userId || context.email || context.tenantId || 'tenant_caller',
        actorRole: context.role || 'tenant_user',
        principalType: 'tenant_user',
        tenantId: context.tenantId || 'unknown_tenant',
        action: `${operation}_blocked`,
        resourceType,
        resourceId,
        outcome: 'BLOCKED',
        reason: `Tenant user (role='${context.role || 'unknown'}') attempted unauthorized platform operation.`
      });
      reject(
        req,
        res,
        403,
        options.requireSuperAdminRoleOnly ? 'SUPER_ADMIN_REQUIRED' : 'PLATFORM_ADMIN_REQUIRED',
        options.requireSuperAdminRoleOnly
          ? 'Platform administrator access is required.'
          : 'Platform administrator authentication is required; tenant user tokens are not permitted.'
      );
      return null;
    }

    // Resolve authoritative platform administrator profile (roles + granular permissions) if available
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
            allowed = resolvedRoles.length > 0;
            if (options.requireSuperAdminRoleOnly && !resolvedRoles.includes(PLATFORM_ADMIN_ROLE)) {
              allowed = false;
            }
          }
        } else if (sessionId && deps.assertPlatformSessionActive) {
          allowed = await deps.assertPlatformSessionActive(sessionId);
        } else {
          allowed = Boolean(deps.platformAdministratorAllowed?.(email));
        }
      } else if (sessionId && deps.assertPlatformSessionActive) {
        allowed = await deps.assertPlatformSessionActive(sessionId);
      } else {
        allowed = Boolean(deps.platformAdministratorAllowed?.(email));
      }
    } catch {
      allowed = false;
    }

    if (!allowed) {
      recordPlatformAuthzAudit({
        req,
        actor: email,
        actorId: adminId,
        actorRole: resolvedRoles[0] || 'platform_unauthorized',
        principalType: 'platform_admin',
        action: `${operation}_blocked`,
        resourceType,
        resourceId,
        outcome: 'BLOCKED',
        reason: 'Platform administrator account or session is not active or not authorized.'
      });
      reject(
        req,
        res,
        403,
        options.requireSuperAdminRoleOnly ? 'SUPER_ADMIN_REQUIRED' : 'PLATFORM_ACCESS_FORBIDDEN',
        'Platform administrator access is required.'
      );
      return null;
    }

    const isSuperAdmin = resolvedRoles.includes(PLATFORM_ADMIN_ROLE);
    const principal: VerifiedPlatformPrincipal = Object.freeze({
      principalType: 'platform_admin',
      actorId: email,
      email,
      actorRole: isSuperAdmin ? PLATFORM_ADMIN_ROLE : resolvedRoles[0] || 'platform_operator',
      roles: Object.freeze([...resolvedRoles]),
      permissions: Object.freeze([...resolvedPermissions]),
      sessionId,
      authMethod: 'platform_bearer_token',
      mfaVerified,
      ipAddress,
      correlationId
    });

    req.tenantContext = context;
    req.verifiedToken = verification;
    req.trustedTenantContext = createVerifiedTenantPrincipal(verification);
    req.platformPrincipal = principal;
    return principal;
  };

  // Platform administrators are never tenant users and never hold tenant roles.
  const platformAdministrator: RequestHandler = async (req, res, next) => {
    const principal = await resolveVerifiedPlatformPrincipal(req, res, {
      requireSuperAdminRoleOnly: true,
      operation: 'platform_super_admin_access'
    });
    if (!principal) return;
    next();
  };

  /**
   * Separate platform-level permission guard for CS-SCME and platform security operations.
   *
   * Uses the existing platform administrator authentication mechanism (HttpOnly platform
   * session cookie or verified platform-admin Bearer token), strictly rejects tenant users
   * and internal service credentials, enforces granular platform permissions, and records
   * verified actor provenance on authorization denials.
   */
  const requirePlatformPermission = (
    requiredPermissions: PlatformPermissionCode | readonly PlatformPermissionCode[],
    options: PlatformPermissionCheckOptions = {}
  ): RequestHandler => {
    const requiredList: readonly string[] = Array.isArray(requiredPermissions)
      ? requiredPermissions
      : [requiredPermissions];

    return async (req, res, next) => {
      const resourceType = options.resourceType || 'platform_security_resource';
      const resourceId = options.resolveResourceId?.(req) || req.originalUrl || req.path;
      const operation = options.operation || requiredList.join(',');

      const principal = await resolveVerifiedPlatformPrincipal(req, res, {
        requireSuperAdminRoleOnly: false,
        resourceType,
        operation,
        resolveResourceId: () => resourceId
      });
      if (!principal) return;

      const missing = requiredList.filter(
        perm => !hasPlatformPermission(principal.roles, principal.permissions, perm)
      );
      if (missing.length > 0) {
        recordPlatformAuthzAudit({
          req,
          actor: principal.email,
          actorId: principal.actorId,
          actorRole: principal.actorRole,
          principalType: 'platform_admin',
          action: `${operation}_permission_denied`,
          resourceType,
          resourceId,
          outcome: 'BLOCKED',
          reason: `Verified platform principal '${principal.email}' (role='${principal.actorRole}') lacks required platform permission(s): ${missing.join(', ')}.`,
          metadata: {
            authMethod: principal.authMethod,
            requiredPermissions: requiredList,
            missingPermissions: missing
          }
        });
        reject(
          req,
          res,
          403,
          'PLATFORM_PERMISSION_DENIED',
          `Missing required platform permission(s): ${missing.join(', ')}.`
        );
        return;
      }

      next();
    };
  };

  /**
   * Independent Central IAM authorization guard for Curriculum Flow administrative
   * and operational endpoints (provisioning, tenant configuration, feature provisioning,
   * operational monitoring).
   *
   * Security guarantees:
   *  - Accepts first-party HttpOnly `cs_admin_session` cookie (preferred) OR verified
   *    Central IAM platform-admin Bearer token.
   *  - Strictly rejects school-instance SIRAT tenant tokens (`403 PLATFORM_ADMIN_REQUIRED`).
   *  - Strictly rejects Curriculum Server-only admins without Flow permissions (`403 FLOW_ACCESS_FORBIDDEN`).
   *  - Enforces every required `flow.*` permission independently unless `super_admin` / `platform.control_plane.all`.
   */
  const curriculumFlowAdministrator = (requiredPermissions: readonly string[] = []): RequestHandler =>
    async (req, res, next) => {
      if (hasInternalServiceAuthMaterial(req)) {
        reject(
          req,
          res,
          403,
          'INTERNAL_SERVICE_NOT_HUMAN_ADMIN',
          'Internal service authentication is not permitted for Curriculum Flow administrative operations.'
        );
        return;
      }

      const token = bearer(req);
      if (!token && deps.resolvePlatformSessionCookie) {
        try {
          const cookieSession = await deps.resolvePlatformSessionCookie(req.headers.cookie);
          if (cookieSession) {
            const isSuperAdmin =
              cookieSession.roles.includes(PLATFORM_ADMIN_ROLE) ||
              cookieSession.permissions.includes('platform.control_plane.all');
            const canAccessFlow =
              cookieSession.canAccessCurriculumFlow === true ||
              isSuperAdmin ||
              cookieSession.permissions.some(p => p.startsWith('flow.'));
            const hasAllRequired =
              isSuperAdmin ||
              requiredPermissions.every(perm => cookieSession.permissions.includes(perm));

            if (!canAccessFlow || !hasAllRequired) {
              reject(
                req,
                res,
                403,
                'FLOW_ACCESS_FORBIDDEN',
                'Central IAM authorization for this Curriculum Flow operation is required.'
              );
              return;
            }
            const nowSec = Math.floor(Date.now() / 1000);
            req.trustedTenantContext = createVerifiedTenantPrincipal({
              valid: true,
              context: {
                tenantId: 'platform-control-plane',
                appId: 'curriculum-flow',
                schoolName: 'Curriculum Server Control Plane',
                subscriptionTier: 'platform',
                status: 'ACTIVE',
                databaseName: 'control_plane',
                storageNamespace: 'control_plane',
                role: isSuperAdmin ? PLATFORM_ADMIN_ROLE : cookieSession.roles[0] || 'platform_operator',
                email: cookieSession.email,
                userId: cookieSession.adminId,
                sessionId: cookieSession.sessionId,
                issuer: 'CurriculumServer-ControlPlane',
                audience: 'platform-control-plane',
                issuedAt: nowSec,
                expiresAt: nowSec + 3600,
                tokenSignature: 'cookie-session-verified',
                permissions: [...cookieSession.permissions]
              }
            });
            req.platformAdminSession = cookieSession;
            next();
            return;
          }
        } catch {
          reject(req, res, 401, 'UNAUTHENTICATED', 'Curriculum Flow administrative session is invalid, expired, or revoked.');
          return;
        }
      }

      authenticated(req, res, async () => {
        const verification = req.verifiedToken;
        const context = verification?.context;
        if (!verification || !context) {
          reject(req, res, 401, 'UNAUTHENTICATED', 'Authentication is invalid or expired.');
          return;
        }
        const email = context.email;
        const sessionId = context.sessionId as string | undefined;
        if (!email || !isPlatformAdminTokenContext(context)) {
          reject(
            req,
            res,
            403,
            'PLATFORM_ADMIN_REQUIRED',
            'Central IAM platform administrator authorization is required for Curriculum Flow operations.'
          );
          return;
        }
        let allowed = false;
        try {
          if (sessionId && deps.assertPlatformSessionActive) {
            allowed = await deps.assertPlatformSessionActive(sessionId);
          } else {
            allowed = Boolean(deps.platformAdministratorAllowed?.(email));
          }
        } catch {
          allowed = false;
        }
        if (!allowed) {
          reject(req, res, 403, 'FLOW_ACCESS_FORBIDDEN', 'Curriculum Flow administrative authorization is required.');
          return;
        }
        req.trustedTenantContext = createVerifiedTenantPrincipal(verification);
        next();
      });
    };

  const internalService: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
    const correlationId = resolveRequestCorrelationId(req);
    const ipAddress = resolveRequestClientIp(req);

    // Ensure any stale human principal fields are never carried onto an internal service request
    delete req.platformPrincipal;
    delete req.platformAdminSession;

    const identityTokenHeader = req.headers['x-serverless-authorization'];
    const identityToken = typeof identityTokenHeader === 'string' &&
      identityTokenHeader.startsWith('Bearer ')
      ? identityTokenHeader.slice(7).trim()
      : '';
    if (identityToken) {
      const audience = deps.internalServiceAudience?.() || '';
      const allowedCallers = deps.authorizedInternalCallers?.() || [];
      let operationPolicy: Readonly<Record<string, readonly string[]>>;
      try {
        operationPolicy = deps.authorizedInternalOperations?.() || {};
      } catch {
        reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Internal service operation policy is invalid.');
        return;
      }
      if (!audience || allowedCallers.length === 0 || !operationPolicy ||
          typeof operationPolicy !== 'object' || Array.isArray(operationPolicy) ||
          Object.keys(operationPolicy).length === 0 ||
          Object.values(operationPolicy).some(operations =>
            !Array.isArray(operations) || operations.some(operation => typeof operation !== 'string')
          )) {
        reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Internal service identity is not configured.');
        return;
      }
      try {
        const identity = await (deps.verifyInternalServiceIdentity || verifyGoogleServiceIdentityToken)(
          identityToken,
          audience
        );
        if (!identity || typeof identity.email !== 'string' || !identity.email ||
            identity.audience !== audience ||
            !allowedCallers.some(caller => caller.toLowerCase() === identity.email.toLowerCase())) {
          recordPlatformAuthzAudit({
            req,
            actor: identity?.email || 'unverified_internal_service',
            actorRole: 'internal_service',
            principalType: 'internal_service',
            action: 'internal_service_auth_blocked',
            resourceType: 'internal_service_route',
            resourceId: req.originalUrl || req.path,
            outcome: 'BLOCKED',
            reason: 'Internal service OIDC identity is invalid or not in the authorized caller allowlist.'
          });
          reject(req, res, 401, 'UNAUTHENTICATED', 'Internal service identity is invalid or unauthorized.');
          return;
        }
        const operation = internalServiceOperationForRequest(req);
        const allowedOperations = operationPolicy[identity.email.toLowerCase()] || [];
        if (!operation || !allowedOperations.includes(operation)) {
          recordPlatformAuthzAudit({
            req,
            actor: identity.email,
            actorId: identity.email,
            actorRole: 'internal_service',
            principalType: 'internal_service',
            action: 'internal_service_operation_blocked',
            resourceType: 'internal_service_route',
            resourceId: req.originalUrl || req.path,
            outcome: 'BLOCKED',
            reason: `Internal service '${identity.email}' is not authorized for operation '${operation || 'unknown'}'.`,
            metadata: { operation }
          });
          reject(req, res, 403, 'FORBIDDEN', 'Internal service identity is not authorized for this operation.');
          return;
        }
        const verifiedService: VerifiedInternalServicePrincipal = Object.freeze({
          principalType: 'internal_service',
          actorId: identity.email,
          actorRole: 'internal_service',
          authMethod: 'google_oidc_identity_token',
          type: 'google_oidc',
          email: identity.email,
          subject: identity.subject,
          audience: identity.audience,
          operation,
          ipAddress,
          correlationId
        });
        req.internalServiceIdentity = verifiedService;
        next();
      } catch {
        reject(req, res, 503, 'AUTH_DEPENDENCY_UNAVAILABLE', 'Internal service identity verification is unavailable.');
      }
      return;
    }

    const expected = deps.internalServiceKey?.();
    if (!expected || expected.length < 32) {
      reject(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Internal service authentication is unavailable.');
      return;
    }
    const supplied = Buffer.from(String(req.headers['x-internal-service-key'] || ''));
    const wanted = Buffer.from(expected);
    if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted)) {
      reject(req, res, 401, 'UNAUTHENTICATED', 'Internal service authentication failed.');
      return;
    }
    const verifiedLegacyService: VerifiedInternalServicePrincipal = Object.freeze({
      principalType: 'internal_service',
      actorId: 'internal_service:shared_key',
      actorRole: 'internal_service',
      authMethod: 'legacy_shared_key',
      type: 'legacy_shared_key',
      ipAddress,
      correlationId
    });
    req.internalServiceIdentity = verifiedLegacyService;
    next();
  };

  const defaultMfaVerifier = () => createProductionPrivilegedMfaVerifier();
  const requirePrivilegedMfa = (operationClass: PrivilegedMfaOperationClass): RequestHandler => {
    const mfaStepUp = createPrivilegedMfaMiddleware(
      deps.privilegedMfaVerifier ?? defaultMfaVerifier,
      operationClass
    );
    return (req, res, next) => {
      platformAdministrator(req, res, () => {
        mfaStepUp(req, res, next);
      });
    };
  };

  return {
    authenticated,
    activeMembership,
    requirePermission,
    requirePermissionWithinScopes,
    requireResourcePermission,
    tenantAdministrator,
    platformAdministrator,
    requirePlatformPermission,
    curriculumFlowAdministrator,
    requirePrivilegedMfa,
    internalService
  };
}

export type AuthorizationMiddleware = ReturnType<typeof createAuthorizationMiddleware>;
