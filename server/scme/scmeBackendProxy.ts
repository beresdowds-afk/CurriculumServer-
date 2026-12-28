/**
 * CS-SCME — Unified Backend Authenticated OIDC Proxy Router (`/api/v1/scme/*`)
 *
 * Implements Option A service boundary on `unified-backend`:
 *  - Preserves the exact public `/api/v1/scme/*` API contract for frontends & platform admins.
 *  - Enforces human platform administrator authorization (`authorizationMiddleware.requirePlatformPermission`)
 *    BEFORE forwarding any request to internal `curriculum-scme`.
 *  - Authenticates service-to-service calls with a Google-signed OIDC ID token
 *    (`X-Serverless-Authorization: Bearer <token>`) scoped to `SCME_SERVICE_AUDIENCE`.
 *  - Cryptographically binds verified human/tenant context into `X-SCME-Principal-Context`
 *    (HMAC-SHA256 via `CONTROL_PLANE_SECRET`), stripping cookies and spoofable client headers.
 *  - Never logs bearer tokens and never leaks the internal `curriculum-scme` Cloud Run URL
 *    in client-facing responses or error payloads.
 *  - Mutually exclusive with embedded `ScmeService` so `unified-backend` never creates a
 *    competing split-brain SCME engine writing to the same production database.
 */

import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import {
  resolveRequestCorrelationId,
  type AuthorizationMiddleware,
  type VerifiedPlatformPrincipal
} from '../authorization/middleware';
import { PLATFORM_PERMISSIONS, type PlatformPermissionCode } from '../authorization/permissions';
import { SCME_API_PREFIX } from './scmeConfig';
import { ScmeError } from './scmeErrors';
import {
  GoogleOidcIdentityTokenClient,
  SCME_PRINCIPAL_CONTEXT_HEADER,
  signForwardedPrincipalContext,
  type OidcTokenProvider
} from './scmeServiceAuth';

export type UnifiedBackendScmeMode =
  | 'remote_proxy'
  | 'embedded_fallback'
  | 'unconfigured_fail_closed';

export interface UnifiedBackendScmeModeResolution {
  mode: UnifiedBackendScmeMode;
  serviceUrl: string | null;
  serviceAudience: string | null;
  callerServiceAccount: string;
}

const DEFAULT_BACKEND_CALLER_SA =
  'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com';

export function validateScmeServiceUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ScmeError('SCME_CONFIGURATION_INVALID', 'SCME_SERVICE_URL is not a valid URL.', 503);
  }
  const isLocalHttpAllowed =
    env.NODE_ENV !== 'production' &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');

  if (parsed.protocol !== 'https:' && !isLocalHttpAllowed) {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      'SCME_SERVICE_URL must use HTTPS in production.',
      503
    );
  }
  if (parsed.username || parsed.password) {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      'SCME_SERVICE_URL must not contain embedded credentials.',
      503
    );
  }
  if (parsed.search || parsed.hash) {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      'SCME_SERVICE_URL must be a base origin/path without query strings or fragments.',
      503
    );
  }
  return parsed;
}

/**
 * Resolves SCME execution mode for `unified-backend`.
 * Strictly enforces mutual exclusivity between remote standalone SCME proxy and embedded fallback.
 */
