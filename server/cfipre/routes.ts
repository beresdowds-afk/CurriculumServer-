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
import { DurableEngineStateRepository } from '../db/durableEngineStateRepository';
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
import type { SchoolIntelligenceLayerService } from '../sil/silService';
import {
  runCfipreCompositionDryRun,
  runCfipreConfigurationPreviewDryRun,
  runCfipreDependencyResolutionDryRun,
  runCfipreFeatureReadinessDryRun,
  runCfipreMigrationPlanDryRun,
  runCfipreProvisioningPlanDryRun
} from './readinessAndConfigService';
import { generateF0ToF15MigrationCoverageReport } from './canonicalMigrationRegistry';
import { generateApiCapabilityCoverageReport } from './apiCapabilityVerifier';
import { verifyAllSharedServicesReadiness } from './sharedServiceReadinessVerifier';
import { evaluateFiveSuiteReadiness } from '../features/fiveSuiteReadinessEvaluator';

export interface CreateCfipreRouterOptions {
  readonly getPool?: () => DatabasePool | undefined;
  readonly requireDurablePersistence?: boolean;
  readonly authorizationMiddleware?: AuthorizationMiddleware;
  readonly engine?: CfipreProvisioningEngine;
  readonly silService?: SchoolIntelligenceLayerService;
  readonly verifyTenantToken?: (token: string) => {
    userId: string;
    role: string;
    tenantId: string;
  } | null;
  readonly resolvePlatformSessionCookie?: (cookieHeader?: string) => Promise<{
    adminId: string;
    roles: readonly string[];
  } | null> | {
    adminId: string;
    roles: readonly string[];
  } | null;
  /** Optional custom platform-admin check for unit/integration testing */
  readonly resolveCaller?: (req: Request) => {
    authenticated: boolean;
    userId: string;
    role: string;
    tenantId?: string | null;
    isPlatformAdmin: boolean;
  } | Promise<{
    authenticated: boolean;
    userId: string;
    role: string;
    tenantId?: string | null;
    isPlatformAdmin: boolean;
  }>;
}

function createDefaultCfipreCallerResolver(
  options: Pick<CreateCfipreRouterOptions, 'verifyTenantToken' | 'resolvePlatformSessionCookie'>
) {
  return async (req: Request) => {
    const user = req as Request & {
      user?: { id?: string; userId?: string; role?: string; tenantId?: string };
      tenantPrincipal?: { userId?: string; role?: string; tenantId?: string };
      authPrincipal?: { userId?: string; role?: string; tenantId?: string };
    };
    const principal = user.tenantPrincipal || user.authPrincipal || user.user;
    const role = String(principal?.role || '');
    const userId = String(principal?.userId || (principal as { id?: string } | undefined)?.id || '');
    if (userId) {
      return {
        authenticated: true,
        userId,
        role,
        tenantId: principal?.tenantId ?? null,
        isPlatformAdmin: role === PLATFORM_ADMIN_ROLE
      };
    }

    if (options.resolvePlatformSessionCookie && req.headers.cookie) {
      try {
        const session = await options.resolvePlatformSessionCookie(req.headers.cookie);
        if (session?.adminId) {
          const isPlatformAdmin = session.roles.includes(PLATFORM_ADMIN_ROLE);
          return {
            authenticated: true,
            userId: session.adminId,
            role: isPlatformAdmin ? PLATFORM_ADMIN_ROLE : session.roles[0] || 'platform_operator',
            tenantId: 'platform-control-plane',
            isPlatformAdmin
          };
        }
      } catch {
        // Fall through to bearer token check
      }
    }

    const authHeader = String(req.headers.authorization || '').trim();
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (bearer && options.verifyTenantToken) {
      try {
        const verified = options.verifyTenantToken(bearer);
        if (verified?.userId) {
          return {
            authenticated: true,
            userId: verified.userId,
            role: verified.role,
            tenantId: verified.tenantId,
            isPlatformAdmin: verified.role === PLATFORM_ADMIN_ROLE
          };
        }
      } catch {
        // Invalid token falls through to unauthenticated
      }
    }

    return {
      authenticated: false,
      userId: '',
      role: '',
      tenantId: null,
      isPlatformAdmin: false
    };
  };
}

