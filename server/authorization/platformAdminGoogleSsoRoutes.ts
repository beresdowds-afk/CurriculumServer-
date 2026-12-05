/**
 * Curriculum Server Administration Plane & Curriculum Flow — Shared Google OAuth 2.0 / OIDC HTTP Routes.
 *
 * Endpoints mounted under `/api/v1`:
 *  - GET  /platform/auth/google/start         (Initiates Google OAuth 2.0 + PKCE S256 login for curriculum_server or curriculum_flow)
 *  - GET  /platform/auth/google/callback      (Verifies state, nonce, JWKS ID token, Central IAM; sets cookies or issues 60s opaque handoff)
 *  - GET  /platform/auth/session              (Validates & restores surface-scoped administrative session)
 *  - POST /platform/auth/handoff/create       (Authenticated admin mints 60s single-use opaque cross-surface handoff code)
 *  - POST /platform/auth/handoff/exchange     (Target surface exchanges opaque handoff code for first-party HttpOnly cookies)
 *  - POST /platform/auth/refresh              (Rotates HTTP-only refresh token with reuse detection across surfaces)
 *  - POST /platform/auth/logout               (Revokes central session group across BOTH surfaces by default, clears cookies)
 *  - POST /platform/auth/google/link/start    (Authenticated admin initiates explicit Google account linking)
 *  - POST /platform/auth/google/unlink        (Authorized admin unlinks Google identity & revokes sessions across surfaces)
 *  - POST /platform/auth/sessions/revoke      (Server-side revocation by sessionId, centralGroupId, or adminId across surfaces)
 *  - GET  /platform/auth/audit                (Read-only correlated cross-surface audit trail for authorized admins)
 */

import express, { type Request, type Response, type Router } from 'express';
import {
  ADMIN_OIDC_TX_COOKIE_NAME,
  ADMIN_REFRESH_COOKIE_NAME,
  ADMIN_SESSION_COOKIE_NAME,
  PlatformAdminGoogleSsoService,
  PlatformAdminSsoError,
  isPlatformGoogleOidcConfigured,
  normalizePlatformSurface,
  sanitizeReturnToPath,
  type PlatformAdminSurface
} from './platformAdminGoogleSsoService';
import { buildCorsPolicyConfig, evaluateCorsOrigin } from '../security/corsPolicy';

export interface PlatformAdminGoogleSsoRouterDependencies {
  getService: () => PlatformAdminGoogleSsoService;
  env?: NodeJS.ProcessEnv;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function isSecureRequest(req: Request, env: NodeJS.ProcessEnv): boolean {
  if (env.NODE_ENV === 'production') return true;
  if (env.ADMIN_COOKIE_CROSS_SITE === 'true') return true;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || '').toLowerCase();
  return proto === 'https';
}

function serializeCookie(
  name: string,
  value: string,
  options: {
    req: Request;
    env: NodeJS.ProcessEnv;
    maxAgeSeconds: number;
    path?: string;
    sameSite?: 'Lax' | 'Strict' | 'None';
  }
): string {
  const crossSite = options.env.ADMIN_COOKIE_CROSS_SITE === 'true';
  const secure = isSecureRequest(options.req, options.env);
  const sameSite = crossSite && secure ? 'None' : options.sameSite ?? 'Lax';
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path ?? '/'}`,
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
    'HttpOnly',
    `SameSite=${sameSite}`
  ];
  if (secure) parts.push('Secure');
  if (crossSite && secure) parts.push('Partitioned');
  return parts.join('; ');
}

function clearCookie(name: string, req: Request, env: NodeJS.ProcessEnv, path = '/'): string {
  return serializeCookie(name, '', { req, env, maxAgeSeconds: 0, path });
}

function appendSetCookies(res: Response, cookies: string[]): void {
  const existing = res.getHeader('Set-Cookie');
  const current = Array.isArray(existing)
    ? existing.map(String)
    : typeof existing === 'string'
    ? [existing]
    : [];
  res.setHeader('Set-Cookie', [...current, ...cookies]);
}

function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function wantsJsonResponse(req: Request): boolean {
  const mode = typeof req.query.mode === 'string' ? req.query.mode.toLowerCase() : '';
  if (mode === 'json') return true;
  if (mode === 'redirect') return false;
  const accept = String(req.headers.accept || '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

function buildFrontendRedirectUrl(
  returnTo: string,
  queryUpdates: Record<string, string>,
  surface: PlatformAdminSurface = 'curriculum_server'
): string {
  const safePath = sanitizeReturnToPath(returnTo, surface);
  const [pathAndQuery, hashFragment] = safePath.split('#');
  const [pathname, existingSearch] = pathAndQuery.split('?');
  const params = new URLSearchParams(existingSearch || '');
  for (const [k, v] of Object.entries(queryUpdates)) {
    params.set(k, v);
  }
  const qs = params.toString();
  const base = `${pathname || '/'}${qs ? `?${qs}` : ''}`;
  return hashFragment !== undefined ? `${base}#${hashFragment}` : base;
}

