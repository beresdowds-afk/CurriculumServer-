/**
 * CS-SCME — Service-to-Service Google OIDC Authentication & Signed Principal Context
 *
 * Enforces Option A Zero-Trust Service Boundary between `unified-backend` and internal
 * `curriculum-scme`:
 *  1. Every operational call to `curriculum-scme` MUST carry a Google-signed OIDC identity
 *     token (`X-Serverless-Authorization: Bearer <id-token>`) with exact audience matching
 *     `SCME_SERVICE_AUDIENCE` and verified caller email in `allowedCallerServiceAccounts`
 *     (default: `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`).
 *  2. Frontends (`curriculum-server`, `curriculum-flow`) and unauthorized service accounts
 *     are strictly rejected.
 *  3. Human administrator & tenant authorization context forwarded from `unified-backend`
 *     is cryptographically bound via HMAC-SHA256 (`CONTROL_PLANE_SECRET`) to the exact
 *     HTTP method, normalized route path, verified caller service account, short TTL (60s),
 *     and correlation ID — untrusted client headers (`x-user-role`, etc.) are NEVER trusted.
 *  4. A valid `backend-runtime` OIDC token ALONE can NEVER execute human administrator
 *     SCME endpoints without an independently verified human administrator principal.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  verifyGoogleServiceIdentityToken,
  type GoogleServiceIdentity
} from '../authorization/googleServiceIdentity';
import {
  detectSpoofedActorHeaders,
  resolveRequestClientIp,
  resolveRequestCorrelationId,
  type AuthorizationMiddleware,
  type VerifiedPlatformPrincipal
} from '../authorization/middleware';
import type { PlatformPermissionCode } from '../authorization/permissions';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import { ScmeError } from './scmeErrors';

export const SCME_PRINCIPAL_CONTEXT_HEADER = 'x-scme-principal-context';
export const SCME_DEFAULT_PRINCIPAL_CONTEXT_TTL_SECONDS = 60;
export const SCME_MAX_PRINCIPAL_CONTEXT_TTL_SECONDS = 120;
export const SCME_MAX_CLOCK_SKEW_SECONDS = 10;

export interface ForwardedScmePrincipalPayload {
  v: 1;
  iat: number;
  exp: number;
  nonce: string;
  method: string;
  path: string;
  correlationId: string;
  callerServiceAccount: string;
  principal: {
    actorId: string;
    email: string;
    actorRole: string;
    roles: string[];
    permissions: string[];
    principalType: 'platform_admin';
    authMethod: VerifiedPlatformPrincipal['authMethod'];
    sessionId?: string;
    mfaVerified: boolean;
    ipAddress?: string;
    tenantId?: string | null;
  };
}

export interface ScmeAuthenticatedRequest extends Request {
  scmeVerifiedCaller?: GoogleServiceIdentity;
  platformPrincipal?: VerifiedPlatformPrincipal;
}

export interface OidcTokenProvider {
  getIdentityToken(audience: string): Promise<string>;
}

/**
 * Fetches Google-signed OIDC ID tokens from the Cloud Run / GCE metadata server
 * for exact target audience with safe in-memory caching and zero token logging.
 */
