/**
 * CFIPRE Part 12 — Versioned REST API Router under /api/v1/cfipre/
 *
 * Security & Access Boundaries:
 *  - Every route enforces authenticated context; never trusts browser-supplied tenant/role/approval claims.
 *  - Script execution endpoints (/scripts/*) and migration execution endpoints (/migrations/*)
 *    are strictly restricted to authenticated platform administrators (super_admin) —
 *    ordinary school users receive 403 Forbidden.
 *  - Zero raw secret values or raw database URLs are ever exposed in responses.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import type { DatabasePool } from '../db/postgres';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PLATFORM_ADMIN_ROLE } from '../authorization/permissions';
import {
  CANONICAL_REFACTORING_MANIFEST,
  CFIPRE_15_FEATURE_INVENTORY,
  CFIPRE_APPLICATIONS,
  CFIPRE_APPLICATION_SUITES,
  discoverFeaturesFromNaturalLanguage,
  getCfipre15Feature,
  getCfipreApplication,
  getFeatureCompatibilitySummary,
  getFeatureDependenciesSummary,
  listAllCfipreTemplates,
  resolveCfipreComposition,
  resolveCfipreFeatureIdentifier,
  validateCfipreTemplateBinding
} from './canonical15FeatureManifest';
import {
  CfipreProvisioningEngine,
  CfipreProvisioningError,
  verifyCfHrArchitecturalBoundaries
} from './provisioningEngine';
import {
  MigrationOrchestrationError,
  resolveMigrationDatabaseTarget
} from './migrationOrchestrationService';
import { ScriptOrchestrationError } from './scriptExecutionRegistry';

export interface CreateCfipreRouterOptions {
  readonly getPool?: () => DatabasePool | undefined;
  readonly authorizationMiddleware?: AuthorizationMiddleware;
  readonly engine?: CfipreProvisioningEngine;
  /** Optional custom platform-admin check for unit/integration testing */
  readonly resolveCaller?: (req: Request) => {
    authenticated: boolean;
    userId: string;
    role: string;
    tenantId?: string | null;
    isPlatformAdmin: boolean;
  };
}

function defaultResolveCaller(req: Request) {
  const user = (req as Request & {
    user?: { id?: string; userId?: string; role?: string; tenantId?: string };
    tenantPrincipal?: { userId?: string; role?: string; tenantId?: string };
    authPrincipal?: { userId?: string; role?: string; tenantId?: string };
  });
  const principal = user.tenantPrincipal || user.authPrincipal || user.user;
  const role = String(principal?.role || '');
  const userId = String(principal?.userId || (principal as { id?: string } | undefined)?.id || '');
  const authenticated = Boolean(userId);
  return {
    authenticated,
    userId,
    role,
    tenantId: principal?.tenantId ?? null,
    isPlatformAdmin: authenticated && role === PLATFORM_ADMIN_ROLE
  };
}