function buildCrossOriginHandoffRedirectUrl(
  targetOrigin: string,
  surface: PlatformAdminSurface,
  handoffCode: string,
  returnTo: string
): string {
  const hashDest = surface === 'curriculum_flow' ? '#/flow_admin' : '#/platform_overview';
  const params = new URLSearchParams({
    handoff_code: handoffCode,
    handoff_return: sanitizeReturnToPath(returnTo, surface)
  });
  return `${targetOrigin}/?${params.toString()}${hashDest}`;
}

/**
 * CSRF protection for cookie-authenticated state-changing POST endpoints:
 * verifies Origin matches Host/X-Forwarded-Host or CORS allowlist, or requires
 * explicit custom AJAX header (`X-Requested-With`).
 */
function verifyCsrfForCookieMutation(req: Request, env: NodeJS.ProcessEnv): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const requestHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
      if (requestHost && originHost === requestHost) return true;
    } catch {
      return false;
    }
    const corsDecision = evaluateCorsOrigin(origin, buildCorsPolicyConfig(env));
    return corsDecision.allowed;
  }
  if (typeof req.headers['x-requested-with'] === 'string' && req.headers['x-requested-with'].trim().length > 0) {
    return true;
  }
  if (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) {
    return true;
  }
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  return true;
}

function sendError(req: Request, res: Response, err: unknown): void {
  const correlationId = (req as { correlationId?: string }).correlationId;
  if (err instanceof PlatformAdminSsoError) {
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
    error: 'An unexpected Administration Plane authentication error occurred.',
    code: 'PLATFORM_AUTH_INTERNAL_ERROR',
    correlationId,
    timestamp: new Date().toISOString()
  });
}

function sendOk(req: Request, res: Response, data: unknown, status = 200): void {
  res.status(status).json({
    success: true,
    data,
    correlationId: (req as { correlationId?: string }).correlationId,
    timestamp: new Date().toISOString()
  });
}