export function resolveUnifiedBackendScmeMode(
  env: NodeJS.ProcessEnv = process.env
): UnifiedBackendScmeModeResolution {
  const rawUrl = env.SCME_SERVICE_URL?.trim() || '';
  const embeddedFallbackFlag = env.SCME_EMBEDDED_FALLBACK_ENABLED === 'true';
  const callerServiceAccount = (
    env.SCME_BACKEND_SERVICE_ACCOUNT ||
    env.BACKEND_RUNTIME_SERVICE_ACCOUNT ||
    DEFAULT_BACKEND_CALLER_SA
  )
    .trim()
    .toLowerCase();

  if (rawUrl && embeddedFallbackFlag) {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      'SCME_SERVICE_URL and SCME_EMBEDDED_FALLBACK_ENABLED=true cannot both be enabled simultaneously; embedded and standalone SCME must be mutually exclusive.',
      503
    );
  }

  if (rawUrl) {
    const parsed = validateScmeServiceUrl(rawUrl, env);
    const audience = env.SCME_SERVICE_AUDIENCE?.trim() || parsed.origin;
    return {
      mode: 'remote_proxy',
      serviceUrl: parsed.toString().replace(/\/+$/, ''),
      serviceAudience: audience,
      callerServiceAccount
    };
  }

  if (env.NODE_ENV !== 'production' || embeddedFallbackFlag) {
    return {
      mode: 'embedded_fallback',
      serviceUrl: null,
      serviceAudience: null,
      callerServiceAccount
    };
  }

  return {
    mode: 'unconfigured_fail_closed',
    serviceUrl: null,
    serviceAudience: null,
    callerServiceAccount
  };
}

