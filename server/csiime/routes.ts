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

import { Router, type NextFunction, type Request, type Response } from 'express';
import { PLATFORM_ADMIN_ROLE } from '../authorization/permissions';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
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
  CsIimeExecutionEngine,
  CsIimeExecutionError
} from './executionEngine';
import { CsIimePlanningError } from './executionPlanner';
import {
  CsIimeLedgerError,
  InMemoryCsIimeLedgerStore,
  PostgresCsIimeLedgerRepository
} from './ledgerRepository';
import {
  CsIimeProviderAdapterRegistry,
  DatabaseMigrationCoordinationAdapter,
  ShellScriptExecutionAdapter
} from './providerAdapters';

export interface CreateCsIimeRouterOptions {
  readonly getPool?: () => DatabasePool | undefined;
  readonly authorizationMiddleware?: Pick<AuthorizationMiddleware, 'platformAdministrator'>;
  readonly engine?: CsIimeExecutionEngine;
  readonly scriptEngine?: CfipreScriptExecutionEngine;
  readonly resolveCaller?: (req: Request) => {
    authenticated: boolean;
    userId: string;
    role: string;
    isPlatformAdmin: boolean;
    principal?: VerifiedTenantPrincipal;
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
    err instanceof CsIimeLedgerError ||
    err instanceof ScriptOrchestrationError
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

  const buildEngine = (): CsIimeExecutionEngine => {
    if (options.engine) return options.engine;
    const pool = options.getPool?.();
    const ledger = pool ? new PostgresCsIimeLedgerRepository(pool) : new InMemoryCsIimeLedgerStore();
    const governance = new CsIimeAuthorizationGovernance(ledger);
    const adapters = CsIimeProviderAdapterRegistry.createDefault({
      pool: pool ?? null,
      scriptEngine: sharedScriptEngine
    });
    return new CsIimeExecutionEngine(ledger, governance, adapters);
  };

  // Lazy singleton when using default in-memory ledger (when DB is unconfigured in dev),
  // or per-request Postgres-backed engine when pool is available.
  let fallbackEngine: CsIimeExecutionEngine | null = null;
  const getEngine = (): CsIimeExecutionEngine => {
    if (options.engine) return options.engine;
    if (options.getPool?.()) return buildEngine();
    if (!fallbackEngine) fallbackEngine = buildEngine();
    return fallbackEngine;
  };

  const requirePlatformAdmin = (req: Request, res: Response, next: NextFunction) => {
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

  // Apply platform-administrator middleware if provided, plus fail-closed caller guard
  if (options.authorizationMiddleware) {
    router.use(options.authorizationMiddleware.platformAdministrator);
  }
  router.use(requirePlatformAdmin);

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

  return router;
}
