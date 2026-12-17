/**
 * CS-IIME Versioned Control-Plane REST API Router (`/api/v1/csiime/*`).
 *
 * Security invariants:
 *  - Every route strictly requires an authenticated platform administrator (`super_admin`).
 *  - Ordinary school users, unauthenticated requests, and spoofed client headers are rejected (401/403).
 *  - Never exposes raw secret values, tokens, or raw database connection URLs.
 *  - Delegates migrations strictly to `server/db/migrations.ts` via `DatabaseMigrationCoordinationAdapter`.
 *  - Delegates scripts strictly to `CfipreScriptExecutionEngine`.
 */

import { timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { PLATFORM_ADMIN_ROLE } from '../authorization/permissions';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  createProductionPiamVerificationAdapter,
  PostgresPiamApprovalConsumptionStore
} from '../piamVerificationAdapter';
import {
  CfipreScriptExecutionEngine,
  ScriptOrchestrationError,
  redactSensitiveOutput
} from '../cfipre/scriptExecutionRegistry';
import {
  CsIimeAuthorizationError,
  CsIimeAuthorizationGovernance
} from './authorizationGovernance';
import {
  CsIimeCapacityAndPlacementEngine,
  CsIimeCapacityError,
  type CsIimeCapacityEngineOptions
} from './capacityAndPlacementEngine';
import {
  CsIimeExecutionEngine,
  CsIimeExecutionError
} from './executionEngine';
import { CsIimePlanningError } from './executionPlanner';
import {
  buildImmutableExecutionContract,
  classifyExecutionOperation,
  CsIimePolicyError
} from './executionPolicyEngine';
import {
  CsIimeGitHubError,
  GitHubActionsExecutionAdapter
} from './githubActionsAdapter';
import {
  CsIimeLedgerError,
  InMemoryCsIimeLedgerStore,
  PostgresCsIimeLedgerRepository
} from './ledgerRepository';
import {
  CsIimeProviderAdapterRegistry,
  DatabaseMigrationCoordinationAdapter,
  GcpRestInfrastructureAdapter,
  ShellScriptExecutionAdapter
} from './providerAdapters';
import {
  CsIimeOperationDispatcher,
  CsIimeOperationError
} from './operationAdapters';
import { CsIimeGovernedProjectProvisioningWorkflow } from './projectProvisioningWorkflow';
import {
  ShellScriptGovernanceError,
  ShellScriptGovernanceService
} from './shellScriptGovernanceService';

export interface CreateCsIimeRouterOptions {
  readonly getPool?: () => DatabasePool | undefined;
  readonly authorizationMiddleware?: Pick<AuthorizationMiddleware, 'platformAdministrator'>;
  readonly engine?: CsIimeExecutionEngine;
  readonly getEngine?: () => CsIimeExecutionEngine | undefined;
  readonly capacityEngine?: CsIimeCapacityAndPlacementEngine;
  readonly capacityEngineOptions?: CsIimeCapacityEngineOptions;
  readonly scriptEngine?: CfipreScriptExecutionEngine;
  readonly shellScriptGovernance?: ShellScriptGovernanceService;
  readonly workerAuthSecret?: string;
  readonly resolveCaller?: (req: Request) => {
    authenticated: boolean;
    userId: string;
    role: string;
    isPlatformAdmin: boolean;
    principal?: VerifiedTenantPrincipal;
  };
}

/**
 * Shared fail-closed CS-IIME execution engine resolver for `server.ts`.
 * Ensures `FeatureProvisioningOrchestrator` and `/api/v1/csiime/*` share the same
 * authoritative execution engine, durable PostgreSQL ledger, PIAM verification adapter,
 * and provider adapters instead of running with `csiimeEngine: null`.
 */
export function createSharedCsIimeEngineResolver(options: {
  readonly getPool?: () => DatabasePool | undefined;
  readonly scriptEngine?: CfipreScriptExecutionEngine;
} = {}): () => CsIimeExecutionEngine | undefined {
  const sharedScriptEngine = options.scriptEngine ?? new CfipreScriptExecutionEngine();
  let fallbackDevEngine: CsIimeExecutionEngine | null = null;

  const build = (pool: DatabasePool | undefined): CsIimeExecutionEngine => {
    const ledger = pool ? new PostgresCsIimeLedgerRepository(pool) : new InMemoryCsIimeLedgerStore();
    const governance = new CsIimeAuthorizationGovernance(ledger, {
      piamAdapter: createProductionPiamVerificationAdapter(),
      ...(pool ? { consumptionStore: new PostgresPiamApprovalConsumptionStore(pool) } : {})
    });
    const adapters = CsIimeProviderAdapterRegistry.createDefault({
      pool: pool ?? null,
      scriptEngine: sharedScriptEngine
    });
    const githubAdapter = new GitHubActionsExecutionAdapter(ledger, governance);
    adapters.register(githubAdapter);
    return new CsIimeExecutionEngine(ledger, governance, adapters, { githubAdapter });
  };

  return () => {
    const pool = options.getPool?.();
    const requireDurableLedger =
      process.env.NODE_ENV === 'production' || process.env.CSIIME_REQUIRE_DURABLE_LEDGER === 'true';
    if (!pool && requireDurableLedger) {
      // Fail closed in production when durable PostgreSQL ledger is unavailable
      return undefined;
    }
    if (pool) {
      return build(pool);
    }
    if (!fallbackDevEngine) {
      fallbackDevEngine = build(undefined);
    }
    return fallbackDevEngine;
  };
}

function defaultResolveCaller(req: Request) {
  const reqAny = req as Request & {
    user?: { id?: string; userId?: string; role?: string };
    trustedTenantContext?: VerifiedTenantPrincipal;
    tenantPrincipal?: VerifiedTenantPrincipal;
    authPrincipal?: { userId?: string; role?: string };
  };
  const principal = reqAny.trustedTenantContext || reqAny.tenantPrincipal;
  const fallback = reqAny.authPrincipal || reqAny.user;
  const role = String(principal?.role || fallback?.role || '');
  const userId = String(principal?.userId || (fallback as { userId?: string; id?: string } | undefined)?.userId || (fallback as { id?: string } | undefined)?.id || '');
  const authenticated = Boolean(userId);
  return {
    authenticated,
    userId,
    role,
    isPlatformAdmin: authenticated && role === PLATFORM_ADMIN_ROLE,
    principal
  };
}

function handleCsIimeError(res: Response, err: unknown): void {
  if (
    err instanceof CsIimeAuthorizationError ||
    err instanceof CsIimePlanningError ||
    err instanceof CsIimeExecutionError ||
    err instanceof CsIimeOperationError ||
    err instanceof CsIimeLedgerError ||
    err instanceof CsIimePolicyError ||
    err instanceof CsIimeGitHubError ||
    err instanceof CsIimeCapacityError ||
    err instanceof ScriptOrchestrationError ||
    err instanceof ShellScriptGovernanceError
  ) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: redactSensitiveOutput(err.message)
    });
    return;
  }
  const msg = redactSensitiveOutput(err instanceof Error ? err.message : 'CS-IIME operation failed.');
  res.status(500).json({
    success: false,
    code: 'CSIIME_INTERNAL_ERROR',
    error: msg
  });
}

