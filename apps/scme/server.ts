/**
 * Curriculum Server — Standalone Central Secrets & Credentials Management Engine (`curriculum-scme`)
 *
 * Dedicated internal-only Cloud Run microservice entry point (Option A).
 *
 * Architectural & Security Guarantees:
 *  - Zero Frontend / Vite assets or Unified Backend route mounting.
 *  - Independent dedicated Cloud SQL PostgreSQL 17 database (`DATABASE_PROVIDER=cloud_sql_postgres`,
 *    `SCME_DATABASE_NAME=curriculum_scme`, `DATABASE_POOL_MODE=direct`, `PGSSLMODE=verify-full`,
 *    `PG_POOL_MAX <= 3`, dedicated restricted non-owner `scme_runtime_user` — ZERO Supabase fallback).
 *  - Explicit Cloud KMS master-key envelope encryption wiring (`CloudKmsKeyManager` +
 *    `GoogleCloudKmsRestClient`) with project & region validation and production fail-closed guard.
 *  - Strict separation of duties: refuses any central audit-signing private key configuration
 *    (`AUDIT_SIGNING_KMS_KEY_VERSION`) and emits durable outbox operational audit events.
 *  - Enforces Google OIDC service-to-service caller authentication (`X-Serverless-Authorization`)
 *    with strict caller service account allowlist (`backend-runtime@...`) on all operational routes,
 *    plus cryptographically bound human platform administrator context verification.
 *  - Separate liveness (`/api/v1/scme/health`, `/healthz`) and safe non-sensitive Cloud Run
 *    readiness (`/readyz`) endpoints; detailed `/api/v1/scme/readiness` stays admin-protected.
 *  - Deterministic graceful `SIGTERM`/`SIGINT` shutdown draining outbox worker & closing DB pool.
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { GoogleRuntimeTokenProvider, type RuntimeTokenProvider } from '../../server/paymentProviderProvisioning';
import type { GoogleServiceIdentity } from '../../server/authorization/googleServiceIdentity';
import { createAuthorizationMiddleware, type AuthorizationMiddleware } from '../../server/authorization/middleware';
import { AuthorizationRepository } from '../../server/authorization/authorizationRepository';
import { ServerTenantTokenService } from '../../server/tenantTokenService';
import type { DatabasePool, PoolConstructor } from '../../server/db/postgres';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import {
  loadScmeRuntimeConfig,
  SCME_API_PREFIX,
  SCME_SERVICE_NAME,
  type ScmeRuntimeConfig
} from '../../server/scme/scmeConfig';
import { createProductionKmsEncryptionProvider, ScmeEncryptionProvider } from '../../server/scme/encryptionProvider';
import type { KmsCryptoClient } from '../../server/scme/kmsKeyManagement';
import {
  GoogleScmeSecretManagerAdapter,
  UnconfiguredScmeSecretManagerAdapter,
  type ScmeSecretManagerClient
} from '../../server/scme/secretManagerAdapter';
import { createProductionPiamVerificationAdapter, type PiamVerificationAdapter } from '../../server/piamVerificationAdapter';
import type { ScmeRepository } from '../../server/scme/postgresScmeRepository';
import { ScmeService } from '../../server/scme/scmeService';
import { createScmeRouter } from '../../server/scme/scmeRoutes';
import { ScmeDatabaseRuntime } from '../../server/scme/scmeDatabaseRuntime';
import {
  createScmeOidcCallerMiddleware,
  createStandaloneScmeAuthorizationMiddleware,
  GoogleOidcIdentityTokenClient,
  type OidcTokenProvider
} from '../../server/scme/scmeServiceAuth';
import {
  assertScmeNoAuditSigningPrivateKeyAccess,
  ScmeOperationalAuditBackend
} from '../../server/scme/scmeAuditSink';
import { ScmeError } from '../../server/scme/scmeErrors';
import { CsIamIdentityService } from '../../server/scme/csIamIdentityService';
import type { CsIamPersistencePort } from '../../server/scme/csIamDurableRepository';

export interface StandaloneScmeRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  /** Override strict production checks only for non-production automated tests. */
  strictProduction?: boolean;
  /** Injectable test overrides — never used silently in production. */
  tokens?: RuntimeTokenProvider;
  kmsClient?: KmsCryptoClient;
  secretManager?: ScmeSecretManagerClient;
  piamAdapter?: PiamVerificationAdapter;
  repository?: ScmeRepository;
  csIamService?: CsIamIdentityService;
  csIamPersistencePort?: CsIamPersistencePort;
  getPool?: () => DatabasePool | undefined;
  PoolType?: PoolConstructor;
  verifyServiceToken?: (token: string, expectedAudience: string) => Promise<GoogleServiceIdentity | undefined>;
  fallbackAuthMiddleware?: Pick<AuthorizationMiddleware, 'requirePlatformPermission' | 'platformAdministrator'>;
  oidcTokenProvider?: OidcTokenProvider;
  fetchImpl?: typeof fetch;
  /** Whether to attach ScmeOperationalAuditBackend to TamperEvidentAuditService (default: true). */
  installAuditBackend?: boolean;
  /** Skip calling scmeService.initialize() automatically (used in tests checking pre-hydration /readyz). */
  deferInitialization?: boolean;
}

