/**
 * Dedicated Internal-Only Cloud Run Service: `school-instance-payment-provisioning`
 *
 * Runtime Identity:  school-payment-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com
 * Deployer Identity: school-payment-deployer@curious-subject-477114-e4.iam.gserviceaccount.com
 *
 * Responsibility:
 *  - Creates, configures, updates, suspends, resumes, and deprovisions per-school
 *    `school-payment-provider-runtime` Cloud Run Jobs and persists their durable
 *    lifecycle registry under `school_finance.*`.
 *
 * Strict Boundaries (5-Workload Separation):
 *  - NOT a payment processor; never processes transactions, refunds, or webhooks.
 *  - Does NOT replace the existing central `curriculum-payment-provider-provisioner` Job
 *    (explicitly refuses startup if `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY` is present).
 *  - Does NOT touch `billing.*` (`curriculum-billing-payments`).
 *  - Does NOT store, log, or broker raw PSP API credentials (SCME is sole authority).
 *  - Internal-only ingress (`--ingress=internal`, `--no-allow-unauthenticated`);
 *    every operational endpoint requires a Google-signed OIDC service identity token
 *    from an explicitly allowlisted control-plane caller service account.
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response
} from 'express';
import {
  SCHOOL_INSTANCE_PAYMENT_PROVISIONING_API_PREFIX,
  SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME,
  SCHOOL_PAYMENT_PROVISIONING_WORKLOAD_BOUNDARY,
  type LifecycleSchoolPaymentRuntimeJobRequest,
  type ProvisionSchoolPaymentRuntimeJobContract,
  type UpdateSchoolPaymentRuntimeJobRequest
} from '../../packages/shared-types/src/schoolPaymentProvisioning';
import type { PaymentProviderEnvironment } from '../../packages/shared-types/src/schoolPaymentCredentials';
import {
  verifyGoogleServiceIdentityToken,
  type GoogleServiceIdentity
} from '../../server/authorization/googleServiceIdentity';
import {
  GoogleRuntimeTokenProvider,
  type RuntimeTokenProvider
} from '../../server/paymentProviderProvisioning';
import {
  GoogleCloudRunJobsV2Orchestrator,
  SchoolInstancePaymentProvisioningService,
  SchoolPaymentProvisioningServiceError,
  assertNoForbiddenSecretFields,
  createPostgresJobRegistryFromEnv,
  type CloudRunPaymentJobOrchestrator,
  type SchoolPaymentJobRegistry,
  type ScmeLifecycleCoordinator
} from '../../server/schoolPaymentProvisioning';

export const CANONICAL_PROJECT_ID = 'curious-subject-477114-e4';
export const CANONICAL_REGION = 'europe-west1';
export const CANONICAL_RUNTIME_SERVICE_ACCOUNT =
  `school-payment-provisioner@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`;
export const CANONICAL_DEPLOYER_SERVICE_ACCOUNT =
  `school-payment-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`;

const DEFAULT_ALLOWED_CALLER_SAS: readonly string[] = Object.freeze([
  `backend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `provisioning-agent-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`
]);

const FORBIDDEN_CALLER_SAS: ReadonlySet<string> = new Set([
  `cs-frontend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `cf-frontend-runtime@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `vertex-express@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  `curriculum-ci-deployer@${CANONICAL_PROJECT_ID}.iam.gserviceaccount.com`,
  CANONICAL_DEPLOYER_SERVICE_ACCOUNT
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AuthenticatedProvisioningRequest extends Request {
  verifiedCaller?: GoogleServiceIdentity;
  correlationId?: string;
}

export interface SchoolPaymentProvisioningAppOptions {
  env?: NodeJS.ProcessEnv;
  registry?: SchoolPaymentJobRegistry | null;
  orchestrator?: CloudRunPaymentJobOrchestrator | null;
  scmeCoordinator?: ScmeLifecycleCoordinator;
  tokenProvider?: RuntimeTokenProvider;
  verifyServiceToken?: (
    token: string,
    expectedAudience: string
  ) => Promise<GoogleServiceIdentity | undefined>;
}

export interface SchoolPaymentProvisioningRuntime {
  readonly app: Express;
  readonly service: SchoolInstancePaymentProvisioningService | null;
  readonly registry: SchoolPaymentJobRegistry | null;
  readonly allowedCallerServiceAccounts: readonly string[];
  readonly expectedAudience: string;
  evaluateReadiness: () => Promise<{
    ready: boolean;
    checks: {
      boundaryClean: boolean;
      authConfigured: boolean;
      registryReachable: boolean;
      orchestratorConfigured: boolean;
    };
  }>;
  shutdown: () => Promise<void>;
}

export function resolveAllowedCallerServiceAccounts(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const raw = env.SCHOOL_PAYMENT_PROVISIONING_ALLOWED_CALLERS?.trim();
  const candidates = raw
    ? raw
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean)
    : [...DEFAULT_ALLOWED_CALLER_SAS];

  return Array.from(new Set(candidates)).filter(sa => !FORBIDDEN_CALLER_SAS.has(sa));
}

function extractBearerToken(req: Request): string | null {
  const serverlessAuth = req.headers['x-serverless-authorization'];
  const authHeader =
    typeof serverlessAuth === 'string' && serverlessAuth.trim()
      ? serverlessAuth
      : typeof req.headers.authorization === 'string'
        ? req.headers.authorization
        : '';
  const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

/**
 * Hard boundary guard: this service must NEVER receive the central payment
 * provisioner contract signing key (`PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`).
 */