export function createCfipreRouter(options: CreateCfipreRouterOptions = {}): Router {
  const router = Router();
  const engine = options.engine ?? new CfipreProvisioningEngine();
  const resolveCaller =
    options.resolveCaller ??
    createDefaultCfipreCallerResolver({
      verifyTenantToken: options.verifyTenantToken,
      resolvePlatformSessionCookie: options.resolvePlatformSessionCookie
    });

  const requireAuthenticated = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await resolveCaller(req);
      if (!caller.authenticated) {
        res.status(401).json({ error: 'Authentication required for CFIPRE API.', code: 'UNAUTHENTICATED' });
        return;
      }
      next();
    } catch {
      res.status(401).json({ error: 'Authentication verification failed.', code: 'UNAUTHENTICATED' });
    }
  };

  const requirePlatformAdmin = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await resolveCaller(req);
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
    } catch {
      res.status(401).json({ error: 'Authentication verification failed.', code: 'UNAUTHENTICATED' });
    }
  };

  const requireDurableCfipreStore = (_req: Request, res: Response, next: NextFunction) => {
    if (options.requireDurablePersistence && !options.getPool?.()) {
      res.status(503).json({
        error: 'PostgreSQL durable persistence is unavailable for stateful CFIPRE provisioning operations.',
        code: 'DATABASE_UNAVAILABLE'
      });
      return;
    }
    next();
  };

  const persistCfipreRecord = async (
    stateKey: string,
    payload: unknown,
    tenantScope: string,
    actor: string
  ): Promise<void> => {
    const pool = options.getPool?.();
    if (!pool) return;
    const repo = new DurableEngineStateRepository(pool);
    await repo.upsertSnapshot('cfipre_provisioning', stateKey, payload, {
      tenantScope: tenantScope || 'control_plane',
      actor
    });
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

  router.post('/readiness/evaluate', requireAuthenticated, requireDurableCfipreStore, async (req, res) => {
    try {
      const caller = await resolveCaller(req);
      const assessment = await engine.evaluateReadiness(req.body || {});
      await persistCfipreRecord(
        `assessment:${assessment.assessmentId}`,
        assessment,
        caller.tenantId || 'control_plane',
        caller.userId || 'cfipre'
      );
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
  // STRICTLY NON-PERSISTING, SIDE-EFFECT-FREE DRY-RUN & COVERAGE ENDPOINTS
  // Guaranteed: ZERO persistCfipreRecord(), ZERO engine memory mutations,
  // ZERO DB/migration/cloud/email/payment side effects.
  // ==========================================================================

  router.post('/readiness/dry-run', requireAuthenticated, async (req, res) => {
    try {
      const body = req.body || {};
      const request = body.composition ?? body;
      const options = body.options ?? {};
      const assessment = await runCfipreFeatureReadinessDryRun(request, options);
      res.status(assessment.provisionable ? 200 : 422).json({
        executionMode: 'dry_run',
        sideEffects: false,
        persisted: false,
        assessment
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/compositions/dry-run', requireAuthenticated, (req, res) => {
    const result = runCfipreCompositionDryRun(req.body || {});
    res.status(result.composition.valid ? 200 : 422).json(result);
  });

  router.post('/dependencies/dry-run', requireAuthenticated, (req, res) => {
    const result = runCfipreDependencyResolutionDryRun(req.body || {});
    res.status(result.valid ? 200 : 422).json(result);
  });

  router.post('/migrations/plan/dry-run', requireAuthenticated, (req, res) => {
    const body = req.body || {};
    const result = runCfipreMigrationPlanDryRun({
      request: body.composition ?? body,
      standaloneSchoolDatabaseOnly: body.standaloneSchoolDatabaseOnly !== false
    });
    res.status(result.valid ? 200 : 422).json(result);
  });

  router.post('/configurations/preview/dry-run', requireAuthenticated, (req, res) => {
    const body = req.body || {};
    const result = runCfipreConfigurationPreviewDryRun({
      tenantId: String(body.tenantId || 'dry-run-tenant'),
      schoolId: String(body.schoolId || 'dry-run-school'),
      applicationInstanceId: String(body.applicationInstanceId || 'dry-run-instance'),
      region: String(body.region || 'europe-west1'),
      projectId: String(body.projectId || 'curriculum-platform-dry-run'),
      request: body.composition ?? body
    });
    res.status(result.valid ? 200 : 422).json(result);
  });

  router.post('/provisioning/plan/dry-run', requireAuthenticated, async (req, res) => {
    try {
      const body = req.body || {};
      const result = await runCfipreProvisioningPlanDryRun({
        tenantId: String(body.tenantId || 'dry-run-tenant'),
        schoolId: String(body.schoolId || 'dry-run-school'),
        applicationInstanceId: String(body.applicationInstanceId || 'dry-run-instance'),
        region: String(body.region || 'europe-west1'),
        projectId: String(body.projectId || 'curriculum-platform-dry-run'),
        request: body.composition ?? body,
        options: body.options
      });
      res.status(result.provisionable ? 200 : 422).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/readiness/suites', requireAuthenticated, async (_req, res) => {
    try {
      const report = await evaluateFiveSuiteReadiness();
      res.json(report);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/readiness/suites/evaluate', requireAuthenticated, async (req, res) => {
    try {
      const report = await evaluateFiveSuiteReadiness(req.body || {});
      res.status(report.technicallyReady ? 200 : 422).json(report);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/shared-services/readiness', requireAuthenticated, (_req, res) => {
    const services = verifyAllSharedServicesReadiness();
    res.json({
      executionMode: 'dry_run',
      sideEffects: false,
      persisted: false,
      secretExposurePrevented: true,
      evaluatedAt: new Date().toISOString(),
      services
    });
  });

  router.get('/coverage/migrations', requireAuthenticated, (_req, res) => {
    const report = generateF0ToF15MigrationCoverageReport();
    res.json({
      executionMode: 'dry_run',
      sideEffects: false,
      persisted: false,
      report
    });
  });

  router.get('/coverage/apis', requireAuthenticated, (_req, res) => {
    const report = generateApiCapabilityCoverageReport();
    res.json({
      executionMode: 'dry_run',
      sideEffects: false,
      persisted: false,
      report
    });
  });

  // ==========================================================================
  // SCHOOL INTELLIGENCE LAYER (SIL) READINESS VERIFICATION
  // ==========================================================================

  router.get('/sil/readiness/:tenantId', requireAuthenticated, async (req, res) => {
    try {
      const caller = await resolveCaller(req);
      const targetTenantId = String(req.params.tenantId || '').trim();
      if (!caller.isPlatformAdmin && targetTenantId.toLowerCase() !== String(caller.tenantId || '').toLowerCase()) {
        res.status(403).json({ error: 'Cross-tenant SIL readiness access denied.', code: 'FORBIDDEN' });
        return;
      }
      if (!options.silService) {
        res.status(503).json({
          error: 'School Intelligence Layer verification service is not mounted.',
          code: 'SIL_SERVICE_UNAVAILABLE'
        });
        return;
      }
      const applicationInstanceId =
        typeof req.query.applicationInstanceId === 'string' && req.query.applicationInstanceId.trim()
          ? req.query.applicationInstanceId.trim()
          : targetTenantId;
      const existingCfg = await options.silService.getStore().getConfig(targetTenantId, applicationInstanceId);
      const schoolId =
        typeof req.query.schoolId === 'string' && req.query.schoolId.trim()
          ? req.query.schoolId.trim()
          : existingCfg?.schoolId || targetTenantId;
      const readiness = await options.silService.verifySchoolSilReadiness({
        tenantId: targetTenantId,
        schoolId,
        applicationInstanceId,
        actorUserId: caller.userId,
        actorRole: caller.role
      });
      res.status(readiness.acceptedByPolicy ? 200 : 422).json({ readiness });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sil/readiness/verify', requireAuthenticated, async (req, res) => {
    try {
      const caller = await resolveCaller(req);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const targetTenantId =
        caller.isPlatformAdmin && typeof body.tenantId === 'string' && body.tenantId.trim()
          ? body.tenantId.trim()
          : String(caller.tenantId || '');
      if (!targetTenantId) {
        res.status(400).json({ error: 'tenantId is required.', code: 'INVALID_REQUEST' });
        return;
      }
      if (!caller.isPlatformAdmin && targetTenantId.toLowerCase() !== String(caller.tenantId || '').toLowerCase()) {
        res.status(403).json({ error: 'Cross-tenant SIL readiness verification denied.', code: 'FORBIDDEN' });
        return;
      }
      if (!options.silService) {
        res.status(503).json({
          error: 'School Intelligence Layer verification service is not mounted.',
          code: 'SIL_SERVICE_UNAVAILABLE'
        });
        return;
      }
      const applicationInstanceId =
        typeof body.applicationInstanceId === 'string' && body.applicationInstanceId.trim()
          ? body.applicationInstanceId.trim()
          : targetTenantId;
      const existingCfg = await options.silService.getStore().getConfig(targetTenantId, applicationInstanceId);
      const schoolId =
        typeof body.schoolId === 'string' && body.schoolId.trim()
          ? body.schoolId.trim()
          : existingCfg?.schoolId || targetTenantId;
      const readiness = await options.silService.verifySchoolSilReadiness({
        tenantId: targetTenantId,
        schoolId,
        applicationInstanceId,
        actorUserId: caller.userId,
        actorRole: caller.role,
        allowDegradedByPolicy: caller.isPlatformAdmin ? body.allowDegradedByPolicy === true : false
      });
      res.status(readiness.acceptedByPolicy ? 200 : 422).json({ readiness });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // PROVISIONING REQUESTS, IMMUTABLE CONTRACTS & RUNS
  // ==========================================================================

  router.post('/provisioning/requests', requireAuthenticated, requireDurableCfipreStore, async (req, res) => {
    try {
      const caller = await resolveCaller(req);
      const body = req.body || {};
      // Never trust browser-supplied tenantId for non-platform callers
      const tenantId = caller.isPlatformAdmin ? String(body.tenantId || '') : String(caller.tenantId || '');
      const stored = await engine.createProvisioningRequest({
        ...body,
        tenantId,
        requestedBy: caller.userId
      });
      await persistCfipreRecord(`request:${stored.requestId}`, stored, tenantId || 'control_plane', caller.userId);
      res.status(201).json({ request: stored });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/provisioning/requests/:requestId', requireAuthenticated, requireDurableCfipreStore, async (req, res) => {
    const caller = await resolveCaller(req);
    let stored = engine.getRequest(req.params.requestId);
    if (!stored && options.getPool?.()) {
      const repo = new DurableEngineStateRepository(options.getPool()!);
      const record = await repo.readState<Parameters<CfipreProvisioningEngine['hydrateRequest']>[0]>(
        'cfipre_provisioning',
        `request:${req.params.requestId}`,
        { tenantScope: caller.tenantId || 'control_plane' }
      );
      if (record?.payload) {
        engine.hydrateRequest(record.payload);
        stored = engine.getRequest(req.params.requestId);
      }
    }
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

  router.post('/provisioning/requests/:requestId/plan', requireAuthenticated, requireDurableCfipreStore, async (req, res) => {
    try {
      const caller = await resolveCaller(req);
      const contract = await engine.generateProvisioningContract(req.params.requestId, req.body || undefined);
      const stored = engine.getRequest(req.params.requestId);
      if (stored) {
        await persistCfipreRecord(`request:${stored.requestId}`, stored, stored.input.tenantId || 'control_plane', caller.userId);
      }
      res.status(201).json({ contract });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/provisioning/requests/:requestId/plan', requireAuthenticated, requireDurableCfipreStore, async (req, res) => {
    const caller = await resolveCaller(req);
    const stored = engine.getRequest(req.params.requestId);
    if (!stored || stored.contractVersions.length === 0) {
      res.status(404).json({ error: `No plan/contract found for request '${req.params.requestId}'.`, code: 'CONTRACT_NOT_FOUND' });
      return;
    }
    if (!caller.isPlatformAdmin && stored.input.tenantId !== caller.tenantId) {
      res.status(403).json({ error: 'Cross-tenant provisioning plan access denied.', code: 'FORBIDDEN' });
      return;
    }
    res.json({
      latestContract: stored.contractVersions[stored.contractVersions.length - 1],
      contractVersions: stored.contractVersions
    });
  });

  router.post('/provisioning/requests/:requestId/submit', requireAuthenticated, requireDurableCfipreStore, async (req, res) => {
    try {
      const caller = await resolveCaller(req);
      const run = await engine.submitProvisioningExecution(req.params.requestId, {
        contractVersion: req.body?.contractVersion,
        piamApprovalId: req.body?.piamApprovalId ?? null,
        evidenceBundle: req.body?.evidenceBundle || {}
      });
      await persistCfipreRecord(`run:${run.runId}`, run, run.tenantId || 'control_plane', caller.userId);
      res.status(run.active ? 200 : 422).json({ run });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/provisioning/runs/:runId', requireAuthenticated, requireDurableCfipreStore, async (req, res) => {
    const caller = await resolveCaller(req);
    let run = engine.getRun(req.params.runId);
    if (!run && options.getPool?.()) {
      const repo = new DurableEngineStateRepository(options.getPool()!);
      const record = await repo.readState<Parameters<CfipreProvisioningEngine['hydrateRun']>[0]>(
        'cfipre_provisioning',
        `run:${req.params.runId}`,
        { tenantScope: caller.tenantId || 'control_plane' }
      );
      if (record?.payload) {
        engine.hydrateRun(record.payload);
        run = engine.getRun(req.params.runId);
      }
    }
    if (!run) {
      res.status(404).json({ error: `Provisioning run '${req.params.runId}' not found.`, code: 'RUN_NOT_FOUND' });
      return;
    }
    if (!caller.isPlatformAdmin && run.tenantId !== caller.tenantId) {
      res.status(403).json({ error: 'Cross-tenant provisioning run access denied.', code: 'FORBIDDEN' });
      return;
    }
    res.json({ run });
  });

  router.post('/provisioning/runs/:runId/reconcile', requireAuthenticated, requireDurableCfipreStore, async (req, res) => {
    try {
      const caller = await resolveCaller(req);
      const run = engine.reconcileRun(req.params.runId, req.body?.evidenceBundle || {});
      await persistCfipreRecord(`run:${run.runId}`, run, run.tenantId || 'control_plane', caller.userId);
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