export function createCsIimeRouter(options: CreateCsIimeRouterOptions = {}): Router {
  const router = Router();
  const resolveCaller = options.resolveCaller ?? defaultResolveCaller;
  const sharedScriptEngine = options.scriptEngine ?? new CfipreScriptExecutionEngine();
  let fallbackShellGovernance: ShellScriptGovernanceService | null = null;
  const getShellScriptGovernance = (): ShellScriptGovernanceService => {
    if (options.shellScriptGovernance) return options.shellScriptGovernance;
    if (!fallbackShellGovernance) {
      fallbackShellGovernance = new ShellScriptGovernanceService({
        ledger: getEngine().ledger
      });
    }
    return fallbackShellGovernance;
  };

  const buildEngine = (): CsIimeExecutionEngine => {
    if (options.engine) return options.engine;
    const pool = options.getPool?.();
    // Phase G: Fail closed in production when PostgreSQL durable ledger is unavailable.
    // Never silently fall back to InMemoryCsIimeLedgerStore in production.
    const requireDurableLedger =
      process.env.NODE_ENV === 'production' || process.env.CSIIME_REQUIRE_DURABLE_LEDGER === 'true';
    if (!pool && requireDurableLedger) {
      throw new CsIimeLedgerError(
        'DURABLE_LEDGER_REQUIRED',
        'CS-IIME durable PostgreSQL execution ledger is required in production; database pool is unavailable.',
        503
      );
    }
    const ledger = pool ? new PostgresCsIimeLedgerRepository(pool) : new InMemoryCsIimeLedgerStore();
    // Priority 1 & 3: Always wire real fail-closed production PIAM verification adapter
    // and durable PostgreSQL single-use approval consumption store when pool is available.
    const governance = new CsIimeAuthorizationGovernance(ledger, {
      piamAdapter: createProductionPiamVerificationAdapter(),
      ...(pool ? { consumptionStore: new PostgresPiamApprovalConsumptionStore(pool) } : {})
    });
    const adapters = CsIimeProviderAdapterRegistry.createDefault({
      pool: pool ?? null,
      scriptEngine: sharedScriptEngine
    });
    const githubAdapter = new GitHubActionsExecutionAdapter(ledger, governance);
    adapters.register(githubAdapter);
    return new CsIimeExecutionEngine(ledger, governance, adapters, { githubAdapter });
  };

  // Lazy singleton when using default in-memory ledger (non-production tests/dev only),
  // or per-request Postgres-backed engine when pool is available.
  let fallbackEngine: CsIimeExecutionEngine | null = null;
  const getEngine = (): CsIimeExecutionEngine => {
    if (options.engine) return options.engine;
    if (options.getEngine) {
      const resolved = options.getEngine();
      if (resolved) return resolved;
      throw new CsIimeLedgerError(
        'DURABLE_LEDGER_REQUIRED',
        'CS-IIME durable PostgreSQL execution ledger is required in production; database pool is unavailable.',
        503
      );
    }
    if (options.getPool?.()) return buildEngine();
    if (process.env.NODE_ENV === 'production' || process.env.CSIIME_REQUIRE_DURABLE_LEDGER === 'true') {
      // Never reuse a cached non-durable engine when production durable ledger is enforced
      return buildEngine();
    }
    if (!fallbackEngine) fallbackEngine = buildEngine();
    return fallbackEngine;
  };

  const getOperationDispatcher = (): CsIimeOperationDispatcher => {
    const eng = getEngine();
    const gcpAdapter = eng.adapters.get('gcp');
    const resourceAdapters =
      gcpAdapter instanceof GcpRestInfrastructureAdapter
        ? gcpAdapter.resourceAdapters
        : new GcpRestInfrastructureAdapter().resourceAdapters;
    return new CsIimeOperationDispatcher(eng.ledger, eng.governance, resourceAdapters, {
      pool: options.getPool?.() ?? null
    });
  };

  const getProjectProvisioningWorkflow = (): CsIimeGovernedProjectProvisioningWorkflow => {
    return new CsIimeGovernedProjectProvisioningWorkflow(getOperationDispatcher());
  };

  let fallbackCapacityEngine: CsIimeCapacityAndPlacementEngine | null = null;
  const getCapacityEngine = (): CsIimeCapacityAndPlacementEngine => {
    if (options.capacityEngine) return options.capacityEngine;
    if (options.getPool?.()) {
      return new CsIimeCapacityAndPlacementEngine(getEngine().ledger, options.capacityEngineOptions);
    }
    if (!fallbackCapacityEngine) {
      fallbackCapacityEngine = new CsIimeCapacityAndPlacementEngine(getEngine().ledger, options.capacityEngineOptions);
    }
    return fallbackCapacityEngine;
  };

  const getWorkerAuthSecret = (): string =>
    (options.workerAuthSecret ?? process.env.CSIIME_WORKER_AUTH_SECRET ?? '').trim();

  const isWorkerEndpoint = (req: Request): boolean => {
    if (req.method === 'GET' && /^\/contracts\/[^/]+$/.test(req.path)) return true;
    if (req.method === 'POST' && /^\/github\/runs\/[^/]+\/(claim|reconcile)$/.test(req.path)) return true;
    return false;
  };

  const authenticateWorkerIfApplicable = (req: Request, res: Response, next: NextFunction) => {
    const rawHeader = req.headers['x-csiime-worker-token'];
    const token = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader || '').trim();
    if (!token || !isWorkerEndpoint(req)) {
      next();
      return;
    }

    const expected = getWorkerAuthSecret();
    if (!expected) {
      res.status(503).json({
        success: false,
        code: 'WORKER_AUTH_UNCONFIGURED',
        error: 'CSIIME_WORKER_AUTH_SECRET is not configured; worker authentication failed closed.'
      });
      return;
    }

    const providedBuf = Buffer.from(token, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      res.status(401).json({
        success: false,
        code: 'WORKER_AUTH_INVALID',
        error: 'Invalid X-CSIIME-Worker-Token credentials.'
      });
      return;
    }

    (req as Request & { csiimeWorkerAuthenticated?: boolean }).csiimeWorkerAuthenticated = true;
    next();
  };

  const requirePlatformAdmin = (req: Request, res: Response, next: NextFunction) => {
    if ((req as Request & { csiimeWorkerAuthenticated?: boolean }).csiimeWorkerAuthenticated) {
      next();
      return;
    }
    const caller = resolveCaller(req);
    if (!caller.authenticated) {
      res.status(401).json({
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Platform administrator authentication is required for CS-IIME APIs.'
      });
      return;
    }
    if (!caller.isPlatformAdmin) {
      res.status(403).json({
        success: false,
        code: 'FORBIDDEN_PLATFORM_ADMIN_REQUIRED',
        error: 'CS-IIME infrastructure execution endpoints are strictly restricted to platform administrators.'
      });
      return;
    }
    next();
  };

  // Authenticate GitHub Actions worker token strictly on the 3 narrow worker endpoints first
  router.use(authenticateWorkerIfApplicable);

  // Apply platform-administrator middleware if provided (bypassed ONLY for authenticated worker calls on worker endpoints)
  if (options.authorizationMiddleware) {
    const platformAdminMw = options.authorizationMiddleware.platformAdministrator;
    router.use((req: Request, res: Response, next: NextFunction) => {
      if ((req as Request & { csiimeWorkerAuthenticated?: boolean }).csiimeWorkerAuthenticated) {
        next();
        return;
      }
      platformAdminMw(req, res, next);
    });
  }
  router.use(requirePlatformAdmin);

  // ---------------------------------------------------------------------------
  // 0. PIAM Readiness & Health (Read-Only, Non-Consuming — Priority 1)
  // ---------------------------------------------------------------------------
  router.get('/health/piam', async (_req: Request, res: Response) => {
    try {
      const health = await getEngine().governance.checkPiamHealth();
      const ready = health.configured && health.reachable;
      res.status(ready ? 200 : 503).json({ success: ready, piam: health });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 1. Discovery, Inventory & Reconciliation
  // ---------------------------------------------------------------------------
  router.post('/discovery', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const engine = getEngine();
      const projectId = String(req.body?.projectId || '').trim();
      const region = String(req.body?.region || 'europe-west1').trim();
      const targets = Array.isArray(req.body?.targets) ? req.body.targets : [];
      if (!projectId || targets.length === 0) {
        res.status(400).json({ success: false, code: 'VALIDATION_FAILED', error: 'projectId and non-empty targets array are required.' });
        return;
      }
      const result = await engine.discovery.discoverResources(
        {
          projectId,
          region,
          tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : null,
          targets,
          requestedBy: caller.userId
        },
        caller.principal
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/inventory', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const engine = getEngine();
      const items = await engine.ledger.listDiscoveredResources(
        {
          projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
          tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined
        },
        caller.principal
      );
      res.json({ success: true, inventory: items });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/reconcile', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const engine = getEngine();
      const projectId = String(req.body?.projectId || '').trim();
      const desiredResources = Array.isArray(req.body?.desiredResources) ? req.body.desiredResources : [];
      if (!projectId) {
        res.status(400).json({ success: false, code: 'VALIDATION_FAILED', error: 'projectId is required.' });
        return;
      }
      const report = await engine.discovery.reconcile(
        {
          projectId,
          tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : null,
          desiredResources,
          requestedBy: caller.userId
        },
        caller.principal
      );
      res.json({ success: true, report });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Script Intelligence & Registry
  // ---------------------------------------------------------------------------
  router.get('/scripts', (_req: Request, res: Response) => {
    const adapter = getEngine().adapters.get('shell_script') as ShellScriptExecutionAdapter | undefined;
    const se = adapter?.getScriptEngine() ?? sharedScriptEngine;
    res.json({ success: true, scripts: se.listScripts() });
  });

  router.get('/scripts/:scriptId', (req: Request, res: Response) => {
    const adapter = getEngine().adapters.get('shell_script') as ShellScriptExecutionAdapter | undefined;
    const se = adapter?.getScriptEngine() ?? sharedScriptEngine;
    const script = se.getScript(req.params.scriptId);
    if (!script) {
      res.status(404).json({ success: false, code: 'SCRIPT_NOT_REGISTERED', error: `Script '${req.params.scriptId}' is not registered.` });
      return;
    }
    res.json({ success: true, script });
  });

  router.get('/scripts/:scriptId/analysis', (req: Request, res: Response) => {
    try {
      const adapter = getEngine().adapters.get('shell_script') as ShellScriptExecutionAdapter | undefined;
      const se = adapter?.getScriptEngine() ?? sharedScriptEngine;
      const analysis = se.analyzeScriptSource(req.params.scriptId);
      res.json({ success: true, analysis });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/scripts/:scriptId/validate', (req: Request, res: Response) => {
    try {
      const adapter = getEngine().adapters.get('shell_script') as ShellScriptExecutionAdapter | undefined;
      const se = adapter?.getScriptEngine() ?? sharedScriptEngine;
      const script = se.getScript(req.params.scriptId);
      if (!script) {
        res.status(404).json({ success: false, code: 'SCRIPT_NOT_REGISTERED', error: `Script '${req.params.scriptId}' is not registered.` });
        return;
      }
      const args = Array.isArray(req.body?.args) ? req.body.args : [];
      const validation = se.validateArguments(script, args);
      res.status(validation.valid ? 200 : 400).json({ success: validation.valid, validation });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 2b. Shell Script Governance, Eligibility & Cloud Build Control Plane
  // ---------------------------------------------------------------------------
  router.get('/scripts/governance/inventory', (_req: Request, res: Response) => {
    try {
      const inspection = getShellScriptGovernance().inspectInventory();
      res.json({ success: true, inventory: inspection });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/scripts/governance/approvals', (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const record = getShellScriptGovernance().registerReviewedApproval({
        approvalRef: String(req.body?.approvalRef || ''),
        scriptPath: String(req.body?.scriptPath || ''),
        approvedSha256: String(req.body?.approvedSha256 || ''),
        approvedCommitSha: typeof req.body?.approvedCommitSha === 'string' ? req.body.approvedCommitSha : null,
        approvedOperations: Array.isArray(req.body?.approvedOperations) ? req.body.approvedOperations : [],
        allowedEnvironments: Array.isArray(req.body?.allowedEnvironments) ? req.body.allowedEnvironments : [],
        allowedExecutionIdentity: String(req.body?.allowedExecutionIdentity || ''),
        allowedDatabaseProvider: req.body?.allowedDatabaseProvider ?? 'supabase_postgres',
        approvedTargetScope: String(req.body?.approvedTargetScope || ''),
        approvedBy: String(req.body?.approvedBy || caller.userId),
        expiresAt: String(req.body?.expiresAt || ''),
        piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
        adoptBeforeCreateVerified: Boolean(req.body?.adoptBeforeCreateVerified),
        notes: typeof req.body?.notes === 'string' ? req.body.notes : undefined
      });
      res.status(201).json({ success: true, approval: record });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/scripts/governance/approvals/:approvalRef/revoke', (req: Request, res: Response) => {
    try {
      const revoked = getShellScriptGovernance().revokeReviewedApproval(req.params.approvalRef);
      if (!revoked) {
        res.status(404).json({
          success: false,
          code: 'APPROVAL_RECORD_NOT_FOUND',
          error: `Approval '${req.params.approvalRef}' not found.`
        });
        return;
      }
      res.json({ success: true, approval: revoked });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/scripts/governance/eligibility', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getShellScriptGovernance().evaluateExecutionEligibility(
        {
          scriptPath: String(req.body?.scriptPath || ''),
          operation: req.body?.operation ?? 'verify',
          targetEnvironment: req.body?.targetEnvironment ?? 'staging',
          executionIdentity: String(req.body?.executionIdentity || ''),
          requestedBy: caller.userId,
          requestingWorkflow: typeof req.body?.requestingWorkflow === 'string' ? req.body.requestingWorkflow : 'csiime_api',
          targetProjectId: String(req.body?.targetProjectId || process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4'),
          targetRegion: typeof req.body?.targetRegion === 'string' ? req.body.targetRegion : 'europe-west1',
          targetResourceScope: String(req.body?.targetResourceScope || ''),
          databaseProvider: req.body?.databaseProvider,
          usesSeparateMigrationCredentials: Boolean(req.body?.usesSeparateMigrationCredentials),
          adoptBeforeCreateVerified: Boolean(req.body?.adoptBeforeCreateVerified),
          approvalRef: typeof req.body?.approvalRef === 'string' ? req.body.approvalRef : null,
          commitSha: typeof req.body?.commitSha === 'string' ? req.body.commitSha : null,
          cfipreReadiness: req.body?.cfipreReadiness ?? null,
          args: Array.isArray(req.body?.args) ? req.body.args.map(String) : undefined
        },
        caller.principal
      );
      res.status(result.decision.eligible ? 200 : 403).json({
        success: result.decision.eligible,
        ...result
      });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/scripts/governance/cloudbuild-requests', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getShellScriptGovernance().submitControlledCloudBuildExecution(
        {
          scriptPath: String(req.body?.scriptPath || ''),
          operation: req.body?.operation ?? 'verify',
          targetEnvironment: req.body?.targetEnvironment ?? 'staging',
          executionIdentity: String(req.body?.executionIdentity || ''),
          requestedBy: caller.userId,
          requestingWorkflow: typeof req.body?.requestingWorkflow === 'string' ? req.body.requestingWorkflow : 'csiime_api',
          targetProjectId: String(req.body?.targetProjectId || process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4'),
          targetRegion: typeof req.body?.targetRegion === 'string' ? req.body.targetRegion : 'europe-west1',
          targetResourceScope: String(req.body?.targetResourceScope || ''),
          databaseProvider: req.body?.databaseProvider,
          usesSeparateMigrationCredentials: Boolean(req.body?.usesSeparateMigrationCredentials),
          adoptBeforeCreateVerified: Boolean(req.body?.adoptBeforeCreateVerified),
          approvalRef: typeof req.body?.approvalRef === 'string' ? req.body.approvalRef : null,
          commitSha: typeof req.body?.commitSha === 'string' ? req.body.commitSha : null,
          cfipreReadiness: req.body?.cfipreReadiness ?? null,
          args: Array.isArray(req.body?.args) ? req.body.args.map(String) : undefined
        },
        caller.principal
      );
      res.status(202).json({ success: true, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/scripts/governance/evidence', (req: Request, res: Response) => {
    try {
      const evidence = getShellScriptGovernance().listEvidence({
        scriptPath: typeof req.query.scriptPath === 'string' ? req.query.scriptPath : undefined,
        outcome: typeof req.query.outcome === 'string'
          ? (req.query.outcome as 'ELIGIBLE' | 'DENIED' | 'SUBMITTED' | 'FAILED')
          : undefined
      });
      res.json({ success: true, evidence });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Execution Planning
  // ---------------------------------------------------------------------------
  router.post('/plans', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const engine = getEngine();
      const plan = await engine.planner.createPlan(
        {
          parentProvisioningRunId: typeof req.body?.parentProvisioningRunId === 'string' ? req.body.parentProvisioningRunId : null,
          tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : null,
          applicationInstanceId: typeof req.body?.applicationInstanceId === 'string' ? req.body.applicationInstanceId : null,
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          projectId: String(req.body?.projectId || ''),
          environment: req.body?.environment ?? 'staging',
          steps: Array.isArray(req.body?.steps) ? req.body.steps : [],
          createdBy: caller.userId
        },
        caller.principal
      );
      res.status(201).json({ success: true, plan });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/plans/:planId', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const plan = await getEngine().ledger.getExecutionPlan(req.params.planId, caller.principal);
      if (!plan) {
        res.status(404).json({ success: false, code: 'PLAN_NOT_FOUND', error: `Plan '${req.params.planId}' not found.` });
        return;
      }
      res.json({ success: true, plan });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/plans/:planId/validate', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getEngine().planner.validatePlan(
        req.params.planId,
        { authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : null },
        caller.principal
      );
      res.status(result.validation.valid ? 200 : 422).json({ success: result.validation.valid, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/plans/:planId/approve', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const plan = await getEngine().planner.approvePlan(
        req.params.planId,
        caller.userId,
        { authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : null },
        caller.principal
      );
      res.json({ success: true, plan });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/plans/:planId/cancel', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const plan = await getEngine().planner.cancelPlan(req.params.planId, caller.userId, caller.principal);
      res.json({ success: true, plan });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Execution Lifecycle, Verification & Audit
  // ---------------------------------------------------------------------------
  router.post('/executions', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
      const planId = String(req.body?.planId || '').trim();
      const executionIdentity = String(req.body?.executionIdentity || 'curriculum-infra-provisioner').trim();
      if (!idempotencyKey || !planId) {
        res.status(400).json({ success: false, code: 'VALIDATION_FAILED', error: 'planId and idempotencyKey are required.' });
        return;
      }
      const execution = await getEngine().executePlan(
        {
          planId,
          idempotencyKey,
          executionIdentity,
          requestedBy: caller.userId,
          region: typeof req.body?.region === 'string' ? req.body.region : 'europe-west1',
          authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : null,
          piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
          destructiveConfirmationToken: typeof req.body?.destructiveConfirmationToken === 'string'
            ? req.body.destructiveConfirmationToken
            : null,
          projectCreationGate: req.body?.projectCreationGate,
          dryRun: Boolean(req.body?.dryRun)
        },
        caller.principal
      );
      res.status(201).json({ success: true, execution });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/executions/:executionId', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const execution = await getEngine().ledger.getExecutionRun(req.params.executionId, caller.principal);
      if (!execution) {
        res.status(404).json({ success: false, code: 'EXECUTION_NOT_FOUND', error: `Execution '${req.params.executionId}' not found.` });
        return;
      }
      res.json({ success: true, execution });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/executions/:executionId/steps', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const execution = await getEngine().ledger.getExecutionRun(req.params.executionId, caller.principal);
      if (!execution) {
        res.status(404).json({ success: false, code: 'EXECUTION_NOT_FOUND', error: `Execution '${req.params.executionId}' not found.` });
        return;
      }
      res.json({ success: true, steps: execution.steps });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/executions/:executionId/retry', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const execution = await getEngine().retryExecution(
        req.params.executionId,
        caller.userId,
        {
          region: typeof req.body?.region === 'string' ? req.body.region : 'europe-west1',
          piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
          destructiveConfirmationToken: typeof req.body?.destructiveConfirmationToken === 'string'
            ? req.body.destructiveConfirmationToken
            : null
        },
        caller.principal
      );
      res.json({ success: true, execution });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/executions/:executionId/reconcile', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const execution = await getEngine().reconcileExecution(
        req.params.executionId,
        caller.userId,
        typeof req.body?.region === 'string' ? req.body.region : 'europe-west1',
        caller.principal
      );
      res.json({ success: true, execution });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/executions/:executionId/rollback', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getEngine().rollbackExecution(
        req.params.executionId,
        caller.userId,
        String(req.body?.reason || 'Administrator rollback'),
        typeof req.body?.region === 'string' ? req.body.region : 'europe-west1',
        caller.principal
      );
      res.json({ success: result.rollbackComplete, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/executions/:executionId/cancel', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const execution = await getEngine().cancelExecution(req.params.executionId, caller.userId, caller.principal);
      res.json({ success: true, execution });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/executions/:executionId/verify', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getEngine().verifyExecution(
        req.params.executionId,
        caller.userId,
        typeof req.body?.region === 'string' ? req.body.region : 'europe-west1',
        caller.principal
      );
      res.json({ success: result.allVerified, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/executions/:executionId/evidence', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const engine = getEngine();
      const execution = await engine.ledger.getExecutionRun(req.params.executionId, caller.principal);
      if (!execution) {
        res.status(404).json({ success: false, code: 'EXECUTION_NOT_FOUND', error: `Execution '${req.params.executionId}' not found.` });
        return;
      }
      const auditEvents = await engine.ledger.listAuditEvents({ executionId: req.params.executionId }, caller.principal);
      res.json({
        success: true,
        executionId: execution.executionId,
        lifecycleStatus: execution.lifecycleStatus,
        stepEvidence: execution.steps.map(s => ({
          stepKey: s.stepKey,
          status: s.status,
          providerOperationId: s.providerOperationId,
          verificationResult: s.verificationResult
        })),
        auditEvents
      });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/audit-events', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const engine = getEngine();
      const events = await engine.ledger.listAuditEvents(
        {
          executionId: typeof req.query.executionId === 'string' ? req.query.executionId : undefined,
          planId: typeof req.query.planId === 'string' ? req.query.planId : undefined
        },
        caller.principal
      );
      const chainIntegrity = await engine.ledger.verifyAuditChain(caller.principal);
      res.json({ success: true, chainIntegrity, events });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Migration Coordination (Delegates strictly to server/db/migrations.ts)
  // ---------------------------------------------------------------------------
  router.get('/migrations/status', async (_req: Request, res: Response) => {
    try {
      const adapter = getEngine().adapters.get('postgresql') as DatabaseMigrationCoordinationAdapter | undefined;
      if (!adapter) {
        res.status(503).json({ success: false, code: 'MIGRATION_ADAPTER_UNAVAILABLE', error: 'PostgreSQL migration adapter is not registered.' });
        return;
      }
      const status = await adapter.getMigrationService().inspectStatus(options.getPool?.());
      res.json({ success: true, ...status });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/migrations/plan', async (req: Request, res: Response) => {
    try {
      const adapter = getEngine().adapters.get('postgresql') as DatabaseMigrationCoordinationAdapter | undefined;
      if (!adapter) {
        res.status(503).json({ success: false, code: 'MIGRATION_ADAPTER_UNAVAILABLE', error: 'PostgreSQL migration adapter is not registered.' });
        return;
      }
      const requestedFeatures = Array.isArray(req.body?.requestedFeatures) ? req.body.requestedFeatures.map(String) : [];
      const plan = await adapter.getMigrationService().createMigrationPlan({
        requestedFeatures,
        pool: options.getPool?.(),
        approvedContractTargetIdentifier: typeof req.body?.approvedContractTargetIdentifier === 'string'
          ? req.body.approvedContractTargetIdentifier
          : null
      });
      res.status(plan.valid ? 200 : 422).json({ success: plan.valid, plan });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/migrations/execute', async (req: Request, res: Response) => {
    try {
      const pool = options.getPool?.();
      if (!pool) {
        res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL pool is not configured.' });
        return;
      }
      const adapter = getEngine().adapters.get('postgresql') as DatabaseMigrationCoordinationAdapter | undefined;
      if (!adapter) {
        res.status(503).json({ success: false, code: 'MIGRATION_ADAPTER_UNAVAILABLE', error: 'PostgreSQL migration adapter is not registered.' });
        return;
      }
      const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
      if (!idempotencyKey) {
        res.status(400).json({ success: false, code: 'VALIDATION_FAILED', error: 'idempotencyKey is required.' });
        return;
      }
      const record = await adapter.getMigrationService().executeMigrations({
        pool,
        requestedFeatures: Array.isArray(req.body?.requestedFeatures) ? req.body.requestedFeatures.map(String) : [],
        executionIdentity: String(req.body?.executionIdentity || 'curriculum-migration-worker'),
        idempotencyKey,
        dryRun: Boolean(req.body?.dryRun),
        approvedContractTargetIdentifier: typeof req.body?.approvedContractTargetIdentifier === 'string'
          ? req.body.approvedContractTargetIdentifier
          : null
      });
      res.json({ success: true, migrationExecution: record });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 6. Project Authorizations & IAM Change Register
  // ---------------------------------------------------------------------------
  router.get('/project-authorizations', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const authorizations = await getEngine().ledger.listProjectAuthorizations(
        {
          projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
          activeOnly: req.query.activeOnly === 'true'
        },
        caller.principal
      );
      res.json({ success: true, authorizations });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/project-authorizations', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const record = await getEngine().governance.registerProjectAuthorization(
        {
          projectId: String(req.body?.projectId || ''),
          projectNumber: String(req.body?.projectNumber || ''),
          organizationOrFolder: typeof req.body?.organizationOrFolder === 'string' ? req.body.organizationOrFolder : null,
          ownershipScope: req.body?.ownershipScope === 'tenant_dedicated' ? 'tenant_dedicated' : 'platform',
          tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : null,
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          approvedOperations: Array.isArray(req.body?.approvedOperations) ? req.body.approvedOperations : [],
          approvedResourceTypes: Array.isArray(req.body?.approvedResourceTypes) ? req.body.approvedResourceTypes : [],
          billingConstraint: String(req.body?.billingConstraint || 'explicit-billing-budget-required'),
          piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
          approvedBy: caller.userId,
          expiresAt: String(req.body?.expiresAt || '')
        },
        caller.principal
      );
      res.status(201).json({ success: true, authorization: record });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/project-authorizations/:authorizationId/revoke', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const record = await getEngine().ledger.revokeProjectAuthorization(
        req.params.authorizationId,
        String(req.body?.reason || 'Revoked by administrator'),
        caller.principal
      );
      res.json({ success: true, authorization: record });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/iam-changes', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const entries = await getEngine().ledger.listIamChangeEntries(caller.principal);
      res.json({ success: true, entries });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/iam-changes', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const entry = await getEngine().governance.registerIamChange(
        {
          principal: String(req.body?.principal || ''),
          purpose: String(req.body?.purpose || ''),
          permissionOrRole: String(req.body?.permissionOrRole || ''),
          resourceScope: String(req.body?.resourceScope || ''),
          duration: req.body?.duration === 'permanent' ? 'permanent' : 'temporary',
          expiryOrReviewDate: String(req.body?.expiryOrReviewDate || new Date(Date.now() + 90 * 86_400_000).toISOString()),
          approver: caller.userId,
          executionReference: String(req.body?.executionReference || 'manual-review'),
          removalProcedure: String(req.body?.removalProcedure || '')
        },
        caller.principal
      );
      res.status(201).json({ success: true, entry });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 7. Two-Path Policy Classification & Immutable Execution Contracts
  // ---------------------------------------------------------------------------
  router.post('/policy/classify', (req: Request, res: Response) => {
    try {
      const decision = classifyExecutionOperation({
        operationType: req.body?.operationType,
        targetApplication: req.body?.targetApplication ?? 'curriculum_flow',
        infrastructureArchitecture: req.body?.infrastructureArchitecture ?? 'shared_multitenant',
        environment: req.body?.environment ?? 'production',
        tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : null,
        schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
        destructive: Boolean(req.body?.destructive),
        requiresNewGcpProject: Boolean(req.body?.requiresNewGcpProject),
        requiresBillingAssociation: Boolean(req.body?.requiresBillingAssociation),
        modifiesPrivilegedIamOrWif: Boolean(req.body?.modifiesPrivilegedIamOrWif)
      });
      res.status(decision.allowed ? 200 : 403).json({ success: decision.allowed, decision });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/contracts', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const engine = getEngine();
      const result = await buildImmutableExecutionContract(
        {
          contractId: typeof req.body?.contractId === 'string' ? req.body.contractId : undefined,
          planId: String(req.body?.planId || ''),
          planVersion: typeof req.body?.planVersion === 'number' ? req.body.planVersion : 1,
          planHash: String(req.body?.planHash || ''),
          operationType: req.body?.operationType,
          targetApplication: req.body?.targetApplication ?? 'curriculum_flow',
          infrastructureArchitecture: req.body?.infrastructureArchitecture ?? 'shared_multitenant',
          targetProjectId: String(req.body?.targetProjectId || process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4'),
          targetProjectOwnership: req.body?.targetProjectOwnership === 'tenant_dedicated' ? 'tenant_dedicated' : 'platform_shared',
          region: String(req.body?.region || 'europe-west1'),
          environment: req.body?.environment ?? 'staging',
          tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : null,
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          applicationInstanceId: typeof req.body?.applicationInstanceId === 'string' ? req.body.applicationInstanceId : null,
          migrationPlanHash: typeof req.body?.migrationPlanHash === 'string' ? req.body.migrationPlanHash : null,
          scriptManifestHash: typeof req.body?.scriptManifestHash === 'string' ? req.body.scriptManifestHash : null,
          scriptChecksums: req.body?.scriptChecksums,
          containerImageDigests: req.body?.containerImageDigests,
          estimatedMonthlyCostImpactNgn: Number(req.body?.estimatedMonthlyCostImpactNgn ?? 0),
          approvalTtlMinutes: typeof req.body?.approvalTtlMinutes === 'number' ? req.body.approvalTtlMinutes : undefined,
          executionTtlMinutes: typeof req.body?.executionTtlMinutes === 'number' ? req.body.executionTtlMinutes : undefined,
          approvalExpiry: typeof req.body?.approvalExpiry === 'string' ? req.body.approvalExpiry : undefined,
          executionDeadline: typeof req.body?.executionDeadline === 'string' ? req.body.executionDeadline : undefined,
          rollbackOrRecoveryStrategy: String(req.body?.rollbackOrRecoveryStrategy || ''),
          idempotencyKey: typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined,
          issuedBy: caller.userId,
          destructive: Boolean(req.body?.destructive)
        },
        engine.ledger,
        caller.principal
      );
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/contracts/:contractId', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const contract = await getEngine().ledger.getExecutionContract(req.params.contractId, caller.principal);
      if (!contract) {
        res.status(404).json({ success: false, code: 'CONTRACT_NOT_FOUND', error: `Contract '${req.params.contractId}' not found.` });
        return;
      }
      res.json({ success: true, contract });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/contracts/:contractId/execute', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getEngine().executeGovernedContract(
        {
          contractId: req.params.contractId,
          executionIdentity: String(req.body?.executionIdentity || 'curriculum-infra-provisioner'),
          requestedBy: caller.userId,
          authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : null,
          piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
          destructiveConfirmationToken: typeof req.body?.destructiveConfirmationToken === 'string'
            ? req.body.destructiveConfirmationToken
            : null,
          repository: typeof req.body?.repository === 'string' ? req.body.repository : undefined,
          dryRun: Boolean(req.body?.dryRun)
        },
        caller.principal
      );
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 8. GitHub Actions Governed Execution (Path B Worker)
  // ---------------------------------------------------------------------------
  router.post('/github/dispatch', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const contractId = String(req.body?.contractId || '').trim();
      if (!contractId) {
        res.status(400).json({ success: false, code: 'VALIDATION_FAILED', error: 'contractId is required.' });
        return;
      }
      const result = await getEngine().executeGovernedContract(
        {
          contractId,
          executionIdentity: String(req.body?.executionIdentity || 'curriculum-ci-deployer'),
          requestedBy: caller.userId,
          authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : null,
          piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
          repository: typeof req.body?.repository === 'string' ? req.body.repository : undefined
        },
        caller.principal
      );
      res.status(202).json({ success: true, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/github/runs', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const statusFilter = typeof req.query.status === 'string' ? req.query.status : undefined;
      const runs = (await getEngine().ledger.listGitHubWorkflowRuns(
        {
          contractId: typeof req.query.contractId === 'string' ? req.query.contractId : undefined,
          executionId: typeof req.query.executionId === 'string' ? req.query.executionId : undefined
        },
        caller.principal
      )).filter(r => !statusFilter || r.status === statusFilter);
      res.json({ success: true, runs });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/github/runs/:dispatchId', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const run = await getEngine().ledger.getGitHubWorkflowRun(req.params.dispatchId, caller.principal);
      if (!run) {
        res.status(404).json({ success: false, code: 'DISPATCH_NOT_FOUND', error: `Dispatch '${req.params.dispatchId}' not found.` });
        return;
      }
      res.json({ success: true, run });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/github/runs/:dispatchId/environment-approval', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const adapter = getEngine().githubAdapter;
      if (!adapter) {
        res.status(503).json({ success: false, code: 'GITHUB_UNAVAILABLE', error: 'GitHubActionsExecutionAdapter is not registered.' });
        return;
      }
      const run = await adapter.recordGitHubEnvironmentApproval(
        req.params.dispatchId,
        {
          reviewerIdentity: String(req.body?.reviewerIdentity || caller.userId),
          approved: Boolean(req.body?.approved),
          githubRunId: typeof req.body?.githubRunId === 'string' ? req.body.githubRunId : null,
          githubRunUrl: typeof req.body?.githubRunUrl === 'string' ? req.body.githubRunUrl : null
        },
        caller.principal
      );
      res.json({ success: true, run });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/github/runs/:dispatchId/claim', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getEngine().claimGovernedGitHubRun(
        {
          dispatchId: req.params.dispatchId,
          executionId: String(req.body?.executionId || ''),
          contractId: String(req.body?.contractId || ''),
          repository: String(req.body?.repository || ''),
          workflowFile: String(req.body?.workflowFile || ''),
          executionPlatform: req.body?.executionPlatform === 'cloud_build' ? 'cloud_build' : undefined,
          githubRunId: String(req.body?.githubRunId || ''),
          githubRunUrl: typeof req.body?.githubRunUrl === 'string' ? req.body.githubRunUrl : null,
          githubEnvironment: String(req.body?.githubEnvironment || ''),
          ref: String(req.body?.ref || ''),
          refProtected: req.body?.refProtected === true,
          actor: String(req.body?.actor || caller.userId || 'github-actions-worker')
        },
        caller.principal
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/github/runs/:dispatchId/reconcile', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const isWorker = Boolean((req as Request & { csiimeWorkerAuthenticated?: boolean }).csiimeWorkerAuthenticated);
      const workerSecret = getWorkerAuthSecret();
      const result = await getEngine().reconcileGovernedGitHubRun(
        req.params.dispatchId,
        req.body?.evidence ?? req.body,
        caller.userId || (isWorker ? 'github-actions-worker' : 'platform-admin'),
        caller.principal,
        {
          workerAuthSecret: workerSecret || null,
          requireSignature: Boolean(workerSecret) || isWorker
        }
      );
      res.json({ success: result.githubRun.status === 'COMPLETED', ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 9. Capacity Intelligence, Workload Placement & Cloud Run Lifecycle
  // ---------------------------------------------------------------------------
  router.get('/capacity/summary', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const projectId = typeof req.query.projectId === 'string'
        ? req.query.projectId
        : (process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4');
      const summary = await getCapacityEngine().getCapacitySummary(projectId, caller.principal);
      res.json({ success: true, summary });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/capacity/collect', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const snapshot = await getCapacityEngine().collectProviderObservedCapacity(
        {
          projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined,
          region: typeof req.body?.region === 'string' ? req.body.region : undefined,
          serviceTarget: req.body?.serviceTarget,
          activeTenantCount: req.body?.activeTenantCount !== undefined ? Number(req.body.activeTenantCount) : undefined
        },
        caller.principal
      );
      res.status(201).json({ success: true, snapshot });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/capacity/snapshots', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const snapshot = await getCapacityEngine().recordCapacitySnapshot(
        {
          projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined,
          region: typeof req.body?.region === 'string' ? req.body.region : undefined,
          serviceTarget: req.body?.serviceTarget,
          // Priority 8: Untrusted callers default to caller_reported; provider_observed is rejected by the engine
          source: req.body?.source ?? 'caller_reported',
          configuredCapacity: Number(req.body?.configuredCapacity),
          consumedCapacity: Number(req.body?.consumedCapacity),
          reservedCapacity: req.body?.reservedCapacity !== undefined ? Number(req.body.reservedCapacity) : 0,
          predictedPeakCapacity: req.body?.predictedPeakCapacity !== undefined ? Number(req.body.predictedPeakCapacity) : undefined,
          unit: req.body?.unit ?? 'instances',
          activeTenantCount: req.body?.activeTenantCount !== undefined ? Number(req.body.activeTenantCount) : 0,
          metadata: req.body?.metadata ?? {}
        },
        caller.principal
      );
      res.status(201).json({ success: true, snapshot });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/placement/evaluate', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const recommendation = await getCapacityEngine().evaluateSchoolPlacement(
        {
          tenantId: String(req.body?.tenantId || ''),
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined,
          region: typeof req.body?.region === 'string' ? req.body.region : undefined,
          expectedStudents: Number(req.body?.expectedStudents ?? 500),
          expectedConcurrentUsers: Number(req.body?.expectedConcurrentUsers ?? 100),
          isolationRequirement: req.body?.isolationRequirement ?? 'standard',
          customDomainRequested: Boolean(req.body?.customDomainRequested)
        },
        caller.principal
      );
      res.json({ success: true, recommendation });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/placement/assign', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const placement = await getCapacityEngine().assignSchoolPlacement(
        {
          tenantId: String(req.body?.tenantId || ''),
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          placementMode: req.body?.placementMode ?? 'shared_curriculum_flow',
          projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined,
          region: typeof req.body?.region === 'string' ? req.body.region : undefined,
          cloudRunServiceName: String(req.body?.cloudRunServiceName || 'curriculum-flow'),
          cloudRunServiceUrl: typeof req.body?.cloudRunServiceUrl === 'string' ? req.body.cloudRunServiceUrl : null,
          pinnedImageDigest: String(req.body?.pinnedImageDigest || ''),
          activeRevision: typeof req.body?.activeRevision === 'string' ? req.body.activeRevision : null,
          databaseStrategy: req.body?.databaseStrategy ?? 'shared_schema_multitenant',
          storageStrategy: req.body?.storageStrategy ?? 'shared_bucket_partition',
          expectedStudents: Number(req.body?.expectedStudents ?? 500),
          expectedConcurrentUsers: Number(req.body?.expectedConcurrentUsers ?? 100),
          rationale: String(req.body?.rationale || 'Assigned via CS-IIME REST API'),
          requestedBy: caller.userId
        },
        caller.principal
      );
      res.status(201).json({ success: true, placement });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/placement', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const placements = await getEngine().ledger.listWorkloadPlacements(
        {
          tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined,
          projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined
        },
        caller.principal
      );
      res.json({ success: true, placements });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/deployments/plan', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getCapacityEngine().planCloudRunRevisionUpdate(
        {
          placementId: String(req.body?.placementId || ''),
          newImageDigest: String(req.body?.newImageDigest || ''),
          newRevisionName: String(req.body?.newRevisionName || ''),
          canaryPercent: req.body?.canaryPercent !== undefined ? Number(req.body.canaryPercent) : undefined,
          requestedBy: caller.userId
        },
        caller.principal
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/deployments/:placementId/rollback', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getCapacityEngine().planCloudRunTrafficRollback(
        req.params.placementId,
        caller.userId,
        caller.principal
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 10. Tenant-to-Workload Routing & Cost Attribution
  // ---------------------------------------------------------------------------
  router.get('/routing/resolve', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const hostname = String(req.query.hostname || '').trim();
      const tenantId = typeof req.query.tenantId === 'string' && req.query.tenantId.trim()
        ? req.query.tenantId.trim()
        : undefined;
      const result = await getCapacityEngine().resolveTenantRoute(hostname, caller.principal, { tenantId });
      res.status(result.resolved ? 200 : 404).json({ success: result.resolved, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/routing/routes', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const route = await getCapacityEngine().registerTenantWorkloadRoute(
        {
          tenantId: String(req.body?.tenantId || ''),
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          hostname: String(req.body?.hostname || ''),
          routeType: req.body?.routeType === 'custom_school_domain' ? 'custom_school_domain' : 'platform_subdomain',
          placementId: String(req.body?.placementId || ''),
          targetServiceUrl: String(req.body?.targetServiceUrl || ''),
          requestedBy: caller.userId
        },
        caller.principal
      );
      res.status(201).json({ success: true, route });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/routing/routes/:hostname/verify-activate', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      // Priority 7: Never coerce caller booleans; pass raw values so engine rejects caller-asserted booleans
      // and executes independent backend DNS + TLS verification when omitted.
      const route = await getCapacityEngine().verifyAndActivateTenantRoute(
        req.params.hostname,
        {
          requestedBy: caller.userId,
          dnsVerified: req.body?.dnsVerified,
          tlsVerified: req.body?.tlsVerified
        },
        caller.principal
      );
      res.json({ success: true, route });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/costs/summary', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const now = new Date();
      const defaultPeriod = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
      const billingPeriod = typeof req.query.billingPeriod === 'string' ? req.query.billingPeriod : defaultPeriod;
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      const summary = await getCapacityEngine().getCostSummary(billingPeriod, projectId, caller.principal);
      res.json({ success: true, summary });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/costs/ingest-billing', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const now = new Date();
      const defaultPeriod = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
      const billingPeriod = typeof req.body?.billingPeriod === 'string' && req.body.billingPeriod.trim()
        ? req.body.billingPeriod.trim()
        : defaultPeriod;
      const result = await getCapacityEngine().ingestProviderBillingExport(
        {
          billingPeriod,
          projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined
        },
        caller.principal
      );
      res.status(result.configured ? 200 : 503).json({ success: result.configured, ...result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/costs/reconcile', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const record = await getCapacityEngine().recordCostAttribution(
        {
          billingPeriod: String(req.body?.billingPeriod || ''),
          projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined,
          tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : null,
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          applicationInstanceId: typeof req.body?.applicationInstanceId === 'string' ? req.body.applicationInstanceId : null,
          architectureTier: req.body?.architectureTier ?? 'shared_multitenant',
          // Priority 9: Untrusted callers default to manual_adjustment; gcp_billing_export is rejected by the engine
          evidenceSource: req.body?.evidenceSource ?? 'manual_adjustment',
          computeCostNgn: Number(req.body?.computeCostNgn ?? 0),
          databaseCostNgn: Number(req.body?.databaseCostNgn ?? 0),
          storageCostNgn: Number(req.body?.storageCostNgn ?? 0),
          networkCostNgn: Number(req.body?.networkCostNgn ?? 0),
          creditsNgn: req.body?.creditsNgn !== undefined ? Number(req.body.creditsNgn) : 0,
          currency: typeof req.body?.currency === 'string' ? req.body.currency : 'NGN',
          sourceRecordId: typeof req.body?.sourceRecordId === 'string' ? req.body.sourceRecordId : null,
          billingAccountId: typeof req.body?.billingAccountId === 'string' ? req.body.billingAccountId : null,
          serviceDescription: typeof req.body?.serviceDescription === 'string' ? req.body.serviceDescription : null,
          skuDescription: typeof req.body?.skuDescription === 'string' ? req.body.skuDescription : null,
          unallocatedShared: Boolean(req.body?.unallocatedShared),
          monthlyBudgetCapNgn: req.body?.monthlyBudgetCapNgn !== undefined ? Number(req.body.monthlyBudgetCapNgn) : null
        },
        caller.principal
      );
      res.status(201).json({ success: true, record });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/costs/estimate', (req: Request, res: Response) => {
    try {
      const estimate = getCapacityEngine().evaluatePreExecutionCostImpact({
        architectureTier: req.body?.architectureTier ?? 'shared_multitenant',
        expectedStudents: Number(req.body?.expectedStudents ?? 500),
        monthlyBudgetCapNgn: req.body?.monthlyBudgetCapNgn !== undefined ? Number(req.body.monthlyBudgetCapNgn) : null
      });
      res.json({ success: true, estimate });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 11. Priority 1 Concrete Operations, 20-Step Project Provisioning & Readiness
  // ---------------------------------------------------------------------------
  router.get('/readiness', (req: Request, res: Response) => {
    try {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
      const region = typeof req.query.region === 'string' ? req.query.region : undefined;
      const report = getOperationDispatcher().buildExecutionReadinessReport({ projectId, region });
      res.json({ success: true, readiness: report });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/operations/execute', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const record = await getOperationDispatcher().executeOperation(
        {
          operationName: String(req.body?.operationName || ''),
          projectId: String(req.body?.projectId || ''),
          region: typeof req.body?.region === 'string' ? req.body.region : undefined,
          resourceIdentifier: String(req.body?.resourceIdentifier || ''),
          expectedConfiguration: req.body?.expectedConfiguration && typeof req.body.expectedConfiguration === 'object'
            ? req.body.expectedConfiguration
            : {},
          idempotencyKey: String(req.body?.idempotencyKey || ''),
          executionIdentity: String(req.body?.executionIdentity || 'curriculum-infra-provisioner'),
          requestedBy: caller.userId,
          tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : null,
          schoolId: typeof req.body?.schoolId === 'string' ? req.body.schoolId : null,
          authorizationId: typeof req.body?.authorizationId === 'string' ? req.body.authorizationId : null,
          piamApprovalId: typeof req.body?.piamApprovalId === 'string' ? req.body.piamApprovalId : null,
          humanApprover: typeof req.body?.humanApprover === 'string' ? req.body.humanApprover : null,
          organizationOrFolder: typeof req.body?.organizationOrFolder === 'string' ? req.body.organizationOrFolder : null,
          billingConstraint: typeof req.body?.billingConstraint === 'string' ? req.body.billingConstraint : null,
          bootstrapScope: Array.isArray(req.body?.bootstrapScope) ? req.body.bootstrapScope : undefined
        },
        caller.principal
      );
      const httpStatus = record.status === 'VERIFIED' ? 200 : record.status === 'VERIFICATION_PENDING' ? 202 : 422;
      res.status(httpStatus).json({ success: record.status === 'VERIFIED', execution: record });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/operations', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const operations = await getEngine().ledger.listOperationExecutions(
        {
          projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
          parentWorkflowExecutionId: typeof req.query.parentWorkflowExecutionId === 'string' ? req.query.parentWorkflowExecutionId : undefined
        },
        caller.principal
      );
      res.json({ success: true, operations });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/operations/:executionId', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const execution = await getEngine().ledger.getOperationExecution(req.params.executionId, caller.principal);
      if (!execution) {
        res.status(404).json({ success: false, code: 'OPERATION_EXECUTION_NOT_FOUND', error: 'Operation execution not found.' });
        return;
      }
      res.json({ success: true, execution });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/operations/:executionId/verify', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const execution = await getOperationDispatcher().reverifyOperationExecution(req.params.executionId, caller.principal);
      res.json({ success: execution.status === 'VERIFIED', execution });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/projects/provision', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getProjectProvisioningWorkflow().execute(
        {
          ...req.body,
          requestedBy: caller.userId
        },
        caller.principal
      );
      const httpStatus = result.status === 'COMPLETED' ? 201 : result.status === 'VERIFICATION_PENDING' ? 202 : 422;
      res.status(httpStatus).json({ success: result.status === 'COMPLETED', provisioning: result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.post('/projects/provision/:workflowExecutionId/resume', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const result = await getProjectProvisioningWorkflow().resumeProvisioning(
        req.params.workflowExecutionId,
        {
          ...req.body,
          requestedBy: caller.userId
        },
        caller.principal
      );
      const httpStatus = result.status === 'COMPLETED' ? 200 : result.status === 'VERIFICATION_PENDING' ? 202 : 422;
      res.status(httpStatus).json({ success: result.status === 'COMPLETED', provisioning: result });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  router.get('/checkpoints/:workflowExecutionId', async (req: Request, res: Response) => {
    try {
      const caller = resolveCaller(req);
      const checkpoint = await getEngine().ledger.getExecutionCheckpoint(req.params.workflowExecutionId, caller.principal);
      if (!checkpoint) {
        res.status(404).json({ success: false, code: 'OPERATION_EXECUTION_NOT_FOUND', error: 'Execution checkpoint not found.' });
        return;
      }
      res.json({ success: true, checkpoint });
    } catch (err) {
      handleCsIimeError(res, err);
    }
  });

  return router;
}