export interface ScmeBackendProxyRouterOptions {
  serviceUrl: string;
  serviceAudience?: string;
  callerServiceAccount?: string;
  signingSecret?: string;
  authorizationMiddleware?: Pick<AuthorizationMiddleware, 'requirePlatformPermission' | 'platformAdministrator'>;
  oidcTokenProvider?: OidcTokenProvider;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

interface ScmeProxyRouteRule {
  method: 'GET' | 'POST';
  path: string;
  permissions: PlatformPermissionCode | readonly PlatformPermissionCode[];
  operation: string;
  resourceType?: string;
}

const SCME_HUMAN_ADMIN_ROUTE_RULES: readonly ScmeProxyRouteRule[] = [
  {
    method: 'GET',
    path: '/readiness',
    permissions: [PLATFORM_PERMISSIONS.scmeDashboardRead, PLATFORM_PERMISSIONS.scmeAuditRead],
    operation: 'scme_readiness_read',
    resourceType: 'scme_readiness'
  },
  {
    method: 'GET',
    path: '/persistence-health',
    permissions: PLATFORM_PERMISSIONS.scmeAuditRead,
    operation: 'scme_persistence_health_read',
    resourceType: 'scme_audit'
  },
  {
    method: 'GET',
    path: '/persistence/outbox',
    permissions: PLATFORM_PERMISSIONS.scmeAuditRead,
    operation: 'scme_persistence_outbox_read',
    resourceType: 'scme_audit'
  },
  {
    method: 'POST',
    path: '/persistence/recover',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsManage,
    operation: 'scme_persistence_recover',
    resourceType: 'scme_audit'
  },
  {
    method: 'POST',
    path: '/persistence/outbox/purge',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsManage,
    operation: 'scme_persistence_outbox_purge',
    resourceType: 'scme_audit'
  },
  {
    method: 'GET',
    path: '/dashboard',
    permissions: PLATFORM_PERMISSIONS.scmeDashboardRead,
    operation: 'scme_dashboard_read',
    resourceType: 'scme_dashboard'
  },
  {
    method: 'GET',
    path: '/credentials',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRead,
    operation: 'scme_credentials_list'
  },
  {
    method: 'POST',
    path: '/credentials',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRegister,
    operation: 'scme_credential_register'
  },
  {
    method: 'GET',
    path: '/credentials/:id',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRead,
    operation: 'scme_credential_read'
  },
  {
    method: 'POST',
    path: '/credentials/:id/validate',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsManage,
    operation: 'scme_credential_validate'
  },
  {
    method: 'POST',
    path: '/credentials/:id/verify-iam',
    permissions: [PLATFORM_PERMISSIONS.scmeCredentialsRead, PLATFORM_PERMISSIONS.scmeAuditRead],
    operation: 'scme_credential_verify_iam',
    resourceType: 'scme_iam_verification'
  },
  {
    method: 'POST',
    path: '/credentials/:id/activate',
    permissions: [PLATFORM_PERMISSIONS.scmeCredentialsRegister, PLATFORM_PERMISSIONS.scmeCredentialsManage],
    operation: 'scme_credential_activate'
  },
  {
    method: 'POST',
    path: '/credentials/:id/rotate',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRotate,
    operation: 'scme_credential_rotate'
  },
  {
    method: 'POST',
    path: '/credentials/:id/rollback',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRotate,
    operation: 'scme_credential_rollback'
  },
  {
    method: 'POST',
    path: '/credentials/:id/suspend',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRevoke,
    operation: 'scme_credential_suspend'
  },
  {
    method: 'POST',
    path: '/credentials/:id/resume',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsManage,
    operation: 'scme_credential_resume'
  },
  {
    method: 'GET',
    path: '/credentials/:id/dependencies',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRead,
    operation: 'scme_credential_dependencies_read',
    resourceType: 'scme_dependency'
  },
  {
    method: 'POST',
    path: '/credentials/:id/dependencies',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsManage,
    operation: 'scme_credential_dependency_register',
    resourceType: 'scme_dependency'
  },
  {
    method: 'POST',
    path: '/credentials/:id/revoke',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRevoke,
    operation: 'scme_credential_revoke'
  },
  {
    method: 'GET',
    path: '/approvals',
    permissions: [PLATFORM_PERMISSIONS.scmeApprovalsManage, PLATFORM_PERMISSIONS.scmeCredentialsApprove],
    operation: 'scme_approvals_list',
    resourceType: 'scme_approval'
  },
  {
    method: 'POST',
    path: '/approvals',
    permissions: [PLATFORM_PERMISSIONS.scmeApprovalsManage, PLATFORM_PERMISSIONS.scmeCredentialsApprove],
    operation: 'scme_approval_issue',
    resourceType: 'scme_approval'
  },
  {
    method: 'GET',
    path: '/expiry-monitoring',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRead,
    operation: 'scme_expiry_monitoring_read'
  },
  {
    method: 'GET',
    path: '/integrations',
    permissions: [PLATFORM_PERMISSIONS.scmeIntegrationsManage, PLATFORM_PERMISSIONS.scmeCredentialsRead],
    operation: 'scme_integrations_list',
    resourceType: 'scme_integration'
  },
  {
    method: 'POST',
    path: '/integrations',
    permissions: PLATFORM_PERMISSIONS.scmeIntegrationsManage,
    operation: 'scme_integration_register',
    resourceType: 'scme_integration'
  },
  {
    method: 'GET',
    path: '/workload-bindings',
    permissions: [PLATFORM_PERMISSIONS.scmeIntegrationsManage, PLATFORM_PERMISSIONS.scmeCredentialsRead],
    operation: 'scme_workload_bindings_list',
    resourceType: 'scme_workload_binding'
  },
  {
    method: 'POST',
    path: '/workload-bindings',
    permissions: PLATFORM_PERMISSIONS.scmeIntegrationsManage,
    operation: 'scme_workload_binding_register',
    resourceType: 'scme_workload_binding'
  },
  {
    method: 'POST',
    path: '/workload-bindings/:id/suspend',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRevoke,
    operation: 'scme_workload_binding_suspend',
    resourceType: 'scme_workload_binding'
  },
  {
    method: 'POST',
    path: '/workload-bindings/:id/resume',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsManage,
    operation: 'scme_workload_binding_resume',
    resourceType: 'scme_workload_binding'
  },
  {
    method: 'POST',
    path: '/workload-bindings/:id/revoke',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRevoke,
    operation: 'scme_workload_binding_revoke',
    resourceType: 'scme_workload_binding'
  },
  {
    method: 'GET',
    path: '/access-policies',
    permissions: [PLATFORM_PERMISSIONS.scmePoliciesManage, PLATFORM_PERMISSIONS.scmeCredentialsRead],
    operation: 'scme_access_policies_list',
    resourceType: 'scme_policy'
  },
  {
    method: 'POST',
    path: '/access-policies',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'scme_access_policy_create',
    resourceType: 'scme_policy'
  },
  {
    method: 'GET',
    path: '/rotation-policies',
    permissions: [PLATFORM_PERMISSIONS.scmePoliciesManage, PLATFORM_PERMISSIONS.scmeCredentialsRead],
    operation: 'scme_rotation_policies_list',
    resourceType: 'scme_policy'
  },
  {
    method: 'POST',
    path: '/rotation-policies',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'scme_rotation_policy_create',
    resourceType: 'scme_policy'
  },
  {
    method: 'GET',
    path: '/audit-events',
    permissions: PLATFORM_PERMISSIONS.scmeAuditRead,
    operation: 'scme_audit_events_read',
    resourceType: 'scme_audit'
  },
  {
    method: 'GET',
    path: '/access-events',
    permissions: PLATFORM_PERMISSIONS.scmeAuditRead,
    operation: 'scme_access_events_read',
    resourceType: 'scme_audit'
  },
  {
    method: 'GET',
    path: '/security-alerts',
    permissions: PLATFORM_PERMISSIONS.scmeAuditRead,
    operation: 'scme_security_alerts_read',
    resourceType: 'scme_audit'
  },
  {
    method: 'GET',
    path: '/operations',
    permissions: [PLATFORM_PERMISSIONS.scmeCredentialsRead, PLATFORM_PERMISSIONS.scmeAuditRead],
    operation: 'scme_operations_list',
    resourceType: 'scme_operation'
  },
  // Embedded CS-IAM Platform Administration Routes (forwarded with OIDC + signed platform principal)
  {
    method: 'POST',
    path: '/cs-iam/identities',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsManage,
    operation: 'csiam_identity_register',
    resourceType: 'csiam_identity'
  },
  {
    method: 'GET',
    path: '/cs-iam/identities/:csuid',
    permissions: [PLATFORM_PERMISSIONS.scmeCredentialsRead, PLATFORM_PERMISSIONS.scmeAuditRead],
    operation: 'csiam_identity_read',
    resourceType: 'csiam_identity'
  },
  {
    method: 'POST',
    path: '/cs-iam/identities/:csuid/suspend',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsRevoke,
    operation: 'csiam_identity_suspend',
    resourceType: 'csiam_identity'
  },
  {
    method: 'POST',
    path: '/cs-iam/identities/:csuid/reactivate',
    permissions: PLATFORM_PERMISSIONS.scmeCredentialsManage,
    operation: 'csiam_identity_reactivate',
    resourceType: 'csiam_identity'
  },
  {
    method: 'POST',
    path: '/cs-iam/policies',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'csiam_policy_register',
    resourceType: 'csiam_policy'
  },
  {
    method: 'POST',
    path: '/cs-iam/policies/:policyId/revoke',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'csiam_policy_revoke',
    resourceType: 'csiam_policy'
  },
  {
    method: 'POST',
    path: '/cs-iam/custody/claim',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'csiam_custody_claim',
    resourceType: 'csiam_custody'
  },
  {
    method: 'POST',
    path: '/cs-iam/custody/delegate',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'csiam_custody_delegate',
    resourceType: 'csiam_custody'
  },
  {
    method: 'POST',
    path: '/cs-iam/custody/transfer',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'csiam_custody_transfer',
    resourceType: 'csiam_custody'
  },
  {
    method: 'POST',
    path: '/cs-iam/custody/recover',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'csiam_custody_recover',
    resourceType: 'csiam_custody'
  },
  {
    method: 'GET',
    path: '/cs-iam/custody/:institutionId',
    permissions: [PLATFORM_PERMISSIONS.scmePoliciesManage, PLATFORM_PERMISSIONS.scmeAuditRead],
    operation: 'csiam_custody_read',
    resourceType: 'csiam_custody'
  },
  {
    method: 'POST',
    path: '/cs-iam/migration/plan',
    permissions: PLATFORM_PERMISSIONS.scmePoliciesManage,
    operation: 'csiam_migration_plan',
    resourceType: 'csiam_migration'
  },
  {
    method: 'GET',
    path: '/cs-iam/audit',
    permissions: PLATFORM_PERMISSIONS.scmeAuditRead,
    operation: 'csiam_audit_read',
    resourceType: 'csiam_audit'
  },
  {
    method: 'GET',
    path: '/cs-iam/alerts',
    permissions: PLATFORM_PERMISSIONS.scmeAuditRead,
    operation: 'csiam_alerts_read',
    resourceType: 'csiam_audit'
  }
];

function buildForwardTargetUrl(baseUrl: string, req: Request): { targetUrl: string; boundPath: string } {
  const relativePath = req.path.startsWith('/') ? req.path : `/${req.path}`;
  if (relativePath.includes('..') || relativePath.includes('\\')) {
    throw new ScmeError('SCME_INVALID_INPUT', 'Invalid SCME request path.', 400);
  }
  const boundPath = `${SCME_API_PREFIX}${relativePath}`;
  const queryIdx = req.originalUrl.indexOf('?');
  const query = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';
  return {
    targetUrl: `${baseUrl}${boundPath}${query}`,
    boundPath
  };
}

/**
 * Creates the Unified Backend Express proxy router for `/api/v1/scme`.
 */
export function createScmeBackendProxyRouter(options: ScmeBackendProxyRouterOptions): Router {
  const env = options.env ?? process.env;
  const parsedBase = validateScmeServiceUrl(options.serviceUrl, env);
  const baseUrl = parsedBase.toString().replace(/\/+$/, '');
  const audience = options.serviceAudience?.trim() || parsedBase.origin;
  const callerServiceAccount = (
    options.callerServiceAccount ||
    env.SCME_BACKEND_SERVICE_ACCOUNT ||
    env.BACKEND_RUNTIME_SERVICE_ACCOUNT ||
    DEFAULT_BACKEND_CALLER_SA
  )
    .trim()
    .toLowerCase();
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenProvider = options.oidcTokenProvider ?? new GoogleOidcIdentityTokenClient(fetchImpl);
  const timeoutMs = Math.max(1_000, Math.min(60_000, options.timeoutMs ?? 15_000));

  const router = Router();

  const forwardRequest = async (
    req: Request,
    res: Response,
    mode: 'health' | 'human_admin'
  ): Promise<void> => {
    const correlationId = resolveRequestCorrelationId(req);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const { targetUrl, boundPath } = buildForwardTargetUrl(baseUrl, req);
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'X-Correlation-Id': correlationId
      };

      if (mode === 'human_admin') {
        const principal = (req as Request & { platformPrincipal?: VerifiedPlatformPrincipal })
          .platformPrincipal;
        if (!principal || principal.principalType !== 'platform_admin') {
          res.status(401).json({
            success: false,
            errorCode: 'SCME_PERMISSION_DENIED',
            error: 'Verified platform administrator authentication is required.',
            correlationId
          });
          return;
        }

        const oidcToken = await tokenProvider.getIdentityToken(audience);
        headers['X-Serverless-Authorization'] = `Bearer ${oidcToken}`;

        const signedContext = signForwardedPrincipalContext({
          principal,
          method: req.method,
          path: boundPath,
          callerServiceAccount,
          correlationId,
          tenantId:
            typeof req.query.tenantId === 'string'
              ? req.query.tenantId
              : typeof req.body?.tenantId === 'string'
                ? req.body.tenantId
                : null,
          signingSecret: options.signingSecret
        });
        headers[SCME_PRINCIPAL_CONTEXT_HEADER] = signedContext;
      }

      let body: string | undefined;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(req.body ?? {});
      }