export interface ScmeComponentHealthSummary {
  readonly applicationLiveness: boolean;
  readonly databaseConnectivity: boolean;
  readonly databaseSchemaReadiness: boolean;
  readonly migrationCompleteness: boolean;
  readonly cryptographicServiceReadiness: boolean;
  readonly secretManagementReadiness: boolean;
  readonly auditIntegrity: boolean;
  readonly overallReady: boolean;
}

export interface StandaloneScmeRuntime {
  app: Express;
  config: ScmeRuntimeConfig;
  scmeService: ScmeService;
  csIamService: CsIamIdentityService;
  dbRuntime: ScmeDatabaseRuntime | null;
  auditBackend: ScmeOperationalAuditBackend;
  allowedCallerServiceAccounts: string[];
  initialize: () => Promise<void>;
  evaluateHealthComponents: () => Promise<ScmeComponentHealthSummary>;
  isReady: () => Promise<boolean>;
  isShuttingDown: () => boolean;
  shutdown: (timeoutMs?: number) => Promise<{
    drained: boolean;
    remainingUnresolved: number;
    dbClosed: boolean;
  }>;
}

export function resolveAllowedCallerServiceAccounts(
  env: NodeJS.ProcessEnv,
  config: ScmeRuntimeConfig
): string[] {
  const explicitList = (env.SCME_ALLOWED_CALLER_SERVICE_ACCOUNTS || '')
    .split(',')
    .map(v => v.trim().toLowerCase())
    .filter(Boolean);
  if (explicitList.length > 0) {
    return Array.from(new Set(explicitList));
  }
  if (config.integrationServiceAccounts.backendRuntime) {
    return [config.integrationServiceAccounts.backendRuntime.trim().toLowerCase()];
  }
  return [];
}

/**
 * Validates all mandatory standalone SCME runtime configuration before accepting traffic.
 * Fails closed on missing/invalid production values or separation-of-duties violations.
 */
export function validateStandaloneScmeBootConfig(
  env: NodeJS.ProcessEnv,
  config: ScmeRuntimeConfig,
  strictProduction: boolean
): { allowedCallerServiceAccounts: string[]; signingSecret: string | undefined } {
  // Always enforce separation of duties: SCME must never possess central audit-signing private key config
  assertScmeNoAuditSigningPrivateKeyAccess(env);

  const allowedCallerServiceAccounts = resolveAllowedCallerServiceAccounts(env, config);
  const signingSecret = env.CONTROL_PLANE_SECRET?.trim() || undefined;

  if (strictProduction) {
    const missing: string[] = [];
    if (!config.gcpProjectId) missing.push('SCME_GCP_PROJECT_ID');
    if (!config.gcpRegion) missing.push('SCME_GCP_REGION');
    if (!config.runtimeServiceAccount) missing.push('SCME_RUNTIME_SERVICE_ACCOUNT');
    if (!config.serviceAudience) missing.push('SCME_SERVICE_AUDIENCE');
    if (!config.kmsKeyResource) missing.push('SCME_KMS_KEY_RESOURCE');
    if (allowedCallerServiceAccounts.length === 0) missing.push('SCME_ALLOWED_CALLER_SERVICE_ACCOUNTS');
    if (!signingSecret || signingSecret.length < 32) missing.push('CONTROL_PLANE_SECRET (min 32 chars)');

    if (missing.length > 0) {
      throw new ScmeError(
        'SCME_CONFIGURATION_INVALID',
        `Standalone curriculum-scme missing required production configuration: ${missing.join(', ')}.`,
        503
      );
    }
  }

  return { allowedCallerServiceAccounts, signingSecret };
}