export class GoogleOidcIdentityTokenClient implements OidcTokenProvider {
  private readonly cache = new Map<string, { token: string; expiresAtMs: number }>();

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 5_000,
    private readonly metadataBaseUrl = 'http://metadata.google.internal'
  ) {}

  private decodeTokenExpiryMs(jwt: string): number {
    try {
      const parts = jwt.split('.');
      if (parts.length !== 3) return Date.now() + 300_000;
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: number };
      if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
        return payload.exp * 1000;
      }
    } catch {
      // Fallback conservative 5m cache if exp cannot be decoded
    }
    return Date.now() + 300_000;
  }

  async getIdentityToken(audience: string): Promise<string> {
    const cleanAudience = audience.trim();
    if (!cleanAudience || !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/i.test(cleanAudience)) {
      throw new ScmeError(
        'SCME_CONFIGURATION_INVALID',
        'SCME OIDC target audience must be a valid HTTPS URL.',
        503
      );
    }

    const cached = this.cache.get(cleanAudience);
    if (cached && cached.expiresAtMs - Date.now() > 60_000) {
      return cached.token;
    }

    const url = `${this.metadataBaseUrl}/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(cleanAudience)}&format=full`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal
      });
      if (!response.ok) {
        throw new ScmeError(
          'SCME_SERVICE_AUTH_FAILED',
          `Unable to acquire Google OIDC identity token for SCME (HTTP ${response.status}).`,
          503
        );
      }
      const token = (await response.text()).trim();
      if (!token || token.split('.').length !== 3) {
        throw new ScmeError(
          'SCME_SERVICE_AUTH_FAILED',
          'Metadata server returned a malformed OIDC identity token.',
          503
        );
      }
      this.cache.set(cleanAudience, {
        token,
        expiresAtMs: this.decodeTokenExpiryMs(token)
      });
      return token;
    } catch (err) {
      if (err instanceof ScmeError) throw err;
      throw new ScmeError(
        'SCME_SERVICE_AUTH_FAILED',
        'Google OIDC identity token acquisition failed or timed out.',
        503
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

export function normalizeScmeBoundPath(rawPath: string): string {
  const withoutQuery = rawPath.split('?')[0] || '/';
  const collapsed = withoutQuery.replace(/\/+/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.slice(0, -1);
  }
  return collapsed;
}

function resolveSigningSecret(explicitSecret?: string): string {
  const secret = (explicitSecret ?? process.env.CONTROL_PLANE_SECRET ?? '').trim();
  if (!secret || secret.length < 32) {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      'CONTROL_PLANE_SECRET (minimum 32 characters) is required for cryptographic SCME principal context binding.',
      503
    );
  }
  return secret;
}

/**
 * Signs a verified human platform administrator context on `unified-backend` before
 * forwarding to internal `curriculum-scme`.
 */
export function signForwardedPrincipalContext(input: {
  principal: VerifiedPlatformPrincipal;
  method: string;
  path: string;
  callerServiceAccount: string;
  correlationId: string;
  tenantId?: string | null;
  ttlSeconds?: number;
  signingSecret?: string;
  nowMs?: number;
}): string {
  if (input.principal.principalType !== 'platform_admin') {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Only verified platform_admin principals may be forwarded to SCME human administration routes.',
      403
    );
  }

  const secret = resolveSigningSecret(input.signingSecret);
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const ttl = Math.max(
    5,
    Math.min(SCME_MAX_PRINCIPAL_CONTEXT_TTL_SECONDS, input.ttlSeconds ?? SCME_DEFAULT_PRINCIPAL_CONTEXT_TTL_SECONDS)
  );

  const payload: ForwardedScmePrincipalPayload = {
    v: 1,
    iat: nowSec,
    exp: nowSec + ttl,
    nonce: randomBytes(12).toString('hex'),
    method: input.method.trim().toUpperCase(),
    path: normalizeScmeBoundPath(input.path),
    correlationId: input.correlationId,
    callerServiceAccount: input.callerServiceAccount.trim().toLowerCase(),
    principal: {
      actorId: input.principal.actorId,
      email: input.principal.email,
      actorRole: input.principal.actorRole,
      roles: [...input.principal.roles],
      permissions: [...input.principal.permissions],
      principalType: 'platform_admin',
      authMethod: input.principal.authMethod,
      sessionId: input.principal.sessionId,
      mfaVerified: Boolean(input.principal.mfaVerified),
      ipAddress: input.principal.ipAddress,
      tenantId: input.tenantId ?? null
    }
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signatureB64 = createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
  return `v1.${payloadB64}.${signatureB64}`;
}

/**
 * Cryptographically verifies a forwarded `X-SCME-Principal-Context` envelope on `curriculum-scme`.
 * Binds signature, expiry, method, route path, and verified OIDC caller service account.
 */
export function verifyForwardedPrincipalContext(input: {
  headerValue: string | undefined;
  expectedMethod: string;
  expectedPath: string;
  verifiedCallerEmail: string;
  signingSecret?: string;
  nowMs?: number;
}): VerifiedPlatformPrincipal & { tenantId?: string | null } {
  if (!input.headerValue || !input.headerValue.trim()) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Missing signed human administrator principal context.',
      401
    );
  }

  const secret = resolveSigningSecret(input.signingSecret);
  const parts = input.headerValue.trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Malformed signed SCME principal context header.',
      401
    );
  }

  const [, payloadB64, sigB64] = parts;
  const expectedSig = createHmac('sha256', secret).update(payloadB64, 'utf8').digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    throw new ScmeError('SCME_PERMISSION_DENIED', 'Invalid SCME principal context signature encoding.', 401);
  }

  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Invalid signature on forwarded SCME principal context.',
      401
    );
  }

  let payload: ForwardedScmePrincipalPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as ForwardedScmePrincipalPayload;
  } catch {
    throw new ScmeError('SCME_PERMISSION_DENIED', 'Unparseable SCME principal context payload.', 401);
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (
    payload.v !== 1 ||
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number' ||
    payload.exp <= nowSec ||
    payload.iat > nowSec + SCME_MAX_CLOCK_SKEW_SECONDS ||
    payload.exp - payload.iat > SCME_MAX_PRINCIPAL_CONTEXT_TTL_SECONDS
  ) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Forwarded SCME principal context is expired or has an invalid validity window.',
      401
    );
  }

  if (payload.method !== input.expectedMethod.trim().toUpperCase()) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Forwarded SCME principal context HTTP method mismatch.',
      403
    );
  }

  if (normalizeScmeBoundPath(payload.path) !== normalizeScmeBoundPath(input.expectedPath)) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Forwarded SCME principal context path mismatch.',
      403
    );
  }

  if (payload.callerServiceAccount.toLowerCase() !== input.verifiedCallerEmail.trim().toLowerCase()) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Forwarded SCME principal context caller service account does not match verified OIDC identity.',
      403
    );
  }

  if (
    !payload.principal ||
    payload.principal.principalType !== 'platform_admin' ||
    !payload.principal.actorId?.trim() ||
    !payload.principal.email?.trim() ||
    !payload.principal.actorRole?.trim() ||
    !Array.isArray(payload.principal.roles) ||
    !Array.isArray(payload.principal.permissions)
  ) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      'Forwarded SCME principal context does not represent a valid platform administrator.',
      403
    );
  }

  return {
    actorId: payload.principal.actorId,
    email: payload.principal.email,
    actorRole: payload.principal.actorRole,
    roles: [...payload.principal.roles],
    permissions: [...payload.principal.permissions],
    principalType: 'platform_admin',
    authMethod: payload.principal.authMethod,
    sessionId: payload.principal.sessionId,
    mfaVerified: Boolean(payload.principal.mfaVerified),
    ipAddress: payload.principal.ipAddress || 'unknown',
    correlationId: payload.correlationId,
    tenantId: payload.principal.tenantId ?? null
  };
}