export function assertCentralProvisionerBoundaryClean(env: NodeJS.ProcessEnv = process.env): void {
  if (env.PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY && env.PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY.trim()) {
    throw new SchoolPaymentProvisioningServiceError(
      'PROVISIONER_BOUNDARY_VIOLATION',
      503,
      'school-instance-payment-provisioning MUST NOT receive PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY (reserved exclusively for the central curriculum-payment-provider-provisioner job).'
    );
  }
}

export function createSchoolPaymentProvisioningRuntime(
  options: SchoolPaymentProvisioningAppOptions = {}
): SchoolPaymentProvisioningRuntime {
  const env = options.env ?? process.env;
  assertCentralProvisionerBoundaryClean(env);

  const registry: SchoolPaymentJobRegistry | null =
    options.registry !== undefined ? options.registry : createPostgresJobRegistryFromEnv(env);

  const orchestrator: CloudRunPaymentJobOrchestrator | null =
    options.orchestrator !== undefined
      ? options.orchestrator
      : env.SCHOOL_PAYMENT_CLOUD_RUN_ORCHESTRATION_ENABLED === 'true'
        ? new GoogleCloudRunJobsV2Orchestrator(
            options.tokenProvider ?? new GoogleRuntimeTokenProvider()
          )
        : null;

  const service =
    registry && orchestrator
      ? new SchoolInstancePaymentProvisioningService(
          registry,
          orchestrator,
          options.scmeCoordinator
        )
      : null;

  const expectedAudience =
    env.SCHOOL_PAYMENT_PROVISIONING_AUDIENCE?.trim() ||
    `https://${SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME}-797788066041.${CANONICAL_REGION}.run.app`;

  const allowedCallerServiceAccounts = resolveAllowedCallerServiceAccounts(env);
  const allowedCallerSet = new Set(allowedCallerServiceAccounts.map(s => s.toLowerCase()));
  const verifyToken =
    options.verifyServiceToken ??
    (async (token: string, audience: string) => {
      return verifyGoogleServiceIdentityToken(token, audience);
    });

  const evaluateReadiness = async () => {
    let boundaryClean = true;
    try {
      assertCentralProvisionerBoundaryClean(env);
    } catch {
      boundaryClean = false;
    }
    const authConfigured = Boolean(expectedAudience && allowedCallerServiceAccounts.length > 0);
    const registryReachable = registry ? await registry.ping() : false;
    const orchestratorConfigured = Boolean(orchestrator && orchestrator.isConfigured());
    return {
      ready: boundaryClean && authConfigured && registryReachable && orchestratorConfigured,
      checks: {
        boundaryClean,
        authConfigured,
        registryReachable,
        orchestratorConfigured
      }
    };
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  // Correlation ID & strict non-cacheable internal API security headers
  app.use((req: AuthenticatedProvisioningRequest, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-correlation-id'];
    const correlationId =
      typeof incoming === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming)
        ? incoming
        : randomUUID();
    req.correlationId = correlationId;
    res.setHeader('X-Correlation-Id', correlationId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  // Public Cloud Run liveness probe (zero secrets or tenant data)
  const handleLiveness = (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      service: SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME,
      status: 'alive',
      timestamp: new Date().toISOString()
    });
  };
  app.get('/healthz', handleLiveness);
  app.get('/health', handleLiveness);

  // Cloud Run startup/readiness probe (fails closed 503 when registry/orchestrator unready)
  app.get('/readyz', async (_req: Request, res: Response) => {
    const readiness = await evaluateReadiness();
    res.status(readiness.ready ? 200 : 503).json({
      ready: readiness.ready,
      service: SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME,
      status: readiness.ready ? 'ready' : 'not_ready',
      checks: readiness.checks,
      timestamp: new Date().toISOString()
    });
  });

  // Service-to-service OIDC authentication + strict caller SA allowlist gate
  const requireAuthorizedCaller = async (
    req: AuthenticatedProvisioningRequest,
    res: Response,
    next: NextFunction
  ) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({
        success: false,
        errorCode: 'OIDC_AUTH_REQUIRED',
        error: 'Verified Google OIDC Bearer token is required.',
        correlationId: req.correlationId
      });
      return;
    }
    try {
      const identity = await verifyToken(token, expectedAudience);
      const email = identity?.email?.trim().toLowerCase();
      if (!identity || !email || identity.audience !== expectedAudience) {
        res.status(401).json({
          success: false,
          errorCode: 'OIDC_TOKEN_INVALID',
          error: 'Service-to-service OIDC token verification failed.',
          correlationId: req.correlationId
        });
        return;
      }
      if (FORBIDDEN_CALLER_SAS.has(email) || !allowedCallerSet.has(email)) {
        res.status(403).json({
          success: false,
          errorCode: 'CALLER_SERVICE_ACCOUNT_FORBIDDEN',
          error: `Caller service account '${email}' is not authorized to invoke ${SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME}.`,
          correlationId: req.correlationId
        });
        return;
      }
      req.verifiedCaller = identity;
      next();
    } catch {
      res.status(401).json({
        success: false,
        errorCode: 'OIDC_TOKEN_INVALID',
        error: 'Unable to verify service-to-service OIDC identity token.',
        correlationId: req.correlationId
      });
    }
  };

  const api = express.Router();
  api.use(requireAuthorizedCaller);

  // Explicit 5-workload boundary discovery endpoint (authenticated control-plane callers only)
  api.get('/boundary', (_req: AuthenticatedProvisioningRequest, res: Response) => {
    res.status(200).json({
      success: true,
      boundary: SCHOOL_PAYMENT_PROVISIONING_WORKLOAD_BOUNDARY,
      runtimeServiceAccount: CANONICAL_RUNTIME_SERVICE_ACCOUNT,
      deployerServiceAccount: CANONICAL_DEPLOYER_SERVICE_ACCOUNT
    });
  });

  // Ensure operational service dependencies are ready
  const requireServiceReady = (
    req: AuthenticatedProvisioningRequest,
    res: Response,
    next: NextFunction
  ) => {
    if (!service) {
      res.status(503).json({
        success: false,
        errorCode: 'PROVISIONING_DEPENDENCIES_UNAVAILABLE',
        error:
          'School Instance Payment Provisioning requires a configured durable PostgreSQL registry and Cloud Run Jobs orchestrator.',
        correlationId: req.correlationId
      });
      return;
    }
    next();
  };

  api.use(requireServiceReady);

  // Reject forbidden raw credential / Secret Manager fields on every write payload
  api.use((req: AuthenticatedProvisioningRequest, _res: Response, next: NextFunction) => {
    if (req.body && typeof req.body === 'object') {
      assertNoForbiddenSecretFields(req.body);
    }
    next();
  });

  // POST /api/v1/school-payment-provisioning/jobs — Create or reconcile a school's payment runtime Job
  api.post('/jobs', async (req: AuthenticatedProvisioningRequest, res: Response, next: NextFunction) => {
    try {
      const contract = req.body as ProvisionSchoolPaymentRuntimeJobContract;
      const result = await service!.provisionJob(contract, {
        callerServiceAccount: req.verifiedCaller!.email,
        correlationId: req.correlationId!
      });
      res.status(result.idempotentReplay ? 200 : 201).json({
        success: true,
        ...result,
        correlationId: req.correlationId
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/school-payment-provisioning/jobs?tenantId=...&schoolId=...
  api.get('/jobs', async (req: AuthenticatedProvisioningRequest, res: Response, next: NextFunction) => {
    try {
      const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
      const schoolId = typeof req.query.schoolId === 'string' ? req.query.schoolId.trim() : undefined;
      if (!UUID_RE.test(tenantId)) {
        throw new SchoolPaymentProvisioningServiceError(
          'INVALID_PROVISIONING_CONTRACT',
          400,
          'Query parameter tenantId must be a valid UUID.'
        );
      }
      if (schoolId && !UUID_RE.test(schoolId)) {
        throw new SchoolPaymentProvisioningServiceError(
          'INVALID_PROVISIONING_CONTRACT',
          400,
          'Query parameter schoolId must be a valid UUID.'
        );
      }
      const jobs = await service!.listJobs({ tenantId, schoolId });
      res.status(200).json({
        success: true,
        jobs,
        correlationId: req.correlationId
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/school-payment-provisioning/jobs/:schoolInstanceId?tenantId=...&providerEnvironment=sandbox|live
  api.get(
    '/jobs/:schoolInstanceId',
    async (req: AuthenticatedProvisioningRequest, res: Response, next: NextFunction) => {
      try {
        const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
        const schoolId =
          typeof req.query.schoolId === 'string' ? req.query.schoolId.trim() : undefined;
        const providerEnvironment =
          req.query.providerEnvironment === 'live' ? 'live' : 'sandbox';
        if (!UUID_RE.test(tenantId)) {
          throw new SchoolPaymentProvisioningServiceError(
            'INVALID_PROVISIONING_CONTRACT',
            400,
            'Query parameter tenantId must be a valid UUID.'
          );
        }
        const record = await service!.getJob({
          tenantId,
          schoolId,
          schoolInstanceId: req.params.schoolInstanceId,
          providerEnvironment
        });
        if (!record) {
          throw new SchoolPaymentProvisioningServiceError(
            'JOB_NOT_FOUND',
            404,
            `No payment runtime job found for schoolInstanceId '${req.params.schoolInstanceId}' (${providerEnvironment}).`
          );
        }
        res.status(200).json({
          success: true,
          record,
          correlationId: req.correlationId
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PATCH /api/v1/school-payment-provisioning/jobs/:schoolInstanceId — Update runtime job config/image
  api.patch(
    '/jobs/:schoolInstanceId',
    async (req: AuthenticatedProvisioningRequest, res: Response, next: NextFunction) => {
      try {
        const body = req.body as UpdateSchoolPaymentRuntimeJobRequest;
        if (body.schoolInstanceId && body.schoolInstanceId !== req.params.schoolInstanceId) {
          throw new SchoolPaymentProvisioningServiceError(
            'INVALID_PROVISIONING_CONTRACT',
            400,
            'Path schoolInstanceId must match body schoolInstanceId.'
          );
        }
        const result = await service!.updateJob(
          {
            ...body,
            schemaVersion: 1,
            action: 'update_job',
            schoolInstanceId: req.params.schoolInstanceId
          },
          {
            callerServiceAccount: req.verifiedCaller!.email,
            correlationId: req.correlationId!
          }
        );
        res.status(200).json({
          success: true,
          ...result,
          correlationId: req.correlationId
        });
      } catch (err) {
        next(err);
      }
    }
  );

  const registerLifecycleRoute = (
    suffix: 'suspend' | 'resume' | 'deprovision',
    action: LifecycleSchoolPaymentRuntimeJobRequest['action']
  ) => {
    api.post(
      `/jobs/:schoolInstanceId/${suffix}`,
      async (req: AuthenticatedProvisioningRequest, res: Response, next: NextFunction) => {
        try {
          const body = req.body as Partial<LifecycleSchoolPaymentRuntimeJobRequest>;
          if (body.schoolInstanceId && body.schoolInstanceId !== req.params.schoolInstanceId) {
            throw new SchoolPaymentProvisioningServiceError(
              'INVALID_PROVISIONING_CONTRACT',
              400,
              'Path schoolInstanceId must match body schoolInstanceId.'
            );
          }
          const result = await service!.transitionLifecycle(
            {
              schemaVersion: 1,
              action,
              operationId: String(body.operationId || ''),
              idempotencyKey: String(body.idempotencyKey || ''),
              correlationId: String(body.correlationId || req.correlationId || ''),
              tenantId: String(body.tenantId || ''),
              schoolId: String(body.schoolId || ''),
              schoolInstanceId: req.params.schoolInstanceId,
              providerEnvironment: (body.providerEnvironment || '') as PaymentProviderEnvironment,
              reason: String(body.reason || ''),
              requestedBy: String(body.requestedBy || '')
            },
            {
              callerServiceAccount: req.verifiedCaller!.email,
              correlationId: req.correlationId!
            }
          );
          res.status(200).json({
            success: true,
            ...result,
            correlationId: req.correlationId
          });
        } catch (err) {
          next(err);
        }
      }
    );
  };

  registerLifecycleRoute('suspend', 'suspend_job');
  registerLifecycleRoute('resume', 'resume_job');
  registerLifecycleRoute('deprovision', 'deprovision_job');

  // GET /api/v1/school-payment-provisioning/jobs/:schoolInstanceId/audit?tenantId=...
  api.get(
    '/jobs/:schoolInstanceId/audit',
    async (req: AuthenticatedProvisioningRequest, res: Response, next: NextFunction) => {
      try {
        const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
        if (!UUID_RE.test(tenantId)) {
          throw new SchoolPaymentProvisioningServiceError(
            'INVALID_PROVISIONING_CONTRACT',
            400,
            'Query parameter tenantId must be a valid UUID.'
          );
        }
        const limit = req.query.limit ? Number(req.query.limit) : undefined;
        const events = await service!.listAuditEvents({
          tenantId,
          schoolInstanceId: req.params.schoolInstanceId,
          limit
        });
        res.status(200).json({
          success: true,
          events,
          correlationId: req.correlationId
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.use(SCHOOL_INSTANCE_PAYMENT_PROVISIONING_API_PREFIX, api);

  app.use((req: AuthenticatedProvisioningRequest, res: Response) => {
    res.status(404).json({
      success: false,
      errorCode: 'ROUTE_NOT_FOUND',
      error: 'Requested school-instance-payment-provisioning endpoint does not exist.',
      correlationId: req.correlationId
    });
  });

  app.use(
    (
      err: unknown,
      req: AuthenticatedProvisioningRequest,
      res: Response,
      _next: NextFunction
    ) => {
      if (err instanceof SchoolPaymentProvisioningServiceError) {
        res.status(err.httpStatus).json({
          success: false,
          errorCode: err.code,
          error: err.message,
          correlationId: req.correlationId
        });
        return;
      }
      const parserError = err as { type?: unknown; status?: unknown };
      if (parserError?.type === 'entity.parse.failed' || parserError?.status === 400) {
        res.status(400).json({
          success: false,
          errorCode: 'INVALID_JSON',
          error: 'Request body contains invalid JSON.',
          correlationId: req.correlationId
        });
        return;
      }
      if (parserError?.type === 'entity.too.large' || parserError?.status === 413) {
        res.status(413).json({
          success: false,
          errorCode: 'PAYLOAD_TOO_LARGE',
          error: 'Request body exceeds the permitted 64kb limit.',
          correlationId: req.correlationId
        });
        return;
      }
      res.status(500).json({
        success: false,
        errorCode: 'INTERNAL_PROVISIONING_ERROR',
        error: 'An internal error occurred in school-instance-payment-provisioning.',
        correlationId: req.correlationId
      });
    }
  );

  return {
    app,
    service,
    registry,
    allowedCallerServiceAccounts,
    expectedAudience,
    evaluateReadiness,
    shutdown: async () => {
      if (registry) {
        await registry.close();
      }
    }
  };
}

export async function startSchoolPaymentProvisioningServer(
  options: SchoolPaymentProvisioningAppOptions = {}
): Promise<{
  runtime: SchoolPaymentProvisioningRuntime;
  server: Server;
}> {
  const env = options.env ?? process.env;
  const runtime = createSchoolPaymentProvisioningRuntime(options);
  const port = Number(env.PORT || 8080);

  const server = await new Promise<Server>((resolve, reject) => {
    const instance = runtime.app.listen(port, '0.0.0.0', () => resolve(instance));
    instance.on('error', reject);
  });

  console.log(
    JSON.stringify({
      service: SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME,
      event: 'server_listening',
      port,
      runtimeServiceAccount: CANONICAL_RUNTIME_SERVICE_ACCOUNT,
      timestamp: new Date().toISOString()
    })
  );

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(
      JSON.stringify({
        service: SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME,
        event: 'shutdown_started',
        signal,
        timestamp: new Date().toISOString()
      })
    );
    server.close(async () => {
      await runtime.shutdown().catch(() => undefined);
      process.exit(0);
    });
  };

  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);

  return { runtime, server };
}

// Direct CLI entrypoint when executed via `node dist/school-payment-provisioning/server.cjs`
if (
  typeof require !== 'undefined' &&
  typeof module !== 'undefined' &&
  require.main === module
) {
  startSchoolPaymentProvisioningServer().catch(err => {
    console.error(
      JSON.stringify({
        service: SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE_NAME,
        event: 'startup_failed',
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString()
      })
    );
    process.exit(1);
  });
}