export function createCfipreRouter(options: CreateCfipreRouterOptions = {}): Router {
  const router = Router();
  const engine = options.engine ?? new CfipreProvisioningEngine();
  const resolveCaller = options.resolveCaller ?? defaultResolveCaller;

  const requireAuthenticated = (req: Request, res: Response, next: NextFunction) => {
    const caller = resolveCaller(req);
    if (!caller.authenticated) {
      res.status(401).json({ error: 'Authentication required for CFIPRE API.', code: 'UNAUTHENTICATED' });
      return;
    }
    next();
  };

  const requirePlatformAdmin = (req: Request, res: Response, next: NextFunction) => {
    const caller = resolveCaller(req);
    if (!caller.authenticated) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }
    if (!caller.isPlatformAdmin) {
      res.status(403).json({
        error: 'Platform administrator authorization is strictly required for script and migration operations.',
        code: 'PLATFORM_ADMIN_REQUIRED'
      });
      return;
    }
    next();
  };

  const handleError = (res: Response, err: unknown) => {
    if (
      err instanceof CfipreProvisioningError ||
      err instanceof ScriptOrchestrationError ||
      err instanceof MigrationOrchestrationError
    ) {
      res.status(err.httpStatus).json({
        error: err.message,
        code: err.code,
        ...('details' in err && err.details ? { details: err.details } : {})
      });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Internal CFIPRE error.',
      code: 'CFIPRE_INTERNAL_ERROR'
    });
  };

  // ==========================================================================
  // APPLICATION DISCOVERY
  // ==========================================================================

  router.get('/applications', requireAuthenticated, (_req, res) => {
    res.json({
      applications: CFIPRE_APPLICATIONS,
      applicationSuites: CFIPRE_APPLICATION_SUITES,
      count: CFIPRE_APPLICATIONS.length
    });
  });

  router.get('/applications/:applicationId', requireAuthenticated, (req, res) => {
    const app = getCfipreApplication(req.params.applicationId);
    if (!app) {
      res.status(404).json({ error: `Application '${req.params.applicationId}' not found.`, code: 'APPLICATION_NOT_FOUND' });
      return;
    }
    res.json({ application: app });
  });

  router.get('/applications/:applicationId/templates', requireAuthenticated, (req, res) => {
    const app = getCfipreApplication(req.params.applicationId);
    if (!app) {
      res.status(404).json({ error: `Application '${req.params.applicationId}' not found.`, code: 'APPLICATION_NOT_FOUND' });
      return;
    }
    const templates = listAllCfipreTemplates().filter(t => t.applicationId === app.applicationId);
    res.json({ applicationId: app.applicationId, templates });
  });

  // ==========================================================================
  // FEATURE DISCOVERY (F0 + 15-Feature Business Inventory + Refactoring Map)
  // ==========================================================================

  router.get('/features', requireAuthenticated, (_req, res) => {
    res.json({
      foundation: getCfipre15Feature('school_instance_iam'),
      features: CFIPRE_15_FEATURE_INVENTORY,
      refactoringManifest: CANONICAL_REFACTORING_MANIFEST,
      cfHrBoundaries: verifyCfHrArchitecturalBoundaries()
    });
  });

  router.get('/features/:featureId', requireAuthenticated, (req, res) => {
    const resolved = resolveCfipreFeatureIdentifier(req.params.featureId);
    if (!resolved.recognized || !resolved.canonicalFeatureId) {
      res.status(404).json({ error: `Feature '${req.params.featureId}' not found.`, code: 'FEATURE_NOT_FOUND' });
      return;
    }
    const feature = getCfipre15Feature(resolved.canonicalFeatureId);
    res.json({ feature, resolution: resolved });
  });

  router.get('/features/:featureId/dependencies', requireAuthenticated, (req, res) => {
    const summary = getFeatureDependenciesSummary(req.params.featureId);
    if (!summary) {
      res.status(404).json({ error: `Feature '${req.params.featureId}' not found.`, code: 'FEATURE_NOT_FOUND' });
      return;
    }
    res.json(summary);
  });

  router.get('/features/:featureId/compatibility', requireAuthenticated, (req, res) => {
    const summary = getFeatureCompatibilitySummary(req.params.featureId);
    if (!summary) {
      res.status(404).json({ error: `Feature '${req.params.featureId}' not found.`, code: 'FEATURE_NOT_FOUND' });
      return;
    }
    res.json(summary);
  });

  router.post('/features/discover', requireAuthenticated, (req, res) => {
    const query = typeof req.body?.query === 'string' ? req.body.query : '';
    if (!query.trim()) {
      res.status(400).json({ error: 'query string is required.', code: 'INVALID_DISCOVERY_QUERY' });
      return;
    }
    const discovery = discoverFeaturesFromNaturalLanguage({
      query,
      preferredApplicationId: req.body?.preferredApplicationId
    });
    res.json(discovery);
  });

  // ==========================================================================
  // COMPOSITION
  // ==========================================================================

  router.post('/compositions/resolve', requireAuthenticated, (req, res) => {
    const composition = resolveCfipreComposition(req.body || {});
    res.status(composition.valid ? 200 : 422).json({ composition });
  });

  router.post('/compositions/validate', requireAuthenticated, (req, res) => {
    const composition = resolveCfipreComposition(req.body || {});
    res.status(composition.valid ? 200 : 422).json({
      valid: composition.valid,
      errors: composition.errors,
      warnings: composition.warnings,
      conflicts: composition.conflicts,
      circularDependencies: composition.circularDependencies
    });
  });

  router.post('/compositions/compatibility-check', requireAuthenticated, (req, res) => {
    const composition = resolveCfipreComposition(req.body || {});
    res.status(composition.conflicts.length === 0 && composition.circularDependencies.length === 0 ? 200 : 422).json({
      compatible: composition.conflicts.length === 0 && composition.circularDependencies.length === 0 && composition.errors.length === 0,
      conflicts: composition.conflicts,
      circularDependencies: composition.circularDependencies,
      errors: composition.errors
    });
  });

  // ==========================================================================
  // TEMPLATES
  // ==========================================================================

  router.get('/templates', requireAuthenticated, (_req, res) => {
    res.json({ templates: listAllCfipreTemplates() });
  });

  router.post('/templates/resolve', requireAuthenticated, (req, res) => {
    const composition = resolveCfipreComposition(req.body || {});
    res.status(composition.valid ? 200 : 422).json({
      valid: composition.valid,
      templates: composition.resolvedTemplates,
      errors: composition.errors
    });
  });

  router.post('/templates/validate', requireAuthenticated, (req, res) => {
    const templateIds: string[] = Array.isArray(req.body?.templateIds)
      ? req.body.templateIds.filter((t: unknown): t is string => typeof t === 'string')
      : typeof req.body?.templateId === 'string'
        ? [req.body.templateId]
        : [];
    if (templateIds.length === 0) {
      res.status(400).json({ error: 'templateId or templateIds is required.', code: 'INVALID_TEMPLATE_REQUEST' });
      return;
    }
    const results = templateIds.map(id => validateCfipreTemplateBinding(id));
    const allValid = results.every(r => r.valid);
    res.status(allValid ? 200 : 422).json({ valid: allValid, results });
  });

  // ==========================================================================
  // READINESS
  // ==========================================================================

  router.post('/readiness/evaluate', requireAuthenticated, async (req, res) => {
    try {
      const assessment = await engine.evaluateReadiness(req.body || {});
      res.status(assessment.provisionable ? 200 : 422).json({ assessment });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/readiness/assessments/:assessmentId', requireAuthenticated, (req, res) => {
    const assessment = engine.getAssessment(req.params.assessmentId);
    if (!assessment) {
      res.status(404).json({ error: `Assessment '${req.params.assessmentId}' not found.`, code: 'ASSESSMENT_NOT_FOUND' });
      return;
    }
    res.json({ assessment });
  });

  router.get('/readiness/blockers', requireAuthenticated, (_req, res) => {
    res.json({ blockers: engine.listAllBlockers() });
  });

  router.get('/readiness/evidence/:assessmentId', requireAuthenticated, (req, res) => {
    const assessment = engine.getAssessment(req.params.assessmentId);
    if (!assessment) {
      res.status(404).json({ error: `Assessment '${req.params.assessmentId}' not found.`, code: 'ASSESSMENT_NOT_FOUND' });
      return;
    }
    res.json({
      assessmentId: assessment.assessmentId,
      evaluatedAt: assessment.evaluatedAt,
      evidence: assessment.evidence,
      evidenceHashes: assessment.evidenceHashes
    });
  });

  // ==========================================================================
  // PROVISIONING REQUESTS, IMMUTABLE CONTRACTS & RUNS
  // ==========================================================================

  router.post('/provisioning/requests', requireAuthenticated, async (req, res) => {
    try {
      const caller = resolveCaller(req);
      const body = req.body || {};
      // Never trust browser-supplied tenantId for non-platform callers
      const tenantId = caller.isPlatformAdmin ? String(body.tenantId || '') : String(caller.tenantId || '');
      const stored = await engine.createProvisioningRequest({
        ...body,
        tenantId,
        requestedBy: caller.userId
      });
      res.status(201).json({ request: stored });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/provisioning/requests/:requestId', requireAuthenticated, (req, res) => {
    const caller = resolveCaller(req);
    const stored = engine.getRequest(req.params.requestId);
    if (!stored) {
      res.status(404).json({ error: `Provisioning request '${req.params.requestId}' not found.`, code: 'REQUEST_NOT_FOUND' });
      return;
    }
    if (!caller.isPlatformAdmin && stored.input.tenantId !== caller.tenantId) {
      res.status(403).json({ error: 'Cross-tenant provisioning request access denied.', code: 'FORBIDDEN' });
      return;
    }
    res.json({ request: stored });
  });

  router.post('/provisioning/requests/:requestId/plan', requireAuthenticated, async (req, res) => {
    try {
      const contract = await engine.generateProvisioningContract(req.params.requestId, req.body || undefined);
      res.status(201).json({ contract });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/provisioning/requests/:requestId/plan', requireAuthenticated, (req, res) => {
    const stored = engine.getRequest(req.params.requestId);
    if (!stored || stored.contractVersions.length === 0) {
      res.status(404).json({ error: `No plan/contract found for request '${req.params.requestId}'.`, code: 'CONTRACT_NOT_FOUND' });
      return;
    }
    res.json({
      latestContract: stored.contractVersions[stored.contractVersions.length - 1],
      contractVersions: stored.contractVersions
    });
  });

  router.post('/provisioning/requests/:requestId/submit', requireAuthenticated, async (req, res) => {
    try {
      const run = await engine.submitProvisioningExecution(req.params.requestId, {
        contractVersion: req.body?.contractVersion,
        piamApprovalId: req.body?.piamApprovalId ?? null,
        evidenceBundle: req.body?.evidenceBundle || {}
      });
      res.status(run.active ? 200 : 422).json({ run });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/provisioning/runs/:runId', requireAuthenticated, (req, res) => {
    const run = engine.getRun(req.params.runId);
    if (!run) {
      res.status(404).json({ error: `Provisioning run '${req.params.runId}' not found.`, code: 'RUN_NOT_FOUND' });
      return;
    }
    res.json({ run });
  });

  router.post('/provisioning/runs/:runId/reconcile', requireAuthenticated, (req, res) => {
    try {
      const run = engine.reconcileRun(req.params.runId, req.body?.evidenceBundle || {});
      res.status(run.active ? 200 : 422).json({ run });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // CONTROLLED SHELL SCRIPTS (STRICTLY PLATFORM ADMIN ONLY!)
  // ==========================================================================

  router.get('/scripts', requirePlatformAdmin, (_req, res) => {
    res.json({ scripts: engine.scriptEngine.listScripts() });
  });

  router.get('/scripts/executions/:executionId', requirePlatformAdmin, (req, res) => {
    const execution = engine.scriptEngine.getExecution(req.params.executionId);
    if (!execution) {
      res.status(404).json({ error: `Script execution '${req.params.executionId}' not found.`, code: 'EXECUTION_NOT_FOUND' });
      return;
    }
    res.json({ execution });
  });

  router.post('/scripts/executions/:executionId/reconcile', requirePlatformAdmin, async (req, res) => {
    try {
      const verified = Boolean(req.body?.verified);
      const summary = typeof req.body?.summary === 'string' ? req.body.summary : 'Operator reconciliation completed.';
      const execution = await engine.scriptEngine.reconcileExecution(req.params.executionId, async () => ({
        verified,
        verifierId: 'platform_admin_reconciler',
        checkedAt: new Date().toISOString(),
        checks: [{ check: 'reconciled_state', passed: verified, detail: summary }],
        summary
      }));
      res.json({ execution });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/scripts/:scriptId', requirePlatformAdmin, (req, res) => {
    const script = engine.scriptEngine.getScript(req.params.scriptId);
    if (!script) {
      res.status(404).json({ error: `Script '${req.params.scriptId}' is not registered.`, code: 'SCRIPT_NOT_REGISTERED' });
      return;
    }
    res.json({ script });
  });

  router.post('/scripts/:scriptId/validate', requirePlatformAdmin, (req, res) => {
    try {
      const validated = engine.scriptEngine.validateScriptExecution({
        scriptId: req.params.scriptId,
        args: Array.isArray(req.body?.args) ? req.body.args : [],
        dryRun: Boolean(req.body?.dryRun),
        executionIdentity: String(req.body?.executionIdentity || ''),
        environment: req.body?.environment || 'staging',
        idempotencyKey: String(req.body?.idempotencyKey || 'validate-only'),
        contractHash: req.body?.contractHash,
        piamApprovalId: req.body?.piamApprovalId
      });
      res.json({
        valid: true,
        scriptId: validated.script.scriptId,
        version: validated.script.version,
        checksum: validated.script.sha256Checksum,
        validatedArgs: validated.validatedArgs,
        requiresPiam: validated.requiresPiam
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/scripts/:scriptId/plan', requirePlatformAdmin, (req, res) => {
    try {
      const plan = engine.scriptEngine.planScriptExecution({
        scriptId: req.params.scriptId,
        args: Array.isArray(req.body?.args) ? req.body.args : [],
        dryRun: Boolean(req.body?.dryRun),
        executionIdentity: String(req.body?.executionIdentity || ''),
        environment: req.body?.environment || 'staging',
        idempotencyKey: String(req.body?.idempotencyKey || 'plan-only'),
        contractHash: req.body?.contractHash,
        piamApprovalId: req.body?.piamApprovalId
      });
      res.json({ plan });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/scripts/:scriptId/execute', requirePlatformAdmin, async (req, res) => {
    try {
      const execution = await engine.scriptEngine.executeScript({
        scriptId: req.params.scriptId,
        args: Array.isArray(req.body?.args) ? req.body.args : [],
        dryRun: Boolean(req.body?.dryRun),
        executionIdentity: String(req.body?.executionIdentity || ''),
        environment: req.body?.environment || 'staging',
        idempotencyKey: String(req.body?.idempotencyKey || ''),
        contractId: req.body?.contractId,
        contractHash: req.body?.contractHash,
        piamApprovalId: req.body?.piamApprovalId,
        timeoutMs: typeof req.body?.timeoutMs === 'number' ? req.body.timeoutMs : undefined
      });
      res.status(execution.state === 'SUCCEEDED' ? 200 : 422).json({ execution });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // DATABASE MIGRATIONS (STRICTLY PLATFORM ADMIN / APPROVED MIGRATION WORKER!)
  // ==========================================================================

  router.get('/migrations/status', requirePlatformAdmin, async (_req, res) => {
    try {
      const pool = options.getPool?.();
      const status = await engine.migrationService.inspectStatus(pool);
      res.json(status);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/migrations/plan', requirePlatformAdmin, async (req, res) => {
    try {
      const pool = options.getPool?.();
      const requestedFeatures = Array.isArray(req.body?.features) ? req.body.features : [];
      const plan = await engine.migrationService.createMigrationPlan({
        requestedFeatures,
        pool,
        approvedContractTargetIdentifier: req.body?.approvedContractTargetIdentifier ?? null
      });
      res.status(plan.valid ? 200 : 422).json({ plan });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/migrations/validate', requirePlatformAdmin, async (req, res) => {
    try {
      const target = resolveMigrationDatabaseTarget(
        process.env,
        req.body?.approvedContractTargetIdentifier ?? null
      );
      const migrations = await engine.migrationService.discoverAllMigrations();
      res.status(target.resolved ? 200 : 422).json({
        valid: target.resolved,
        sourceEnvVar: target.sourceEnvVar,
        targetIdentifier: target.targetIdentifier,
        contractTargetMatched: target.contractTargetMatched,
        discoveredCount: migrations.length,
        ...(target.error ? { error: target.error } : {})
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/migrations/dry-run', requirePlatformAdmin, async (req, res) => {
    try {
      const pool = options.getPool?.();
      if (!pool) {
        const plan = await engine.migrationService.createMigrationPlan({
          requestedFeatures: Array.isArray(req.body?.features) ? req.body.features : [],
          approvedContractTargetIdentifier: req.body?.approvedContractTargetIdentifier ?? null
        });
        res.json({
          dryRun: true,
          liveDatabaseConnected: false,
          mutationsPerformed: false,
          plan
        });
        return;
      }
      const execution = await engine.migrationService.executeMigrations({
        pool,
        requestedFeatures: Array.isArray(req.body?.features) ? req.body.features : [],
        executionIdentity: String(req.body?.executionIdentity || 'curriculum-migration-worker'),
        idempotencyKey: String(req.body?.idempotencyKey || `dryrun_${Date.now()}`),
        dryRun: true,
        contractId: req.body?.contractId ?? null,
        approvedContractTargetIdentifier: req.body?.approvedContractTargetIdentifier ?? null
      });
      res.json({ execution });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/migrations/execute', requirePlatformAdmin, async (req, res) => {
    try {
      const pool = options.getPool?.();
      if (!pool) {
        res.status(503).json({
          error: 'Database pool is not configured; cannot execute live SQL migrations.',
          code: 'DATABASE_UNAVAILABLE'
        });
        return;
      }
      const execution = await engine.migrationService.executeMigrations({
        pool,
        requestedFeatures: Array.isArray(req.body?.features) ? req.body.features : [],
        executionIdentity: String(req.body?.executionIdentity || ''),
        idempotencyKey: String(req.body?.idempotencyKey || ''),
        dryRun: false,
        contractId: req.body?.contractId ?? null,
        approvedContractTargetIdentifier: req.body?.approvedContractTargetIdentifier ?? null
      });
      res.json({ execution });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/migrations/executions/:executionId', requirePlatformAdmin, (req, res) => {
    const execution = engine.migrationService.getExecution(req.params.executionId);
    if (!execution) {
      res.status(404).json({ error: `Migration execution '${req.params.executionId}' not found.`, code: 'MIGRATION_EXECUTION_NOT_FOUND' });
      return;
    }
    res.json({ execution });
  });

  router.post('/migrations/executions/:executionId/reconcile', requirePlatformAdmin, async (req, res) => {
    try {
      const pool = options.getPool?.();
      if (!pool) {
        res.status(503).json({
          error: 'Database pool is not configured; cannot reconcile live SQL migrations.',
          code: 'DATABASE_UNAVAILABLE'
        });
        return;
      }
      const execution = await engine.migrationService.reconcileMigrationExecution(req.params.executionId, pool);
      res.json({ execution });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