export interface ScmeOidcCallerMiddlewareOptions {
  expectedAudience: string | null;
  allowedCallerServiceAccounts: readonly string[];
  verifyServiceToken?: (token: string, expectedAudience: string) => Promise<GoogleServiceIdentity | undefined>;
  unauthenticatedPaths?: readonly string[];
}

/**
 * Enforces Google OIDC service-to-service authentication and strict caller service-account
 * allowlisting on ALL operational routes of standalone `curriculum-scme`.
 */
export function createScmeOidcCallerMiddleware(options: ScmeOidcCallerMiddlewareOptions): RequestHandler {
  const verifyToken = options.verifyServiceToken ?? verifyGoogleServiceIdentityToken;
  const allowedSet = new Set(
    options.allowedCallerServiceAccounts
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const openPaths = new Set(
    (options.unauthenticatedPaths ?? ['/health', '/api/v1/scme/health', '/healthz', '/readyz']).map(
      normalizeScmeBoundPath
    )
  );

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const normalizedPath = normalizeScmeBoundPath(req.path);
    const normalizedOriginal = normalizeScmeBoundPath(req.originalUrl || req.path);
    if (openPaths.has(normalizedPath) || openPaths.has(normalizedOriginal)) {
      next();
      return;
    }

    const correlationId = resolveRequestCorrelationId(req);
    const ipAddress = resolveRequestClientIp(req);
    const spoofedHeaders = detectSpoofedActorHeaders(req);

    if (!options.expectedAudience) {
      res.status(503).json({
        success: false,
        errorCode: 'SCME_CONFIGURATION_INVALID',
        error: 'SCME_SERVICE_AUDIENCE is not configured for service-to-service OIDC verification.',
        correlationId
      });
      return;
    }

    if (allowedSet.size === 0) {
      res.status(503).json({
        success: false,
        errorCode: 'SCME_CONFIGURATION_INVALID',
        error: 'SCME_ALLOWED_CALLER_SERVICE_ACCOUNTS is not configured; refusing unverified callers.',
        correlationId
      });
      return;
    }

    const rawServerlessAuth = req.headers['x-serverless-authorization'] as string | undefined;
    const isAccessAuthorizeRoute =
      normalizedPath === '/access/authorize' || normalizedOriginal === '/api/v1/scme/access/authorize';
    const rawAuth =
      rawServerlessAuth ||
      (isAccessAuthorizeRoute ? (req.headers.authorization as string | undefined) : undefined);
    const bearerToken = rawAuth?.startsWith('Bearer ') ? rawAuth.slice(7).trim() : null;

    if (!bearerToken) {
      TamperEvidentAuditService.logPlatformAction({
        actor: 'unauthenticated_caller',
        actorId: 'unauthenticated_caller',
        actorRole: 'internal_service',
        action: 'scme_service_oidc_blocked',
        target: normalizedOriginal,
        resourceType: 'scme_service_boundary',
        resourceId: normalizedOriginal,
        result: 'BLOCKED',
        outcome: 'BLOCKED',
        reason: 'Missing Google OIDC service-to-service identity token (X-Serverless-Authorization).',
        details: 'Missing Google OIDC service-to-service identity token (X-Serverless-Authorization).',
        ipAddress,
        correlationId,
        metadata: {
          principalType: 'internal_service',
          ...(spoofedHeaders.length > 0 ? { spoofedActorHeadersIgnored: spoofedHeaders } : {})
        }
      });
      res.status(401).json({
        success: false,
        errorCode: 'SCME_SERVICE_AUTH_FAILED',
        error: 'Google OIDC service-to-service authentication (X-Serverless-Authorization) is required.',
        correlationId
      });
      return;
    }

    let verified: GoogleServiceIdentity | undefined;
    try {
      verified = await verifyToken(bearerToken, options.expectedAudience);
    } catch {
      verified = undefined;
    }

    if (!verified || !verified.email) {
      TamperEvidentAuditService.logPlatformAction({
        actor: 'unverified_caller',
        actorId: 'unverified_caller',
        actorRole: 'internal_service',
        action: 'scme_service_oidc_blocked',
        target: normalizedOriginal,
        resourceType: 'scme_service_boundary',
        resourceId: normalizedOriginal,
        result: 'BLOCKED',
        outcome: 'BLOCKED',
        reason: 'Invalid, expired, wrong-issuer, or wrong-audience Google OIDC identity token.',
        details: 'Invalid, expired, wrong-issuer, or wrong-audience Google OIDC identity token.',
        ipAddress,
        correlationId,
        metadata: { principalType: 'internal_service' }
      });
      res.status(401).json({
        success: false,
        errorCode: 'SCME_SERVICE_AUTH_FAILED',
        error: 'Invalid or unauthorized Google OIDC service-to-service identity token.',
        correlationId
      });
      return;
    }

    const callerEmail = verified.email.trim().toLowerCase();
    if (!allowedSet.has(callerEmail)) {
      TamperEvidentAuditService.logPlatformAction({
        actor: callerEmail,
        actorId: callerEmail,
        actorRole: 'internal_service',
        action: 'scme_caller_sa_blocked',
        target: normalizedOriginal,
        resourceType: 'scme_service_boundary',
        resourceId: normalizedOriginal,
        result: 'BLOCKED',
        outcome: 'BLOCKED',
        reason: `Caller service account '${callerEmail}' is not authorized to invoke curriculum-scme.`,
        details: `Caller service account '${callerEmail}' is not authorized to invoke curriculum-scme.`,
        ipAddress,
        correlationId,
        metadata: {
          principalType: 'internal_service',
          callerServiceAccount: callerEmail
        }
      });
      res.status(403).json({
        success: false,
        errorCode: 'SCME_CALLER_UNAUTHORIZED',
        error: 'Calling service identity is not authorized to invoke curriculum-scme.',
        correlationId
      });
      return;
    }

    (req as ScmeAuthenticatedRequest).scmeVerifiedCaller = verified;
    next();
  };
}

