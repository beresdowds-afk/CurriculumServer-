/**
 * Dedicated Cloud Run Service Entrypoint:
 * Curriculum Server School Instance Billing & Payments Runtime (CSIBPR)
 *
 * Architectural Rule:
 *   ONE SCHOOL INSTANCE = ONE DEDICATED CLOUD RUN SERVICE (`csibpr-<school-slug>`).
 *   One reusable, versioned container image (`apps/school-instance-billing-payments-runtime/Dockerfile`)
 *   deployed independently per school instance under its own dedicated service account.
 *
 * Strict Boundaries:
 *   - NEVER acts as a shared multi-tenant payment processor.
 *   - NEVER touches Curriculum Server platform billing (`billing.*`).
 *   - NEVER runs with `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY` or central provisioner SAs.
 *   - Authenticates operational requests via Google OIDC service tokens (from allowlisted
 *     control-plane / school-backend callers with verified PIAM claims) OR verified school
 *     tenant session tokens — never trusts unauthenticated frontend headers.
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  CSIBPR_API_PREFIX,
  CSIBPR_CONTRACT_VERSION,
  CSIBPR_LOGICAL_WORKLOAD,
  type CsibprSchoolInstanceIdentity
} from '../../packages/shared-types/src/csibpr';
import {
  createAuthorizedPrincipal,
  type AuthorizedPrincipal
} from '../../server/authorization/authorizedPrincipal';
import {
  verifyGoogleServiceIdentityToken,
  type GoogleServiceIdentity
} from '../../server/authorization/googleServiceIdentity';
import { CANONICAL_F21_PAYROLL_ROLE_MATRIX, PERMISSIONS } from '../../server/authorization/permissions';
import { createCsibprRouter, type AuthenticatedCsibprRequest } from '../../server/csibpr/csibprRoutes';
import { createProductionCsibprService } from '../../server/csibpr/csibprProductionRuntime';
import type { CsibprService } from '../../server/csibpr/csibprService';
import { createDatabaseProviderAdapter, type DatabasePool } from '../../server/db/postgres';
import { createVerifiedTenantPrincipal } from '../../server/db/tenantContext';
import {
  assertDedicatedSchoolRuntimeServiceAccount,
  assertNoProvisionerSigningKey
} from '../../server/schoolPaymentRuntime/schoolPaymentIdentityResolver';
import { ServerTenantTokenService } from '../../server/tenantTokenService';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface CsibprAppOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly service?: CsibprService;
  readonly pool?: DatabasePool | null;
  readonly verifyServiceToken?: (
    token: string,
    expectedAudience: string
  ) => Promise<GoogleServiceIdentity | undefined>;
}

export interface CsibprServerHandle {
  readonly app: Express;
  readonly identity: CsibprSchoolInstanceIdentity;
  readonly service: CsibprService;
  readonly shutdown: () => Promise<void>;
}

export function resolveCsibprIdentityFromEnv(
  env: NodeJS.ProcessEnv = process.env
): CsibprSchoolInstanceIdentity {
  assertNoProvisionerSigningKey(env);

  const tenantId = env.SCHOOL_TENANT_ID?.trim() || '';
  const schoolId = env.SCHOOL_ID?.trim() || '';
  const schoolInstanceId = env.SCHOOL_INSTANCE_ID?.trim() || '';
  const schoolSlug = env.SCHOOL_SLUG?.trim().toLowerCase() || '';
  const projectId = env.GCP_PROJECT_ID?.trim() || '';
  const region = env.GCP_REGION?.trim() || 'europe-west1';
  const runtimeServiceAccountEmail = env.SCHOOL_RUNTIME_SA_EMAIL?.trim().toLowerCase() || '';
  const databaseArchitecture =
    env.CSIBPR_DATABASE_ARCHITECTURE?.trim() === 'standalone_cloud_sql'
      ? 'standalone_cloud_sql'
      : 'central_supabase_rls';
  const providerEnvironment =
    env.CSIBPR_PROVIDER_ENVIRONMENT?.trim() === 'live' ? 'live' : 'sandbox';

  if (!UUID_RE.test(tenantId) || !UUID_RE.test(schoolId)) {
    throw new Error('CSIBPR requires valid UUIDs for SCHOOL_TENANT_ID and SCHOOL_ID.');
  }
  if (!schoolInstanceId || !schoolSlug) {
    throw new Error('CSIBPR requires SCHOOL_INSTANCE_ID and SCHOOL_SLUG.');
  }
  assertDedicatedSchoolRuntimeServiceAccount(runtimeServiceAccountEmail, projectId);

  return Object.freeze({
    tenantId,
    schoolId,
    schoolInstanceId,
    schoolSlug,
    projectId,
    region,
    runtimeServiceAccountEmail,
    databaseArchitecture,
    providerEnvironment
  });
}

function resolvePermissionsForRole(role: string): string[] {
  const normalized = role.trim().toLowerCase();
  if (normalized in CANONICAL_F21_PAYROLL_ROLE_MATRIX) {
    return [...CANONICAL_F21_PAYROLL_ROLE_MATRIX[normalized as keyof typeof CANONICAL_F21_PAYROLL_ROLE_MATRIX]];
  }
  if (normalized === 'bursar_finance') {
    return [...CANONICAL_F21_PAYROLL_ROLE_MATRIX.school_bursar, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingRead, PERMISSIONS.schoolFinanceAccountingPost];
  }
  if (normalized === 'proprietor' || normalized === 'principal' || normalized === 'principal_administrator') {
    return [...CANONICAL_F21_PAYROLL_ROLE_MATRIX.principal, PERMISSIONS.bursaryFeesManage, PERMISSIONS.schoolFinanceAccountingRead, PERMISSIONS.schoolFinanceAccountingPost];
  }
  return [PERMISSIONS.payrollSelfRead];
}

export function createCsibprApp(options: CsibprAppOptions = {}): CsibprServerHandle {
  const env = options.env ?? process.env;
  const identity = options.service?.identity ?? resolveCsibprIdentityFromEnv(env);
  const pool =
    options.pool !== undefined
      ? options.pool
      : (() => {
          try {
            return createDatabaseProviderAdapter(env).getPool();
          } catch {
            return null;
          }
        })();

  let service: CsibprService;
  if (options.service) {
    service = options.service;
  } else {
    if (!pool) {
      throw new Error('CSIBPR requires a configured PostgreSQL pool (DATABASE_URL or PG* variables).');
    }
    service = createProductionCsibprService({ identity, pool, env });
  }

  const allowedServiceCallers = new Set(
    (env.CSIBPR_ALLOWED_SERVICE_CALLERS || `backend-runtime@${identity.projectId}.iam.gserviceaccount.com`)
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const expectedAudience = env.CSIBPR_SERVICE_AUDIENCE?.trim() || `https://csibpr-${identity.schoolSlug}`;
  const verifyServiceToken = options.verifyServiceToken ?? verifyGoogleServiceIdentityToken;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Assign correlation ID
  app.use((req: Request, res: Response, next: NextFunction) => {
    const corr =
      (typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id'].trim()) ||
      randomUUID();
    (req as AuthenticatedCsibprRequest).correlationId = corr;
    res.setHeader('X-Correlation-Id', corr);
    next();
  });

  // Liveness probe (no secret disclosure)
  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      service: CSIBPR_LOGICAL_WORKLOAD,
      contractVersion: CSIBPR_CONTRACT_VERSION,
      schoolSlug: identity.schoolSlug,
      schoolInstanceId: identity.schoolInstanceId
    });
  });

  // Readiness probe (checks DB + provider config + boundary hygiene)
  app.get('/readyz', async (_req: Request, res: Response) => {
    const report = await service.evaluateReadiness({ probeProviders: false });
    res.status(report.ready ? 200 : 503).json(report);
  });

  // Capture raw body for webhook endpoints BEFORE JSON parsing; parse JSON for all other routes
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith(`${CSIBPR_API_PREFIX}/webhooks/`)) {
      next();
      return;
    }
    express.json({ limit: '512kb' })(req, res, next);
  });

  // Server-side PIAM & School-Instance Authentication Middleware for all non-webhook CSIBPR endpoints
  const authenticateSchoolRequest = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.path.startsWith('/webhooks/')) {
      next();
      return;
    }

    const authHeader = req.headers.authorization || '';
    if (!authHeader.toLowerCase().startsWith('bearer ')) {
      res.status(401).json({
        success: false,
        code: 'AUTHENTICATION_REQUIRED',
        error: 'Verified Bearer token is required for CSIBPR operations.'
      });
      return;
    }
    const token = authHeader.slice(7).trim();

    // Path A: Verified School Tenant Session Token (signed by Curriculum Server)
    const verifiedTenant = ServerTenantTokenService.verifyTenantToken(token);
    if (verifiedTenant.valid && verifiedTenant.context) {
      if (verifiedTenant.context.tenantId.toLowerCase() !== identity.tenantId.toLowerCase()) {
        res.status(403).json({
          success: false,
          code: 'SCHOOL_INSTANCE_IDENTITY_MISMATCH',
          error: 'Authenticated tenant token does not match this dedicated school CSIBPR service.'
        });
        return;
      }
      const principal = createVerifiedTenantPrincipal(verifiedTenant);
      const perms = new Set<string>([
        ...(verifiedTenant.context.permissions || []),
        ...resolvePermissionsForRole(verifiedTenant.context.role)
      ]);
      const actor: AuthorizedPrincipal = createAuthorizedPrincipal({
        tenant: principal,
        userId: verifiedTenant.context.userId || verifiedTenant.context.email || 'school-user',
        sessionId: verifiedTenant.context.sessionId || randomUUID(),
        grants: [
          {
            roleCode: verifiedTenant.context.role,
            permissions: [...perms],
            scopes: []
          }
        ]
      });
      (req as AuthenticatedCsibprRequest).trustedTenantContext = principal;
      (req as AuthenticatedCsibprRequest).authorizedPrincipal = actor;
      next();
      return;
    }

    // Path B: Verified Google OIDC Service Identity Token (allowlisted backend caller forwarding verified actor claims)
    try {
      const caller = await verifyServiceToken(token, expectedAudience);
      if (caller && allowedServiceCallers.has(caller.email.toLowerCase())) {
        const forwardedRole = String(req.headers['x-csibpr-actor-role'] || '').trim().toLowerCase();
        const forwardedUserId = String(req.headers['x-csibpr-actor-user-id'] || caller.email).trim();
        const forwardedTenant = String(req.headers['x-csibpr-tenant-id'] || identity.tenantId).trim().toLowerCase();
        if (forwardedTenant !== identity.tenantId.toLowerCase()) {
          res.status(403).json({
            success: false,
            code: 'SCHOOL_INSTANCE_IDENTITY_MISMATCH',
            error: 'Forwarded tenant does not match this dedicated school CSIBPR service.'
          });
          return;
        }
        if (!forwardedRole) {
          res.status(403).json({
            success: false,
            code: 'ACTOR_ROLE_REQUIRED',
            error: 'Verified service caller must specify x-csibpr-actor-role.'
          });
          return;
        }
        const now = Math.floor(Date.now() / 1000);
        const principal = createVerifiedTenantPrincipal({
          valid: true,
          context: {
            tenantId: identity.tenantId,
            appId: 'app_curriculum_flow',
            schoolName: identity.schoolSlug,
            subscriptionTier: 'standard',
            status: 'ACTIVE',
            databaseName: identity.databaseArchitecture,
            storageNamespace: `tenants/${identity.tenantId}`,
            issuer: caller.email,
            audience: expectedAudience,
            role: forwardedRole,
            issuedAt: now,
            expiresAt: now + 120,
            tokenSignature: 'oidc-service-verified',
            permissions: resolvePermissionsForRole(forwardedRole),
            userId: forwardedUserId,
            applicationInstanceId: identity.schoolInstanceId
          }
        });
        const actor = createAuthorizedPrincipal({
          tenant: principal,
          userId: forwardedUserId,
          sessionId: (req as AuthenticatedCsibprRequest).correlationId || randomUUID(),
          grants: [
            {
              roleCode: forwardedRole,
              permissions: resolvePermissionsForRole(forwardedRole),
              scopes: []
            }
          ]
        });
        (req as AuthenticatedCsibprRequest).trustedTenantContext = principal;
        (req as AuthenticatedCsibprRequest).authorizedPrincipal = actor;
        next();
        return;
      }
    } catch {
      // Fall through to 401
    }

    res.status(401).json({
      success: false,
      code: 'AUTHENTICATION_FAILED',
      error: 'Bearer token could not be verified for this CSIBPR school instance.'
    });
  };

  // RBAC Permission Middleware Adapter
  const authorizationMiddleware = {
    requirePermission: (permission: string) => {
      return (req: Request, res: Response, next: NextFunction) => {
        const actor = (req as AuthenticatedCsibprRequest).authorizedPrincipal;
        if (!actor) {
          res.status(401).json({ success: false, code: 'UNAUTHENTICATED', error: 'Authentication required.' });
          return;
        }
        if (!actor.hasPermission(permission)) {
          res.status(403).json({
            success: false,
            code: 'FORBIDDEN_PERMISSION',
            error: `Permission '${permission}' is required.`
          });
          return;
        }
        next();
      };
    }
  };

  app.use(CSIBPR_API_PREFIX, authenticateSchoolRequest);
  app.use(
    '/api/v1',
    createCsibprRouter({
      service,
      authorizationMiddleware,
      basePath: '/csibpr'
    })
  );

  return {
    app,
    identity,
    service,
    shutdown: async () => {
      if (pool && 'end' in pool && typeof pool.end === 'function') {
        await pool.end();
      }
    }
  };
}

export function startCsibprServer(env: NodeJS.ProcessEnv = process.env): Server {
  const handle = createCsibprApp({ env });
  const port = Number(env.PORT || 8080);
  const server = handle.app.listen(port, () => {
    console.log(
      JSON.stringify({
        event: 'csibpr_started',
        service: CSIBPR_LOGICAL_WORKLOAD,
        port,
        schoolSlug: handle.identity.schoolSlug,
        schoolInstanceId: handle.identity.schoolInstanceId,
        databaseArchitecture: handle.identity.databaseArchitecture,
        providerEnvironment: handle.identity.providerEnvironment
      })
    );
  });

  const gracefulShutdown = async () => {
    server.close(async () => {
      await handle.shutdown();
      process.exit(0);
    });
  };
  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGINT', gracefulShutdown);
  return server;
}

if (process.env.CSIBPR_AUTOSTART === 'true' || (process.argv[1] && process.argv[1].endsWith('server.cjs'))) {
  startCsibprServer();
}