/**
 * Constructs and wires the complete standalone `curriculum-scme` microservice runtime.
 */
export async function createStandaloneScmeRuntime(
  options: StandaloneScmeRuntimeOptions = {}
): Promise<StandaloneScmeRuntime> {
  const env = options.env ?? process.env;
  const config = loadScmeRuntimeConfig(env);
  const strictProduction =
    options.strictProduction ??
    (env.NODE_ENV === 'production' || config.environment === 'PRODUCTION');

  // Step 1–2: Validate runtime config & audit-signing separation of duties
  const { allowedCallerServiceAccounts, signingSecret } = validateStandaloneScmeBootConfig(
    env,
    config,
    strictProduction
  );

  // Step 3: Initialize ADC runtime token provider
  const tokens = options.tokens ?? new GoogleRuntimeTokenProvider();

  // Step 4: Initialize Secret Manager adapter
  const secretManager: ScmeSecretManagerClient =
    options.secretManager ??
    (config.secretManagerEnabled && config.gcpProjectId
      ? new GoogleScmeSecretManagerAdapter(config.gcpProjectId, tokens, options.fetchImpl ?? fetch)
      : new UnconfiguredScmeSecretManagerAdapter());

  // Step 5–6: Initialize Cloud KMS key manager & ScmeEncryptionProvider (fails closed if invalid/missing in prod)
  const { encryptionProvider }: { encryptionProvider: ScmeEncryptionProvider } =
    createProductionKmsEncryptionProvider({
      config,
      requireKms: strictProduction,
      tokens,
      fetchImpl: options.fetchImpl,
      kmsClient: options.kmsClient
    });

  // Step 7: Initialize independent Supabase PostgreSQL runtime (zero Unified Backend global pool import)
  let dbRuntime: ScmeDatabaseRuntime | null = null;
  let getPool: (() => DatabasePool | undefined) | undefined = options.getPool;
  if (!options.repository && !options.getPool) {
    if (strictProduction || env.DATABASE_URL?.trim()) {
      dbRuntime = new ScmeDatabaseRuntime(env, {
        strictProduction,
        PoolType: options.PoolType
      });
      getPool = () => dbRuntime?.getPool();
    }
  }

  // Step 8: Construct ScmeService in standaloneServiceMode
  const piamAdapter = options.piamAdapter ?? createProductionPiamVerificationAdapter(env);
  const scmeService = new ScmeService({
    config,
    encryptionProvider,
    secretManager,
    piamAdapter,
    repository: options.repository,
    getPool,
    requireDurableHydration: strictProduction || Boolean(options.repository || getPool),
    standaloneServiceMode: true
  });

  // Step 9: Attach SCME operational audit backend (durable outbox + optional authenticated remote sink;
  // zero central audit-signing private key access)
  const remoteAuditSinkUrl = env.SCME_BACKEND_AUDIT_INGEST_URL?.trim() || null;
  const remoteAuditSinkAudience = env.SCME_BACKEND_AUDIT_INGEST_AUDIENCE?.trim() || null;
  const oidcTokenProvider =
    options.oidcTokenProvider ?? new GoogleOidcIdentityTokenClient(options.fetchImpl ?? fetch);

  const auditBackend = new ScmeOperationalAuditBackend({
    remoteAuditSinkUrl,
    remoteAuditSinkAudience,
    oidcTokenProvider,
    fetchImpl: options.fetchImpl ?? fetch
  });

  if (options.installAuditBackend !== false) {
    TamperEvidentAuditService.setServerBackend(auditBackend);
  }

  // Step 9b: Instantiate embedded CS-IAM Identity Governance Engine inside standalone SCME
  const csIamService =
    options.csIamService ??
    new CsIamIdentityService({
      signingSecret,
      auditBackend,
      persistencePort: options.csIamPersistencePort
    });

  // Step 10: Prepare initialization routine (hydration, schema/migration verification, outbox recovery & worker)
  let initialized = false;
  let initializationError: string | null = null;
  let shuttingDown = false;

  const initialize = async (): Promise<void> => {
    const report = await scmeService.initialize();
    if (report.state !== 'ready' && report.state !== 'dev_ephemeral') {
      initialized = false;
      initializationError = report.failureReason || `SCME initialization failed (state=${report.state}).`;
      throw new ScmeError('SCME_NOT_INITIALIZED', initializationError, 503);
    }
    initialized = true;
    initializationError = null;
  };

  if (!options.deferInitialization) {
    await initialize();
  }

  // Step 11: Build standalone AuthorizationMiddleware (signed principal context + direct Central IAM fallback)
  const fallbackAuthMiddleware: Pick<AuthorizationMiddleware, 'requirePlatformPermission' | 'platformAdministrator'> =
    options.fallbackAuthMiddleware ??
    createAuthorizationMiddleware({
      verifyToken: token => ServerTenantTokenService.verifyTenantToken(token),
      signingConfigured: () => Boolean(signingSecret && signingSecret.length >= 32),
      authorization: () => {
        const pool = getPool?.();
        if (!pool) {
          throw new ScmeError('SCME_DATABASE_UNAVAILABLE', 'SCME authorization database pool unavailable.', 503);
        }
        return new AuthorizationRepository(pool);
      }
    });

  const authorizationMiddleware = createStandaloneScmeAuthorizationMiddleware({
    signingSecret,
    fallbackAuthMiddleware
  });

  // Component-level safe readiness evaluation for Cloud Run `/readyz` (Section 8.4)
  // Distinguishes liveness, DB connectivity, schema readiness, migration completeness,
  // cryptographic service readiness, and secret-management readiness — ZERO sensitive details leaked.
  const evaluateHealthComponents = async (): Promise<ScmeComponentHealthSummary> => {
    const applicationLiveness = !shuttingDown;
    const initReport = scmeService.getInitializationReport();

    let databaseConnectivity = initialized && !initializationError;
    if (dbRuntime) {
      const dbHealth = await dbRuntime.healthCheck();
      databaseConnectivity = Boolean(dbHealth.configured && dbHealth.connectionVerified);
    } else if (initReport.requireDurableHydration) {
      databaseConnectivity = Boolean(initReport.dbConnectivityVerified);
    }

    const databaseSchemaReadiness = initReport.requireDurableHydration
      ? initReport.state === 'ready' &&
        initReport.missingTables.length === 0 &&
        initReport.outboxSchemaVerified !== false
      : initialized && !initializationError;

    const migrationCompleteness = initReport.requireDurableHydration
      ? initReport.state === 'ready' &&
        initReport.migrationsVerified &&
        initReport.missingMigrations.length === 0
      : initialized && !initializationError;

    const kmsManager = scmeService.encryptionProvider.getKmsManager();
    const cryptographicServiceReadiness = strictProduction
      ? Boolean(kmsManager && kmsManager.isConfigured())
      : Boolean(scmeService.encryptionProvider);

    const persistenceHealth = await scmeService.getPersistenceHealthAsync();
    const secretManagementReadiness =
      initialized &&
      !initializationError &&
      persistenceHealth.status !== 'degraded' &&
      (!strictProduction || config.secretManagerEnabled);

    const auditIntegrity = auditBackend.verifyLedgerIntegrity().isValid;

    const overallReady =
      applicationLiveness &&
      initialized &&
      !initializationError &&
      databaseConnectivity &&
      databaseSchemaReadiness &&
      migrationCompleteness &&
      cryptographicServiceReadiness &&
      secretManagementReadiness &&
      auditIntegrity;

    return {
      applicationLiveness,
      databaseConnectivity,
      databaseSchemaReadiness,
      migrationCompleteness,
      cryptographicServiceReadiness,
      secretManagementReadiness,
      auditIntegrity,
      overallReady
    };
  };

  const isReady = async (): Promise<boolean> => {
    const components = await evaluateHealthComponents();
    return components.overallReady;
  };

  // Step 12–14: Build dedicated Express app with zero frontend/Unified Backend coupling
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    const incomingCorrelation = req.headers['x-correlation-id'];
    req.correlationId =
      typeof incomingCorrelation === 'string' && incomingCorrelation.trim()
        ? incomingCorrelation.trim().slice(0, 128)
        : randomUUID();
    res.setHeader('X-Correlation-Id', req.correlationId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  // Minimal unauthenticated liveness probes (application process liveness ONLY — never proof of DB readiness)
  const livenessHandler = (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      service: SCME_SERVICE_NAME,
      runtime: SCME_SERVICE_NAME,
      probe: 'liveness',
      projectId: process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4',
      region: process.env.GCP_REGION || 'europe-west1',
      revision: process.env.K_REVISION || 'local-dev',
      commitSha: process.env.BUILD_COMMIT_SHA || 'dev',
      status: 'alive',
      timestamp: new Date().toISOString()
    });
  };
  app.get('/livez', livenessHandler);
  app.get('/healthz', livenessHandler);
  app.get(`${SCME_API_PREFIX}/health`, livenessHandler);

  // Safe unauthenticated Cloud Run readiness probe (boolean component flags only — zero secrets, hostnames, or key IDs)
  app.get('/readyz', async (_req: Request, res: Response) => {
    try {
      const components = await evaluateHealthComponents();
      res.status(components.overallReady ? 200 : 503).json({
        ready: components.overallReady,
        service: SCME_SERVICE_NAME,
        status: components.overallReady ? 'ready' : 'not_ready',
        checks: {
          applicationLiveness: components.applicationLiveness,
          databaseConnectivity: components.databaseConnectivity,
          databaseSchemaReadiness: components.databaseSchemaReadiness,
          migrationCompleteness: components.migrationCompleteness,
          cryptographicServiceReadiness: components.cryptographicServiceReadiness,
          secretManagementReadiness: components.secretManagementReadiness
        },
        timestamp: new Date().toISOString()
      });
    } catch {
      res.status(503).json({
        ready: false,
        service: SCME_SERVICE_NAME,
        status: 'not_ready',
        checks: {
          applicationLiveness: !shuttingDown,
          databaseConnectivity: false,
          databaseSchemaReadiness: false,
          migrationCompleteness: false,
          cryptographicServiceReadiness: false,
          secretManagementReadiness: false
        },
        timestamp: new Date().toISOString()
      });
    }
  });

  // Fail-closed initialization & shutdown gate on all operational SCME routes
  app.use(SCME_API_PREFIX, (req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/health') {
      next();
      return;
    }
    if (shuttingDown) {
      res.status(503).json({
        success: false,
        errorCode: 'SCME_SHUTTING_DOWN',
        error: 'curriculum-scme is draining connections for shutdown.',
        correlationId: req.correlationId
      });
      return;
    }
    if (!initialized) {
      res.status(503).json({
        success: false,
        errorCode: 'SCME_NOT_INITIALIZED',
        error: 'curriculum-scme startup initialization and durable hydration have not completed.',
        correlationId: req.correlationId
      });
      return;
    }
    next();
  });

  // Mandatory OIDC caller authentication + caller service account allowlist on ALL operational routes
  app.use(
    SCME_API_PREFIX,
    createScmeOidcCallerMiddleware({
      expectedAudience: config.serviceAudience,
      allowedCallerServiceAccounts,
      verifyServiceToken: options.verifyServiceToken,
      unauthenticatedPaths: ['/health', `${SCME_API_PREFIX}/health`]
    })
  );

  // Mount SCME API router at canonical `/api/v1/scme` (includes embedded `/cs-iam/*` governance)
  app.use(
    SCME_API_PREFIX,
    createScmeRouter({
      scmeService,
      csIamService,
      authorizationMiddleware,
      verifyServiceToken: options.verifyServiceToken
    })
  );

  // Safe catch-all 404 (no internal metadata)
  app.use((req: Request, res: Response) => {
    res.status(404).json({
      success: false,
      errorCode: 'SCME_ROUTE_NOT_FOUND',
      error: 'Requested SCME endpoint does not exist.',
      correlationId: req.correlationId
    });
  });

  // Safe error boundary (never emits stack traces or secret payloads)
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof ScmeError ? err.statusCode : 500;
    const code = err instanceof ScmeError ? err.code : 'SCME_INTERNAL_ERROR';
    const message =
      err instanceof ScmeError
        ? err.message
        : 'An internal SCME error occurred.';
    res.status(status).json({
      success: false,
      errorCode: code,
      error: message,
      correlationId: req.correlationId
    });
  });

  const shutdown = async (timeoutMs = 10_000): Promise<{
    drained: boolean;
    remainingUnresolved: number;
    dbClosed: boolean;
  }> => {
    shuttingDown = true;
    const drainResult = await scmeService.shutdownFlush(timeoutMs);
    await auditBackend.flushPendingDurableWrites();
    let dbClosed = false;
    if (dbRuntime) {
      await dbRuntime.close();
      dbClosed = true;
    }
    return {
      drained: drainResult.drained,
      remainingUnresolved: drainResult.remainingUnresolved,
      dbClosed
    };
  };

  return {
    app,
    config,
    scmeService,
    csIamService,
    dbRuntime,
    auditBackend,
    allowedCallerServiceAccounts,
    initialize,
    evaluateHealthComponents,
    isReady,
    isShuttingDown: () => shuttingDown,
    shutdown
  };
}