/**
 * Standalone SCME Platform Authorization Middleware.
 *
 * Verifies the human administrator principal independently on `curriculum-scme`:
 *  - Path 1: Cryptographically signed `X-SCME-Principal-Context` forwarded by a verified
 *    `backend-runtime` OIDC caller (signature, method, path, caller SA, and TTL verified).
 *  - Path 2: Fallback to direct Central IAM JWT / platform session verification via
 *    the underlying `AuthorizationMiddleware` if no forwarded context header is present.
 *  - NEVER accepts an OIDC service token alone as a human administrator.
 *  - NEVER trusts spoofed client headers (`x-user-role`, `x-actor-id`, etc.).
 */
export function createStandaloneScmeAuthorizationMiddleware(options: {
  signingSecret?: string;
  fallbackAuthMiddleware?: Pick<AuthorizationMiddleware, 'requirePlatformPermission' | 'platformAdministrator'>;
}): Pick<AuthorizationMiddleware, 'requirePlatformPermission' | 'platformAdministrator'> {
  const resolveVerifiedPrincipal = (req: Request): VerifiedPlatformPrincipal | null => {
    const authReq = req as ScmeAuthenticatedRequest;
    const rawContext = req.headers[SCME_PRINCIPAL_CONTEXT_HEADER] as string | undefined;
    if (!rawContext) {
      return null;
    }
    if (!authReq.scmeVerifiedCaller?.email) {
      throw new ScmeError(
        'SCME_SERVICE_AUTH_FAILED',
        'Forwarded SCME principal context requires a verified Google OIDC service caller.',
        401
      );
    }
    const verifiedPrincipal = verifyForwardedPrincipalContext({
      headerValue: rawContext,
      expectedMethod: req.method,
      expectedPath: req.originalUrl || req.path,
      verifiedCallerEmail: authReq.scmeVerifiedCaller.email,
      signingSecret: options.signingSecret
    });
    authReq.platformPrincipal = verifiedPrincipal;
    return verifiedPrincipal;
  };

  const hasAnyPermission = (
    granted: readonly string[],
    required: PlatformPermissionCode | readonly PlatformPermissionCode[]
  ): boolean => {
    const requiredList = Array.isArray(required) ? required : [required];
    const grantedSet = new Set(granted);
    return requiredList.some(perm => grantedSet.has(perm));
  };

  return {
    platformAdministrator: (req: Request, res: Response, next: NextFunction): void => {
      const correlationId = resolveRequestCorrelationId(req);
      const rawContext = req.headers[SCME_PRINCIPAL_CONTEXT_HEADER] as string | undefined;
      if (rawContext) {
        try {
          resolveVerifiedPrincipal(req);
          next();
          return;
        } catch (err) {
          const status = err instanceof ScmeError ? err.statusCode : 401;
          const code = err instanceof ScmeError ? err.code : 'SCME_PERMISSION_DENIED';
          const message = err instanceof Error ? err.message : 'Platform administrator authentication failed.';
          res.status(status).json({ success: false, errorCode: code, error: message, correlationId });
          return;
        }
      }
      if (options.fallbackAuthMiddleware) {
        options.fallbackAuthMiddleware.platformAdministrator(req, res, next);
        return;
      }
      res.status(401).json({
        success: false,
        errorCode: 'SCME_PERMISSION_DENIED',
        error: 'Verified human platform administrator authentication is required; internal service tokens alone are rejected.',
        correlationId
      });
    },

    requirePlatformPermission: (
      permissions: PlatformPermissionCode | readonly PlatformPermissionCode[],
      meta?: {
        resourceType?: string;
        operation?: string;
        resolveResourceId?: (req: Request) => string | undefined;
      }
    ): RequestHandler => {
      const fallbackHandler = options.fallbackAuthMiddleware?.requirePlatformPermission(permissions, meta);

      return (req: Request, res: Response, next: NextFunction): void => {
        const correlationId = resolveRequestCorrelationId(req);
        const ipAddress = resolveRequestClientIp(req);
        const rawContext = req.headers[SCME_PRINCIPAL_CONTEXT_HEADER] as string | undefined;

        if (rawContext) {
          try {
            const principal = resolveVerifiedPrincipal(req);
            if (!principal || !hasAnyPermission(principal.permissions, permissions)) {
              TamperEvidentAuditService.logPlatformAction({
                actor: principal?.actorId || 'unknown_actor',
                actorId: principal?.actorId || 'unknown_actor',
                actorRole: principal?.actorRole || 'unknown',
                action: meta?.operation || 'scme_permission_denied',
                target: meta?.resolveResourceId?.(req) || req.originalUrl || req.path,
                resourceType: meta?.resourceType || 'scme_credential',
                resourceId: meta?.resolveResourceId?.(req) || req.path,
                result: 'BLOCKED',
                outcome: 'BLOCKED',
                reason: 'Platform administrator lacks required granular SCME permission.',
                details: 'Platform administrator lacks required granular SCME permission.',
                ipAddress,
                correlationId
              });
              res.status(403).json({
                success: false,
                errorCode: 'SCME_PERMISSION_DENIED',
                error: 'Insufficient platform administrator permissions for requested SCME operation.',
                correlationId
              });
              return;
            }
            next();
            return;
          } catch (err) {
            const status = err instanceof ScmeError ? err.statusCode : 401;
            const code = err instanceof ScmeError ? err.code : 'SCME_PERMISSION_DENIED';
            const message = err instanceof Error ? err.message : 'Platform administrator authorization failed.';
            res.status(status).json({ success: false, errorCode: code, error: message, correlationId });
            return;
          }
        }

        if (fallbackHandler) {
          fallbackHandler(req, res, next);
          return;
        }

        res.status(401).json({
          success: false,
          errorCode: 'SCME_PERMISSION_DENIED',
          error: 'Verified human platform administrator principal is required; internal OIDC service token alone cannot invoke human SCME routes.',
          correlationId
        });
      };
    }
  };
}
