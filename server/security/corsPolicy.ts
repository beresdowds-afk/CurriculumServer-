/**
 * Priority 3 (P3.6) — Strict Allowlist-Based CORS Policy & Express Middleware.
 *
 * Security Invariants:
 *  - NEVER reflects arbitrary request `Origin` headers.
 *  - NEVER emits `Access-Control-Allow-Origin: *` alongside `Access-Control-Allow-Credentials: true`.
 *  - Explicitly allows only canonical production frontend origins + verified tenant subdomains
 *    under `*.curriculumflow.com.ng` + strictly validated `https://` entries in `CORS_ALLOWED_ORIGINS`.
 *  - Allows `http://localhost:*` / `http://127.0.0.1:*` ONLY when `NODE_ENV !== 'production'`.
 *  - Always sets `Vary: Origin` so CDN/proxy caches never serve cross-origin headers to another origin.
 *  - Explicitly rejects unauthorized cross-origin `OPTIONS` preflights and cross-origin API calls
 *    with HTTP 403 (`CORS_ORIGIN_FORBIDDEN`) without echoing `Access-Control-Allow-Origin`.
 */

import type { NextFunction, Request, Response } from 'express';

export const CANONICAL_PRODUCTION_CORS_ORIGINS: readonly string[] = [
  'https://curriculumserver.com.ng',
  'https://www.curriculumserver.com.ng',
  'https://curriculumflow.com.ng',
  'https://www.curriculumflow.com.ng'
];

const TENANT_FLOW_SUBDOMAIN_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.curriculumflow\.com\.ng$/;
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;

export const CORS_ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
export const CORS_ALLOWED_HEADERS =
  'Content-Type, Authorization, X-Correlation-ID, X-Tenant-ID, X-Application-Instance-ID, X-Application-ID, X-Requested-With, Idempotency-Key';
export const CORS_EXPOSED_HEADERS =
  'X-Correlation-ID, X-Curriculum-Service, X-Curriculum-App, X-Curriculum-Commit';

export interface CorsPolicyConfig {
  readonly isProduction: boolean;
  readonly allowedExactOrigins: ReadonlySet<string>;
  readonly allowTenantFlowSubdomains: boolean;
  readonly allowLocalDevOrigins: boolean;
  readonly invalidConfiguredOrigins: readonly string[];
}

function normalizeExactOrigin(raw: string, isProduction: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null') {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  if (isProduction) {
    if (parsed.protocol !== 'https:') return null;
    if (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1'
    ) {
      return null;
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  return parsed.origin.toLowerCase();
}

export function buildCorsPolicyConfig(env: NodeJS.ProcessEnv = process.env): CorsPolicyConfig {
  const isProduction = env.NODE_ENV === 'production';
  const allowedExactOrigins = new Set<string>(
    CANONICAL_PRODUCTION_CORS_ORIGINS.map(origin => origin.toLowerCase())
  );
  const invalidConfiguredOrigins: string[] = [];

  const rawExtra = (env.CORS_ALLOWED_ORIGINS || '').trim();
  if (rawExtra) {
    for (const token of rawExtra.split(',')) {
      const candidate = token.trim();
      if (!candidate) continue;
      const normalized = normalizeExactOrigin(candidate, isProduction);
      if (!normalized) {
        invalidConfiguredOrigins.push(candidate);
      } else {
        allowedExactOrigins.add(normalized);
      }
    }
  }

  return {
    isProduction,
    allowedExactOrigins,
    allowTenantFlowSubdomains: true,
    allowLocalDevOrigins: !isProduction,
    invalidConfiguredOrigins
  };
}

export interface CorsEvaluationResult {
  allowed: boolean;
  normalizedOrigin: string | null;
  reason: string;
}

export function evaluateCorsOrigin(
  rawOrigin: string | undefined,
  config: CorsPolicyConfig
): CorsEvaluationResult {
  if (!rawOrigin || !rawOrigin.trim()) {
    return { allowed: true, normalizedOrigin: null, reason: 'same_origin_or_non_browser' };
  }

  const trimmed = rawOrigin.trim();
  if (trimmed === '*' || trimmed.toLowerCase() === 'null') {
    return { allowed: false, normalizedOrigin: null, reason: 'wildcard_or_null_origin_forbidden' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, normalizedOrigin: null, reason: 'malformed_origin' };
  }

  const normalized = parsed.origin.toLowerCase();
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { allowed: false, normalizedOrigin: null, reason: 'unsupported_protocol' };
  }

  if (config.allowedExactOrigins.has(normalized)) {
    return { allowed: true, normalizedOrigin: normalized, reason: 'exact_allowlist_match' };
  }

  if (config.allowTenantFlowSubdomains && TENANT_FLOW_SUBDOMAIN_RE.test(normalized)) {
    return { allowed: true, normalizedOrigin: normalized, reason: 'authorized_tenant_subdomain' };
  }

  if (config.allowLocalDevOrigins && LOCAL_DEV_ORIGIN_RE.test(normalized)) {
    return { allowed: true, normalizedOrigin: normalized, reason: 'non_production_local_dev_origin' };
  }

  return { allowed: false, normalizedOrigin: null, reason: 'origin_not_in_allowlist' };
}

export function createStrictCorsMiddleware(
  configOrEnv: CorsPolicyConfig | NodeJS.ProcessEnv = process.env
) {
  const config: CorsPolicyConfig =
    'allowedExactOrigins' in configOrEnv
      ? (configOrEnv as CorsPolicyConfig)
      : buildCorsPolicyConfig(configOrEnv as NodeJS.ProcessEnv);

  return function strictCorsMiddleware(req: Request, res: Response, next: NextFunction): void {
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

    // Always append Vary: Origin so intermediary caches key responses by Origin
    res.vary('Origin');

    if (!rawOrigin) {
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
      return;
    }

    const decision = evaluateCorsOrigin(rawOrigin, config);
    if (!decision.allowed || !decision.normalizedOrigin) {
      // Never emit Access-Control-Allow-Origin or Access-Control-Allow-Credentials for disallowed origins
      if (req.method === 'OPTIONS' || req.path.startsWith('/api')) {
        res.status(403).json({
          success: false,
          code: 'CORS_ORIGIN_FORBIDDEN',
          error: 'Cross-origin request rejected: origin is not permitted by the production CORS allowlist.',
          correlationId: (req as unknown as { correlationId?: string }).correlationId
        });
        return;
      }
      next();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', decision.normalizedOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', CORS_ALLOWED_METHODS);
    res.setHeader('Access-Control-Allow-Headers', CORS_ALLOWED_HEADERS);
    res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSED_HEADERS);
    res.setHeader('Access-Control-Max-Age', '600');

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  };
}