/**
 * Production process entry point: binds 0.0.0.0:${PORT || 8080} and registers
 * deterministic `SIGTERM`/`SIGINT` graceful shutdown handlers.
 */
export async function startStandaloneScmeServer(): Promise<{
  runtime: StandaloneScmeRuntime;
  server: Server;
}> {
  const port = Number(process.env.PORT || 8080);
  const runtime = await createStandaloneScmeRuntime();

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = runtime.app.listen(port, '0.0.0.0', () => {
      console.log(
        JSON.stringify({
          service: SCME_SERVICE_NAME,
          event: 'scme_server_listening',
          port,
          environment: runtime.config.environment,
          provider: runtime.dbRuntime?.validation.provider ?? 'external_or_test',
          poolMax: runtime.dbRuntime?.validation.poolMax ?? null,
          kmsConfigured: Boolean(runtime.scmeService.encryptionProvider.getKmsManager()?.isConfigured()),
          timestamp: new Date().toISOString()
        })
      );
      resolve(srv);
    });
    srv.on('error', reject);
  });

  let shutdownStarted = false;
  const handleSignal = (signal: NodeJS.Signals) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    console.log(
      JSON.stringify({
        service: SCME_SERVICE_NAME,
        event: 'scme_shutdown_started',
        signal,
        timestamp: new Date().toISOString()
      })
    );
    void (async () => {
      try {
        await runtime.shutdown(10_000);
        await new Promise<void>(resolve => {
          server.close(() => resolve());
        });
        console.log(
          JSON.stringify({
            service: SCME_SERVICE_NAME,
            event: 'scme_shutdown_complete',
            signal,
            timestamp: new Date().toISOString()
          })
        );
        process.exit(0);
      } catch (err) {
        console.error(
          JSON.stringify({
            service: SCME_SERVICE_NAME,
            event: 'scme_shutdown_error',
            signal,
            error: err instanceof Error ? err.message : 'Unexpected shutdown error',
            timestamp: new Date().toISOString()
          })
        );
        process.exit(1);
      }
    })();
  };

  process.once('SIGTERM', () => handleSignal('SIGTERM'));
  process.once('SIGINT', () => handleSignal('SIGINT'));

  return { runtime, server };
}

const isDirectExecution =
  typeof require !== 'undefined' &&
  typeof module !== 'undefined' &&
  require.main === module;

if (isDirectExecution) {
  void startStandaloneScmeServer().catch(err => {
    console.error(
      JSON.stringify({
        service: SCME_SERVICE_NAME,
        event: 'scme_boot_failed',
        error: err instanceof Error ? err.message : 'Fatal SCME startup error',
        timestamp: new Date().toISOString()
      })
    );
    process.exit(1);
  });
}
