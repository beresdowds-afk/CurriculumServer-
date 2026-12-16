import express, { type Request, type Response, type Router } from 'express';
import { REUSABLE_FEATURE_IDS, isReusableFeatureId } from '../../packages/shared-types/src/reusableFeatures';
import { REUSABLE_FEATURE_CATALOG } from '../../src/data/reusableFeatureCatalog';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  FeatureLifecycleError,
  FeatureLifecycleService,
  evaluateFeatureReadinessReport,
  resolveApplicationInstanceIdFromRequest,
  type FeatureLifecycleAction
} from './featureLifecycleService';
import {
  evaluateFeatureCompatibility,
  getFeatureIntelligenceCatalogSnapshot,
  type FeatureCompatibilityEvaluationRequest
} from './featureIntelligenceCompatibilityEngine';

function sendFeatureError(req: Request, res: Response, err: unknown): void {
  if (err instanceof FeatureLifecycleError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'FEATURE_LIFECYCLE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Feature lifecycle service unavailable.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

export interface CreateFeaturesRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission' | 'platformAdministrator'>;
}

export function createFeaturesRouter(options: CreateFeaturesRouterOptions): Router {
  const router = express.Router();

  router.get(
    '/features/catalog',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (_req: Request, res: Response) => {
      const pool = options.getPool();
      const catalogWithReadiness = await Promise.all(
        REUSABLE_FEATURE_IDS.map(async featureId => ({
          ...REUSABLE_FEATURE_CATALOG[featureId],
          readiness: await evaluateFeatureReadinessReport(featureId, { pool })
        }))
      );
      res.json({ success: true, features: catalogWithReadiness });
    }
  );

  router.get(
    '/features/instances/:applicationInstanceId',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const service = new FeatureLifecycleService(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const features = await service.listInstanceFeatures(principal, req.params.applicationInstanceId);
        res.json({ success: true, features });
      } catch (err) {
        sendFeatureError(req, res, err);
      }
    }
  );

  router.get(
    '/features/instances/:applicationInstanceId/events',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const rawFeatureId = typeof req.query.featureId === 'string' && req.query.featureId.trim()
          ? req.query.featureId.trim()
          : undefined;
        let featureIdFilter: import('../../packages/shared-types/src/reusableFeatures').ReusableFeatureId | undefined;
        if (rawFeatureId !== undefined) {
          if (!isReusableFeatureId(rawFeatureId)) {
            throw new FeatureLifecycleError('UNKNOWN_FEATURE', `Unknown feature '${rawFeatureId}'.`, 400);
          }
          featureIdFilter = rawFeatureId;
        }
        const service = new FeatureLifecycleService(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const events = await service.listFeatureEvents(
          principal,
          req.params.applicationInstanceId,
          featureIdFilter
        );
        res.json({ success: true, events });
      } catch (err) {
        sendFeatureError(req, res, err);
      }
    }
  );

  router.post(
    '/features/instances/:applicationInstanceId/:featureId/:action',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const service = new FeatureLifecycleService(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const record = await service.transitionFeature(principal, {
          applicationInstanceId: req.params.applicationInstanceId,
          schoolId: typeof body.schoolId === 'string' ? body.schoolId : null,
          featureId: req.params.featureId,
          action: req.params.action as FeatureLifecycleAction,
          settings: body.settings,
          templateVersion: typeof body.templateVersion === 'string' ? body.templateVersion : undefined,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          entitled: typeof body.entitled === 'boolean' ? body.entitled : undefined
        });
        res.json({ success: true, feature: record });
      } catch (err) {
        sendFeatureError(req, res, err);
      }
    }
  );

  router.post(
    '/features/instances/:applicationInstanceId/provision',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleManage),
    async (req: Request, res: Response) => {
      try {
        const pool = options.getPool();
        if (!pool) {
          res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
          return;
        }
        const service = new FeatureLifecycleService(pool);
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const selectedFeatures = Array.isArray(body.selectedFeatures) ? body.selectedFeatures.map(String) : [];
        if (selectedFeatures.some(f => !isReusableFeatureId(f))) {
          throw new FeatureLifecycleError('UNKNOWN_FEATURE', 'One or more selected features are unknown.', 400);
        }
        const records = await service.provisionFeatureBundleForInstance(principal, {
          tenantId: principal.tenantId,
          applicationInstanceId: req.params.applicationInstanceId || resolveApplicationInstanceIdFromRequest(req),
          schoolId: typeof body.schoolId === 'string' ? body.schoolId : null,
          selectedFeatures: selectedFeatures as typeof REUSABLE_FEATURE_IDS[number][],
          featureSettings: (body.featureSettings && typeof body.featureSettings === 'object' ? body.featureSettings : undefined) as Parameters<FeatureLifecycleService['provisionFeatureBundleForInstance']>[1]['featureSettings']
        });
        res.status(201).json({ success: true, features: records });
      } catch (err) {
        sendFeatureError(req, res, err);
      }
    }
  );

  router.get(
    '/feature-intelligence/catalog',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    (_req: Request, res: Response) => {
      res.json({
        success: true,
        catalog: getFeatureIntelligenceCatalogSnapshot()
      });
    }
  );

  router.post(
    '/feature-intelligence/compatibility',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.featuresLifecycleRead),
    (req: Request, res: Response) => {
      try {
        const body = (req.body || {}) as Partial<FeatureCompatibilityEvaluationRequest>;
        if (!body.provisioningModel || typeof body.provisioningModel !== 'string') {
          res.status(400).json({
            success: false,
            code: 'INVALID_COMPATIBILITY_REQUEST',
            error: 'provisioningModel is required for feature intelligence compatibility evaluation.'
          });
          return;
        }
        const evaluation = evaluateFeatureCompatibility(body as FeatureCompatibilityEvaluationRequest);
        res.status(200).json({
          success: true,
          evaluation
        });
      } catch (err) {
        sendFeatureError(req, res, err);
      }
    }
  );

  return router;
}
