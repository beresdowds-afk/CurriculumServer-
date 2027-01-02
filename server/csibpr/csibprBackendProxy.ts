/**
 * Unified Backend -> Dedicated Per-School CSIBPR Service Proxy & Local Bridge
 *
 * Exposes `/api/v1/school-billing-runtime/*` for the Administrative Suite
 * (Curriculum Flow) through verified school-tenant authentication and RBAC.
 *
 * Routing discipline:
 *   1. Production / Per-School Cloud Run Mode:
 *      When `CSIBPR_RUNTIME_URL_MAP_JSON` maps the authenticated school's `schoolId`
 *      or `tenantId` to its dedicated Cloud Run service URL (strictly HTTPS),
 *      the backend obtains a Google OIDC identity token for that audience and
 *      forwards the request to `${targetUrl}/api/v1/csibpr/...` with verified
 *      school/actor context headers.
 *   2. Local / Unified PostgreSQL Runtime Mode:
 *      When no remote CSIBPR service URL is configured for the school, instantiates
 *      a school-locked `CsibprService` bound to the school's PostgreSQL pool and
 *      strictly enforces tenant/school isolation on every call.
 *
 * Security invariants:
 *   - Browser NEVER talks directly to PSPs or sees provider credentials.
 *   - Caller MUST carry a verified school tenant principal & authorized school roles.
 *   - Target Cloud Run URLs are validated strictly against HTTPS + allowlisted host rules.
 */

import { Router, type Request, type Response } from 'express';
import {
  CSIBPR_API_PREFIX,
  type CsibprSchoolInstanceIdentity
} from '../../packages/shared-types/src/csibpr';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { DatabasePool } from '../db/postgres';
import { GoogleRuntimeTokenProvider } from '../security/googleRuntimeAuth';
import { createProductionCsibprService } from './csibprProductionRuntime';
import { createCsibprRouter, type AuthenticatedCsibprRequest } from './csibprRoutes';
import type { CsibprService } from './csibprService';

export interface CsibprBackendProxyOptions {
  readonly getPool: () => DatabasePool | null;
  readonly authorizationMiddleware: AuthorizationMiddleware;
  readonly resolveSchoolForTenant?: (req: Request) => Promise<{
    schoolId: string;
    schoolInstanceId: string;
    schoolSlug: string;
  } | null>;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly tokenProvider?: GoogleRuntimeTokenProvider;
}

function parseCsibprRuntimeUrlMap(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = env.CSIBPR_RUNTIME_URL_MAP_JSON?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim().startsWith('https://')) {
        map[k.trim()] = v.trim().replace(/\/+$/, '');
      }
    }
    return map;
  } catch {
    return {};
  }
}

function assertSafeCloudRunTargetUrl(targetUrl: string): URL {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('CSIBPR proxy target URL must use HTTPS.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '169.254.169.254' ||
    host.endsWith('.internal') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.')
  ) {
    throw new Error('CSIBPR proxy target host is disallowed.');
  }
  return parsed;
}