export function createPlatformAdminGoogleSsoRouter(
  deps: PlatformAdminGoogleSsoRouterDependencies
): Router {
  const router = express.Router();
  const env = deps.env ?? process.env;

  const setNoStore = (_req: Request, res: Response, next: express.NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  };

  router.use('/platform/auth', setNoStore);

  // =========================================================================
  // 1. GET /platform/auth/google/start
  // =========================================================================
  router.get('/platform/auth/google/start', async (req, res) => {
    const surface = normalizePlatformSurface(typeof req.query.surface === 'string' ? req.query.surface : null);
    try {
      const defaultReturn = surface === 'curriculum_flow' ? '/#/flow_admin' : '/#/platform_overview';
      const returnTo = typeof req.query.returnTo === 'string' ? req.query.returnTo : defaultReturn;
      const targetOrigin = typeof req.query.targetOrigin === 'string' ? req.query.targetOrigin : null;
      const redirectUri = typeof req.query.redirectUri === 'string' ? req.query.redirectUri : null;

      const started = await deps.getService().startGoogleSso({
        intent: 'login',
        surface,
        targetOrigin,
        redirectUri,
        returnTo,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });

      appendSetCookies(res, [
        serializeCookie(ADMIN_OIDC_TX_COOKIE_NAME, started.txCookieValue, {
          req,
          env,
          maxAgeSeconds: started.txCookieMaxAgeSeconds,
          path: '/api/v1/platform/auth/google',
          sameSite: 'Lax'
        })
      ]);

      if (wantsJsonResponse(req)) {
        sendOk(req, res, {
          authorizationUrl: started.authorizationUrl,
          expiresAt: started.expiresAt,
          intent: started.intent,
          surface: started.surface,
          targetOrigin: started.targetOrigin
        });
        return;
      }

      res.redirect(302, started.authorizationUrl);
    } catch (err) {
      if (!wantsJsonResponse(req) && err instanceof PlatformAdminSsoError) {
        const fallbackPath = surface === 'curriculum_flow' ? '/#/flow_admin' : '/#/platform_overview';
        const redirectTarget = buildFrontendRedirectUrl(fallbackPath, { auth_error: err.code }, surface);
        res.redirect(302, redirectTarget);
        return;
      }
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 2. GET /platform/auth/google/callback (also handles trailing slash)
  // =========================================================================
  router.get(['/platform/auth/google/callback', '/platform/auth/google/callback/'], async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const txCookieValue = cookies[ADMIN_OIDC_TX_COOKIE_NAME] || null;
    const existingSessionToken = cookies[ADMIN_SESSION_COOKIE_NAME] || null;

    // Always clear the single-use transaction binding cookie on callback completion/failure
    const clearTxCookie = clearCookie(ADMIN_OIDC_TX_COOKIE_NAME, req, env, '/api/v1/platform/auth/google');

    try {
      const result = await deps.getService().completeGoogleSsoCallback({
        state: typeof req.query.state === 'string' ? req.query.state : null,
        code: typeof req.query.code === 'string' ? req.query.code : null,
        error: typeof req.query.error === 'string' ? req.query.error : null,
        errorDescription: typeof req.query.error_description === 'string' ? req.query.error_description : null,
        txCookieValue,
        existingSessionToken,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });

      if (result.mode === 'link') {
        appendSetCookies(res, [clearTxCookie]);
        if (wantsJsonResponse(req)) {
          sendOk(req, res, {
            linked: true,
            adminId: result.linkedAdminId,
            googleEmail: result.googleEmail
          });
          return;
        }
        res.redirect(302, buildFrontendRedirectUrl(result.returnTo, { google_linked: '1' }));
        return;
      }

      if (result.mode === 'handoff') {
        appendSetCookies(res, [clearTxCookie]);
        const redirectUrl = buildCrossOriginHandoffRedirectUrl(
          result.targetOrigin,
          result.surface,
          result.handoffCode,
          result.returnTo
        );
        if (wantsJsonResponse(req)) {
          sendOk(req, res, {
            mode: 'handoff',
            surface: result.surface,
            targetOrigin: result.targetOrigin,
            handoffCode: result.handoffCode,
            handoffExpiresAt: result.handoffExpiresAt,
            returnTo: result.returnTo,
            redirectUrl
          });
          return;
        }
        res.redirect(302, redirectUrl);
        return;
      }

      appendSetCookies(res, [
        clearTxCookie,
        serializeCookie(ADMIN_SESSION_COOKIE_NAME, result.sessionCookieValue, {
          req,
          env,
          maxAgeSeconds: result.sessionMaxAgeSeconds,
          path: '/',
          sameSite: 'Lax'
        }),
        serializeCookie(ADMIN_REFRESH_COOKIE_NAME, result.refreshCookieValue, {
          req,
          env,
          maxAgeSeconds: result.refreshMaxAgeSeconds,
          path: '/api/v1/platform/auth',
          sameSite: 'Lax'
        })
      ]);

      if (wantsJsonResponse(req)) {
        sendOk(req, res, result.session);
        return;
      }

      res.redirect(302, buildFrontendRedirectUrl(result.returnTo, { sso: 'ok' }, result.surface));
    } catch (err) {
      appendSetCookies(res, [clearTxCookie]);
      if (!wantsJsonResponse(req) && err instanceof PlatformAdminSsoError) {
        const isFlowError = err.code === 'FLOW_SURFACE_UNAUTHORIZED';
        const fallbackSurface: PlatformAdminSurface = isFlowError ? 'curriculum_flow' : 'curriculum_server';
        const fallbackPath = isFlowError ? '/#/flow_admin' : '/#/platform_overview';
        res.redirect(
          302,
          buildFrontendRedirectUrl(fallbackPath, { auth_error: err.code }, fallbackSurface)
        );
        return;
      }
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 3. GET /platform/auth/session
  // =========================================================================
  router.get('/platform/auth/session', async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const sessionToken = cookies[ADMIN_SESSION_COOKIE_NAME];
    const googleSsoConfigured = isPlatformGoogleOidcConfigured(env);
    const requestedSurface =
      typeof req.query.surface === 'string' && req.query.surface.trim()
        ? normalizePlatformSurface(req.query.surface)
        : undefined;

    if (!sessionToken) {
      sendOk(req, res, {
        authenticated: false,
        authDomain: 'curriculum_server_administration_plane',
        surface: requestedSurface ?? 'curriculum_server',
        googleSsoConfigured
      });
      return;
    }

    try {
      const validated = await deps.getService().validateSessionToken(
        sessionToken,
        requestedSurface ? { requiredSurface: requestedSurface } : undefined
      );
      sendOk(req, res, {
        ...validated.publicView,
        googleSsoConfigured
      });
    } catch (err) {
      if (
        err instanceof PlatformAdminSsoError &&
        (err.statusCode === 401 || err.statusCode === 403)
      ) {
        const preserveCookieForOtherSurface =
          err.code === 'FLOW_SURFACE_UNAUTHORIZED' || err.code === 'SERVER_SURFACE_UNAUTHORIZED';
        if (!preserveCookieForOtherSurface) {
          appendSetCookies(res, [
            clearCookie(ADMIN_SESSION_COOKIE_NAME, req, env, '/'),
            clearCookie(ADMIN_REFRESH_COOKIE_NAME, req, env, '/api/v1/platform/auth')
          ]);
        }
        res.status(err.statusCode).json({
          success: false,
          authenticated: false,
          googleSsoConfigured,
          error: err.message,
          code: err.code,
          correlationId: (req as { correlationId?: string }).correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 3b. POST /platform/auth/handoff/create (Cross-Surface Handoff Issuance)
  // =========================================================================
  router.post('/platform/auth/handoff/create', async (req, res) => {
    if (!verifyCsrfForCookieMutation(req, env)) {
      res.status(403).json({
        success: false,
        code: 'CSRF_VALIDATION_FAILED',
        error: 'Cross-site request rejected.',
        timestamp: new Date().toISOString()
      });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const sessionToken = cookies[ADMIN_SESSION_COOKIE_NAME] || '';
    try {
      const targetSurface = normalizePlatformSurface(
        typeof req.body?.targetSurface === 'string' ? req.body.targetSurface : 'curriculum_flow'
      );
      const targetOrigin =
        typeof req.body?.targetOrigin === 'string' && req.body.targetOrigin.trim()
          ? req.body.targetOrigin.trim()
          : null;
      const returnTo = typeof req.body?.returnTo === 'string' ? req.body.returnTo : null;

      const handoff = await deps.getService().createCrossSurfaceHandoff({
        sessionToken,
        targetSurface,
        targetOrigin,
        returnTo,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });
      sendOk(req, res, handoff);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 3c. POST /platform/auth/handoff/exchange (Single-Use Handoff Redemption)
  // =========================================================================
  router.post('/platform/auth/handoff/exchange', async (req, res) => {
    if (!verifyCsrfForCookieMutation(req, env)) {
      res.status(403).json({
        success: false,
        code: 'CSRF_VALIDATION_FAILED',
        error: 'Cross-site request rejected.',
        timestamp: new Date().toISOString()
      });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const existingSessionToken = cookies[ADMIN_SESSION_COOKIE_NAME] || null;
    try {
      const handoffCode = typeof req.body?.handoffCode === 'string' ? req.body.handoffCode : '';
      const expectedSurface =
        typeof req.body?.targetSurface === 'string' && req.body.targetSurface.trim()
          ? normalizePlatformSurface(req.body.targetSurface)
          : undefined;
      const requestOrigin =
        typeof req.headers.origin === 'string' && req.headers.origin.trim()
          ? req.headers.origin.trim()
          : null;

      const exchanged = await deps.getService().exchangeCrossSurfaceHandoff({
        handoffCode,
        expectedSurface,
        requestOrigin,
        existingSessionToken,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });

      appendSetCookies(res, [
        serializeCookie(ADMIN_SESSION_COOKIE_NAME, exchanged.sessionCookieValue, {
          req,
          env,
          maxAgeSeconds: exchanged.sessionMaxAgeSeconds,
          path: '/',
          sameSite: 'Lax'
        }),
        serializeCookie(ADMIN_REFRESH_COOKIE_NAME, exchanged.refreshCookieValue, {
          req,
          env,
          maxAgeSeconds: exchanged.refreshMaxAgeSeconds,
          path: '/api/v1/platform/auth',
          sameSite: 'Lax'
        })
      ]);

      sendOk(req, res, {
        ...exchanged.session,
        returnTo: exchanged.returnTo
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 4. POST /platform/auth/refresh (Rotating Refresh Token)
  // =========================================================================
  router.post('/platform/auth/refresh', async (req, res) => {
    if (!verifyCsrfForCookieMutation(req, env)) {
      res.status(403).json({
        success: false,
        code: 'CSRF_VALIDATION_FAILED',
        error: 'Cross-site request rejected.',
        timestamp: new Date().toISOString()
      });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const refreshToken = cookies[ADMIN_REFRESH_COOKIE_NAME] || '';
    try {
      const rotated = await deps.getService().refreshSession({
        refreshToken,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });
      appendSetCookies(res, [
        serializeCookie(ADMIN_REFRESH_COOKIE_NAME, rotated.nextRefreshCookieValue, {
          req,
          env,
          maxAgeSeconds: rotated.refreshMaxAgeSeconds,
          path: '/api/v1/platform/auth',
          sameSite: 'Lax'
        })
      ]);
      sendOk(req, res, rotated.session);
    } catch (err) {
      appendSetCookies(res, [
        clearCookie(ADMIN_SESSION_COOKIE_NAME, req, env, '/'),
        clearCookie(ADMIN_REFRESH_COOKIE_NAME, req, env, '/api/v1/platform/auth')
      ]);
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 5. POST /platform/auth/logout (Cross-Surface by Default)
  // =========================================================================
  router.post('/platform/auth/logout', async (req, res) => {
    if (!verifyCsrfForCookieMutation(req, env)) {
      res.status(403).json({
        success: false,
        code: 'CSRF_VALIDATION_FAILED',
        error: 'Cross-site request rejected.',
        timestamp: new Date().toISOString()
      });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const scope = req.body?.scope === 'current_surface' ? 'current_surface' : 'all_surfaces';
    try {
      const result = await deps.getService().logoutSession({
        sessionToken: cookies[ADMIN_SESSION_COOKIE_NAME] || null,
        refreshToken: cookies[ADMIN_REFRESH_COOKIE_NAME] || null,
        scope,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });
      appendSetCookies(res, [
        clearCookie(ADMIN_SESSION_COOKIE_NAME, req, env, '/'),
        clearCookie(ADMIN_REFRESH_COOKIE_NAME, req, env, '/api/v1/platform/auth'),
        clearCookie(ADMIN_OIDC_TX_COOKIE_NAME, req, env, '/api/v1/platform/auth/google')
      ]);
      sendOk(req, res, result);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 6. POST /platform/auth/google/link/start (Authenticated Account Linking)
  // =========================================================================
  router.post('/platform/auth/google/link/start', async (req, res) => {
    if (!verifyCsrfForCookieMutation(req, env)) {
      res.status(403).json({
        success: false,
        code: 'CSRF_VALIDATION_FAILED',
        error: 'Cross-site request rejected.',
        timestamp: new Date().toISOString()
      });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const sessionToken = cookies[ADMIN_SESSION_COOKIE_NAME];
    try {
      const validated = await deps.getService().validateSessionToken(sessionToken || '');
      const returnTo = typeof req.body?.returnTo === 'string' ? req.body.returnTo : '/#/iam_governance';
      const started = await deps.getService().startGoogleSso({
        intent: 'link',
        surface: validated.session.surface,
        targetAdminId: validated.administrator.id,
        returnTo,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });
      appendSetCookies(res, [
        serializeCookie(ADMIN_OIDC_TX_COOKIE_NAME, started.txCookieValue, {
          req,
          env,
          maxAgeSeconds: started.txCookieMaxAgeSeconds,
          path: '/api/v1/platform/auth/google',
          sameSite: 'Lax'
        })
      ]);
      sendOk(req, res, {
        authorizationUrl: started.authorizationUrl,
        expiresAt: started.expiresAt,
        intent: started.intent
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 7. POST /platform/auth/google/unlink
  // =========================================================================
  router.post('/platform/auth/google/unlink', async (req, res) => {
    if (!verifyCsrfForCookieMutation(req, env)) {
      res.status(403).json({
        success: false,
        code: 'CSRF_VALIDATION_FAILED',
        error: 'Cross-site request rejected.',
        timestamp: new Date().toISOString()
      });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    try {
      const validated = await deps.getService().validateSessionToken(cookies[ADMIN_SESSION_COOKIE_NAME] || '');
      const targetAdminId =
        typeof req.body?.targetAdminId === 'string' && req.body.targetAdminId.trim()
          ? req.body.targetAdminId.trim()
          : validated.administrator.id;
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'authorized_unlink';
      const result = await deps.getService().unlinkGoogleIdentity({
        actor: validated.administrator,
        targetAdminId,
        reason,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });
      if (targetAdminId === validated.administrator.id && result.unlinked) {
        appendSetCookies(res, [
          clearCookie(ADMIN_SESSION_COOKIE_NAME, req, env, '/'),
          clearCookie(ADMIN_REFRESH_COOKIE_NAME, req, env, '/api/v1/platform/auth')
        ]);
      }
      sendOk(req, res, result);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 8. POST /platform/auth/sessions/revoke
  // =========================================================================
  router.post('/platform/auth/sessions/revoke', async (req, res) => {
    if (!verifyCsrfForCookieMutation(req, env)) {
      res.status(403).json({
        success: false,
        code: 'CSRF_VALIDATION_FAILED',
        error: 'Cross-site request rejected.',
        timestamp: new Date().toISOString()
      });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    try {
      const validated = await deps.getService().validateSessionToken(cookies[ADMIN_SESSION_COOKIE_NAME] || '');
      const result = await deps.getService().revokeSessions({
        actor: validated.administrator,
        targetAdminId: typeof req.body?.targetAdminId === 'string' ? req.body.targetAdminId.trim() : undefined,
        targetSessionId: typeof req.body?.targetSessionId === 'string' ? req.body.targetSessionId.trim() : undefined,
        targetCentralGroupId:
          typeof req.body?.targetCentralGroupId === 'string' ? req.body.targetCentralGroupId.trim() : undefined,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        ipAddress: extractClientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null
      });
      sendOk(req, res, result);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // =========================================================================
  // 9. GET /platform/auth/audit
  // =========================================================================
  router.get('/platform/auth/audit', async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    try {
      const validated = await deps.getService().validateSessionToken(cookies[ADMIN_SESSION_COOKIE_NAME] || '');
      const limit = Number(req.query.limit || 50);
      const events = await deps.getService().listAuditEvents(
        validated.administrator,
        Number.isFinite(limit) ? limit : 50
      );
      sendOk(req, res, { events });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  return router;
}
