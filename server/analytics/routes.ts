import express, { type Request, type Response } from 'express';
import { createApplicationInstancePermissionGuard, extractApplicationInstanceId } from '../authorization/applicationInstanceScope';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { createAuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import {
  AcademicAnalyticsError,
  type AcademicAnalyticsService,
  type AnalyticsFilterInput
} from './academicAnalyticsService';

type AuthorizationMiddleware = ReturnType<typeof createAuthorizationMiddleware>;

export interface AcademicAnalyticsRouterDeps {
  getService: () => AcademicAnalyticsService;
  auth: AuthorizationMiddleware;
  rateLimiter: express.RequestHandler;
}

function actorFromReq(req: Request): AuthorizedPrincipal {
  return (req as Request & { authorizedPrincipal: AuthorizedPrincipal }).authorizedPrincipal;
}

function instanceIdFromReq(req: Request): string {
  return (req as Request & { applicationInstanceId?: string }).applicationInstanceId || extractApplicationInstanceId(req);
}

function parseFilters(req: Request): AnalyticsFilterInput {
  return {
    academicSession: typeof req.query.academicSession === 'string' ? req.query.academicSession.trim() : undefined,
    term: typeof req.query.term === 'string' ? req.query.term.trim() : undefined,
    classId: typeof req.query.classId === 'string' ? req.query.classId.trim() : undefined,
    subjectId: typeof req.query.subjectId === 'string' ? req.query.subjectId.trim() : undefined,
    dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : undefined,
    dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : undefined
  };
}

function sendError(req: Request, res: Response, err: unknown, fallback: string) {
  if (err instanceof AcademicAnalyticsError) {
    res.status(err.httpStatus).json({
      success: false,
      error: err.message,
      code: err.code,
      correlationId: (req as any).correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(503).json({
    success: false,
    error: err instanceof Error ? err.message : fallback,
    code: 'ACADEMIC_ANALYTICS_UNAVAILABLE',
    correlationId: (req as any).correlationId,
    timestamp: new Date().toISOString()
  });
}

export function createAcademicAnalyticsRouter(deps: AcademicAnalyticsRouterDeps): express.Router {
  const router = express.Router();
  const requirePermission = (permission: string) =>
    createApplicationInstancePermissionGuard(deps.auth, permission);

  router.use('/analytics', deps.rateLimiter);

  router.get(
    '/analytics/overview',
    requirePermission(PERMISSIONS.analyticsRead),
    async (req: Request, res: Response) => {
      try {
        const overview = await deps.getService().getOverview(
          actorFromReq(req),
          instanceIdFromReq(req),
          parseFilters(req)
        );
        res.json({ success: true, data: overview });
      } catch (err) {
        sendError(req, res, err, 'Failed to compute academic analytics overview.');
      }
    }
  );

  router.get(
    '/analytics/coverage',
    requirePermission(PERMISSIONS.analyticsRead),
    async (req: Request, res: Response) => {
      try {
        const overview = await deps.getService().getOverview(
          actorFromReq(req),
          instanceIdFromReq(req),
          parseFilters(req)
        );
        res.json({
          success: true,
          data: {
            available: overview.curriculumCoverage !== null,
            curriculumCoverage: overview.curriculumCoverage,
            unavailableAnalytics: overview.unavailableAnalytics.filter(u => u.slice === 'curriculum_coverage'),
            computedAt: overview.computedAt
          }
        });
      } catch (err) {
        sendError(req, res, err, 'Failed to compute curriculum coverage analytics.');
      }
    }
  );

  router.get(
    '/analytics/subjects',
    requirePermission(PERMISSIONS.analyticsRead),
    async (req: Request, res: Response) => {
      try {
        const overview = await deps.getService().getOverview(
          actorFromReq(req),
          instanceIdFromReq(req),
          parseFilters(req)
        );
        res.json({
          success: true,
          data: {
            subjects: overview.curriculumCoverage ?? [],
            questionBankSummary: overview.questionBankSummary,
            unavailableAnalytics: overview.unavailableAnalytics,
            computedAt: overview.computedAt
          }
        });
      } catch (err) {
        sendError(req, res, err, 'Failed to compute subject analytics.');
      }
    }
  );

  router.get(
    '/analytics/classes',
    requirePermission(PERMISSIONS.analyticsRead),
    async (req: Request, res: Response) => {
      try {
        const overview = await deps.getService().getOverview(
          actorFromReq(req),
          instanceIdFromReq(req),
          parseFilters(req)
        );
        res.json({
          success: true,
          data: {
            enrollmentSummary: overview.enrollmentSummary,
            computedAt: overview.computedAt
          }
        });
      } catch (err) {
        sendError(req, res, err, 'Failed to compute class analytics.');
      }
    }
  );

  router.get(
    '/analytics/teachers',
    requirePermission(PERMISSIONS.analyticsRead),
    async (req: Request, res: Response) => {
      try {
        const overview = await deps.getService().getOverview(
          actorFromReq(req),
          instanceIdFromReq(req),
          parseFilters(req)
        );
        res.json({
          success: true,
          data: {
            available: overview.teacherDeliverySummary !== null,
            teachers: overview.teacherDeliverySummary,
            unavailableAnalytics: overview.unavailableAnalytics.filter(u => u.slice === 'teacher_delivery_summary'),
            computedAt: overview.computedAt
          }
        });
      } catch (err) {
        sendError(req, res, err, 'Failed to compute teacher delivery analytics.');
      }
    }
  );

  router.get(
    '/analytics/terms',
    requirePermission(PERMISSIONS.analyticsRead),
    async (req: Request, res: Response) => {
      try {
        const overview = await deps.getService().getOverview(
          actorFromReq(req),
          instanceIdFromReq(req),
          parseFilters(req)
        );
        res.json({
          success: true,
          data: {
            available: overview.finalResultsSummary !== null,
            finalResultsSummary: overview.finalResultsSummary,
            unavailableAnalytics: overview.unavailableAnalytics.filter(u => u.slice === 'final_results_summary'),
            computedAt: overview.computedAt
          }
        });
      } catch (err) {
        sendError(req, res, err, 'Failed to compute term analytics.');
      }
    }
  );

  router.post(
    '/analytics/refresh',
    requirePermission(PERMISSIONS.analyticsRefresh),
    async (req: Request, res: Response) => {
      try {
        const result = await deps.getService().refreshSnapshot(
          actorFromReq(req),
          instanceIdFromReq(req),
          (req.body?.filters ?? {}) as AnalyticsFilterInput
        );
        res.status(201).json({ success: true, ...result });
      } catch (err) {
        sendError(req, res, err, 'Failed to refresh academic analytics snapshot.');
      }
    }
  );

  router.post(
    '/analytics/export',
    requirePermission(PERMISSIONS.analyticsExport),
    async (req: Request, res: Response) => {
      try {
        const format = req.body?.format === 'csv' ? 'csv' : 'json';
        const reportType = ['overview', 'coverage', 'teachers'].includes(req.body?.reportType)
          ? req.body.reportType
          : 'overview';
        const result = await deps.getService().exportReport(
          actorFromReq(req),
          instanceIdFromReq(req),
          { format, reportType, filters: req.body?.filters }
        );
        res.json({ success: true, ...result });
      } catch (err) {
        sendError(req, res, err, 'Failed to export academic analytics report.');
      }
    }
  );

  return router;
}