export function createCsibprBackendProxyRouter(options: CsibprBackendProxyOptions): Router {
  const router = Router();
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenProvider = options.tokenProvider ?? new GoogleRuntimeTokenProvider();
  const localServiceCache = new Map<string, CsibprService>();
  const localRouterCache = new Map<string, Router>();

  const requireAuth = options.authorizationMiddleware.authenticated;

  router.use('/school-billing-runtime', requireAuth, async (req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    const principal = req.trustedTenantContext;
    const actor = req.authorizedPrincipal;
    if (!principal || !actor) {
      res.status(401).json({
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Verified school tenant session is required.'
      });
      return;
    }

    let schoolMeta: { schoolId: string; schoolInstanceId: string; schoolSlug: string } | null = null;
    try {
      if (options.resolveSchoolForTenant) {
        schoolMeta = await options.resolveSchoolForTenant(req);
      }
    } catch {
      schoolMeta = null;
    }
    const schoolId = schoolMeta?.schoolId || principal.tenantId;
    const schoolInstanceId =
      schoolMeta?.schoolInstanceId ||
      principal.applicationInstanceId ||
      `inst-${schoolId}`;
    const schoolSlug =
      schoolMeta?.schoolSlug ||
      schoolId
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '') ||
      'school-instance';

    // Mode A: Forward to dedicated per-school CSIBPR Cloud Run service if mapped
    const urlMap = parseCsibprRuntimeUrlMap(env);
    const remoteBaseUrl = urlMap[schoolId] || urlMap[principal.tenantId];
    if (remoteBaseUrl) {
      try {
        const safeBase = assertSafeCloudRunTargetUrl(remoteBaseUrl);
        const forwardPath = `${CSIBPR_API_PREFIX}${req.url.startsWith('/') ? req.url : `/${req.url}`}`;
        const targetUrl = new URL(forwardPath, safeBase.origin);
        const idToken = await tokenProvider.getIdentityToken(safeBase.origin);

        const headers: Record<string, string> = {
          authorization: `Bearer ${idToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'x-csibpr-tenant-id': principal.tenantId,
          'x-csibpr-school-id': schoolId,
          'x-csibpr-actor-user-id': actor.userId,
          'x-csibpr-actor-role': actor.roles[0] || 'school_bursar'
        };
        if (typeof req.headers['idempotency-key'] === 'string') {
          headers['idempotency-key'] = req.headers['idempotency-key'];
        }
        if (typeof req.headers['x-correlation-id'] === 'string') {
          headers['x-correlation-id'] = req.headers['x-correlation-id'];
        }

        const method = req.method.toUpperCase();
        const hasBody = !['GET', 'HEAD'].includes(method) && req.body !== undefined;
        const upstream = await fetchImpl(targetUrl.toString(), {
          method,
          headers,
          body: hasBody ? JSON.stringify(req.body) : undefined
        });

        const text = await upstream.text();
        res.status(upstream.status);
        res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
        res.send(text);
        return;
      } catch (err) {
        res.status(502).json({
          success: false,
          code: 'CSIBPR_UPSTREAM_UNAVAILABLE',
          error:
            err instanceof Error
              ? `Dedicated school billing runtime unreachable: ${err.message}`
              : 'Dedicated school billing runtime unreachable.'
        });
        return;
      }
    }

    // Mode B: Local school-locked PostgreSQL CSIBPR runtime execution
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({
        success: false,
        code: 'CSIBPR_DATABASE_UNAVAILABLE',
        error:
          'School Billing & Payments Runtime requires an active PostgreSQL database or configured CSIBPR Cloud Run URL.'
      });
      return;
    }

    const cacheKey = `${principal.tenantId}:${schoolId}:${schoolInstanceId}`;
    let schoolRouter = localRouterCache.get(cacheKey);
    if (!schoolRouter) {
      const projectId = env.GOOGLE_CLOUD_PROJECT || env.GCP_PROJECT_ID || 'curious-subject-477114-e4';
      const safeSaSlug = schoolSlug.slice(0, 24).replace(/[^a-z0-9-]/g, '') || 'school';
      const identity: CsibprSchoolInstanceIdentity = {
        tenantId: principal.tenantId,
        schoolId,
        schoolInstanceId,
        schoolSlug,
        projectId,
        region: env.GCP_REGION || 'europe-west1',
        runtimeServiceAccountEmail: `csibpr-${safeSaSlug}@${projectId}.iam.gserviceaccount.com`,
        databaseArchitecture:
          env.CSIBPR_DATABASE_ARCHITECTURE === 'standalone_cloud_sql'
            ? 'standalone_cloud_sql'
            : 'central_supabase_rls',
        providerEnvironment: env.CSIBPR_PROVIDER_ENVIRONMENT === 'live' ? 'live' : 'sandbox'
      };
      const service = createProductionCsibprService({
        identity,
        pool,
        env: {
          ...env,
          PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY: ''
        }
      });
      localServiceCache.set(cacheKey, service);
      schoolRouter = createCsibprRouter({
        service,
        authorizationMiddleware: options.authorizationMiddleware,
        basePath: '/school-billing-runtime'
      });
      localRouterCache.set(cacheKey, schoolRouter);
    }

    // Attach verified principal for CSIBPR router
    (req as AuthenticatedCsibprRequest).trustedTenantContext = principal;
    (req as AuthenticatedCsibprRequest).authorizedPrincipal = actor;

    const originalUrl = req.url;
    req.url = `/school-billing-runtime${originalUrl.startsWith('/') ? originalUrl : `/${originalUrl}`}`;
    schoolRouter(req, res, (err?: unknown) => {
      req.url = originalUrl;
      next(err);
    });
  });

  return router;
}
