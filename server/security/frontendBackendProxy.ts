/**
 * Priority 3 (P3.5) — SSRF-Safe Frontend-to-Backend API Reverse Proxy.
 *
 * Used by standalone `curriculum-server` (`curriculumserver.com.ng`) and
 * `curriculum-flow` (`curriculumflow.com.ng`) Express runtimes to route `/api/*`
 * traffic deterministically to `unified-backend` without stubbing sync or APIs.
 *
 * Security Invariants:
 *  - Validates `UNIFIED_BACKEND_URL` strictly against SSRF / metadata IP / embedded credentials.
 *  - Requires `https://` in production (`NODE_ENV === 'production'`); allows localhost HTTP only in non-prod/tests.
 *  - Preserves authentication (`Authorization`), tenant scoping (`X-Tenant-ID`, `X-Application-Instance-ID`),
 *    correlation (`X-Correlation-ID`), and idempotency (`Idempotency-Key`) headers.
 *  - Strips hop-by-hop headers and enforces bounded upstream timeouts.
 *  - Never fakes success when upstream is unavailable or unconfigured; fails closed with 502/503/504.
 */

import type { Request, Response } from 'express';

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '0.0.0.0'
]);

const FORWARDED_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'accept',
  'origin',
  'cookie',
  'idempotency-key',
  'x-correlation-id',
  'x-tenant-id',
  'x-application-instance-id',
  'x-application-id',
  'x-requested-with',
  'x-edge-node-secret',
  'x-edge-signature'
] as const;

const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'cache-control',
  'x-correlation-id',
  'x-curriculum-service',
  'x-curriculum-commit',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'retry-after',
  'vary',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers'
] as const;

export interface ValidatedBackendUpstream {
  readonly origin: string;
  readonly baseUrl: URL;
}

export function validateUnifiedBackendUrl(
  rawUrl: string | undefined,
  options?: { allowInsecureLocalhost?: boolean }
): ValidatedBackendUpstream | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('BACKEND_UPSTREAM_URL_INVALID: UNIFIED_BACKEND_URL must be a valid URL.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('BACKEND_UPSTREAM_URL_INVALID: UNIFIED_BACKEND_URL must not embed credentials.');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(hostname)) {
    throw new Error('BACKEND_UPSTREAM_URL_FORBIDDEN: Cloud metadata or zero-address upstream host is blocked.');
  }

  const isLocalhost = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  const allowLocalHttp =
    options?.allowInsecureLocalhost === true || process.env.NODE_ENV !== 'production';

  if (parsed.protocol === 'https:') {
    return { origin: parsed.origin, baseUrl: parsed };
  }
  if (parsed.protocol === 'http:' && isLocalhost && allowLocalHttp) {
    return { origin: parsed.origin, baseUrl: parsed };
  }

  throw new Error('BACKEND_UPSTREAM_URL_INVALID: UNIFIED_BACKEND_URL must use HTTPS in production.');
}

export interface FrontendBackendProxyOptions {
  readonly upstreamUrl?: string;
  readonly sourceService: 'curriculum-server' | 'curriculum-flow';
  readonly sourceAppIdentity: 'curriculum_server' | 'curriculum_flow';
  readonly timeoutMs?: number;
  readonly allowInsecureLocalhost?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export function createFrontendBackendProxyHandler(options: FrontendBackendProxyOptions) {
  const upstream = validateUnifiedBackendUrl(options.upstreamUrl, {
    allowInsecureLocalhost: options.allowInsecureLocalhost
  });
  const timeoutMs = Math.min(30_000, Math.max(1_000, Math.floor(options.timeoutMs ?? 15_000)));
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    configured: Boolean(upstream),
    upstreamOrigin: upstream?.origin ?? null,
    handler: async (req: Request, res: Response): Promise<void> => {
      if (!upstream) {
        res.status(503).json({
          success: false,
          code: 'BACKEND_UPSTREAM_UNCONFIGURED',
          error: `${options.sourceService} is not configured with UNIFIED_BACKEND_URL; refusing to fabricate API or sync responses.`,
          service: options.sourceService,
          appIdentity: options.sourceAppIdentity,
          timestamp: new Date().toISOString()
        });
        return;
      }

      // Build canonical upstream target URL preserving path and query string without open-redirect path traversal
      const relativeTarget = req.originalUrl.startsWith('/') ? req.originalUrl : `/${req.originalUrl}`;
      const targetUrl = new URL(relativeTarget, upstream.baseUrl);
      if (targetUrl.origin !== upstream.origin) {
        res.status(400).json({
          success: false,
          code: 'PROXY_TARGET_ORIGIN_MISMATCH',
          error: 'Rejected proxy request attempting to escape configured backend origin.'
        });
        return;
      }

      const headers: Record<string, string> = {
        'x-forwarded-host': String(req.headers.host || ''),
        'x-forwarded-proto': req.protocol || 'https',
        'x-curriculum-proxy-source': options.sourceService
      };

      for (const name of FORWARDED_REQUEST_HEADERS) {
        const val = req.headers[name];
        if (typeof val === 'string' && val.length > 0) {
          headers[name] = val;
        } else if (Array.isArray(val) && val.length > 0) {
          headers[name] = val.join(', ');
        }
      }

      const method = req.method.toUpperCase();
      let body: string | undefined;
      if (method !== 'GET' && method !== 'HEAD' && req.body !== undefined) {
        if (typeof req.body === 'string') {
          body = req.body;
        } else if (Buffer.isBuffer(req.body)) {
          body = req.body.toString('utf8');
        } else if (Object.keys(req.body as Record<string, unknown>).length > 0 || Array.isArray(req.body)) {
          body = JSON.stringify(req.body);
          if (!headers['content-type']) {
            headers['content-type'] = 'application/json';
          }
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const upstreamRes = await fetchImpl(targetUrl.toString(), {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: controller.signal
        });
        clearTimeout(timer);

        for (const headerName of FORWARDED_RESPONSE_HEADERS) {
          const val = upstreamRes.headers.get(headerName);
          if (val !== null) {
            res.setHeader(headerName, val);
          }
        }

        // Preserve multiple Set-Cookie headers for HTTP-only authentication & OIDC transaction cookies
        const setCookieValues =
          typeof (upstreamRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === 'function'
            ? (upstreamRes.headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
            : upstreamRes.headers.get('set-cookie')
            ? [upstreamRes.headers.get('set-cookie') as string]
            : [];
        if (setCookieValues.length > 0) {
          res.setHeader('set-cookie', setCookieValues);
        }

        // Preserve safe Location header on 3xx responses (e.g. OAuth 2.0 redirects)
        if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
          const location = upstreamRes.headers.get('location');
          if (location && !/^\s*(?:javascript|data|vbscript):/i.test(location)) {
            res.setHeader('location', location);
          }
        }

        res.setHeader('X-Curriculum-Proxied-By', options.sourceService);

        const rawPayload = Buffer.from(await upstreamRes.arrayBuffer());
        res.status(upstreamRes.status).send(rawPayload);
      } catch (err: unknown) {
        clearTimeout(timer);
        const isTimeout = err instanceof Error && err.name === 'AbortError';
        res.status(isTimeout ? 504 : 502).json({
          success: false,
          code: isTimeout ? 'BACKEND_UPSTREAM_TIMEOUT' : 'BACKEND_UPSTREAM_UNAVAILABLE',
          error: isTimeout
            ? 'Unified backend request timed out.'
            : 'Unified backend is currently unreachable from the frontend proxy.',
          service: options.sourceService,
          timestamp: new Date().toISOString()
        });
      }
    }
  };
}