      const upstream = await fetchImpl(targetUrl, {
        method: req.method,
        headers,
        body,
        signal: controller.signal
      });

      const contentType = upstream.headers.get('content-type') || 'application/json';
      const rawText = await upstream.text();
      res.status(upstream.status);
      if (contentType.includes('application/json')) {
        try {
          res.json(JSON.parse(rawText));
          return;
        } catch {
          // Fall through to safe JSON wrapper
        }
      }
      res.type(contentType).send(rawText);
    } catch (err) {
      if (err instanceof ScmeError) {
        res.status(err.statusCode).json({
          success: false,
          errorCode: err.code,
          error: err.message,
          correlationId
        });
        return;
      }
      // Never expose internal SCME Cloud Run URL or upstream network details
      res.status(503).json({
        success: false,
        errorCode: 'SCME_UPSTREAM_UNAVAILABLE',
        error: 'Central Secrets and Credentials Management Engine is temporarily unavailable.',
        correlationId
      });
    } finally {
      clearTimeout(timer);
    }
  };

  // Minimal public liveness proxy (never exposes internal SCME URL)
  router.get('/health', (req: Request, res: Response) => {
    void forwardRequest(req, res, 'health');
  });

  // Workload access authorization is strictly internal service-to-service only;
  // block browser/frontend traffic through the public unified-backend gateway.
  router.post('/access/authorize', (req: Request, res: Response) => {
    const correlationId = resolveRequestCorrelationId(req);
    res.status(403).json({
      success: false,
      errorCode: 'SCME_INTERNAL_WORKLOAD_ONLY',
      error: 'SCME workload access authorization is restricted to internal service-to-service calls and is not exposed to browser/frontend clients.',
      correlationId
    });
  });

  // Mount every protected human platform-admin SCME route with exact permission guards
  const requireScmePermission = (
    permissions: PlatformPermissionCode | readonly PlatformPermissionCode[],
    operation: string,
    resourceType = 'scme_credential'
  ): RequestHandler => {
    if (options.authorizationMiddleware) {
      return options.authorizationMiddleware.requirePlatformPermission(permissions, {
        resourceType,
        operation,
        resolveResourceId: req => req.params.id || req.originalUrl || req.path
      });
    }
    return (req: Request, res: Response, _next: NextFunction) => {
      res.status(503).json({
        success: false,
        errorCode: 'SCME_AUTH_NOT_CONFIGURED',
        error: 'Platform authorization middleware is not configured for CS-SCME proxy routes.',
        correlationId: resolveRequestCorrelationId(req)
      });
    };
  };

  for (const rule of SCME_HUMAN_ADMIN_ROUTE_RULES) {
    const guard = requireScmePermission(
      rule.permissions,
      rule.operation,
      rule.resourceType ?? 'scme_credential'
    );
    const handler: RequestHandler = (req: Request, res: Response) => {
      void forwardRequest(req, res, 'human_admin');
    };
    if (rule.method === 'GET') {
      router.get(rule.path, guard, handler);
    } else {
      router.post(rule.path, guard, handler);
    }
  }

  return router;
}

/**
 * Fail-closed router mounted when Unified Backend is in production with neither
 * `SCME_SERVICE_URL` nor explicit `SCME_EMBEDDED_FALLBACK_ENABLED=true`.
 */
export function createFailClosedUnconfiguredScmeRouter(): Router {
  const router = Router();
  router.all('*', (req: Request, res: Response) => {
    res.status(503).json({
      success: false,
      errorCode: 'SCME_SERVICE_NOT_CONFIGURED',
      error: 'Standalone SCME proxy is not configured (set SCME_SERVICE_URL).',
      correlationId: resolveRequestCorrelationId(req)
    });
  });
  return router;
}
