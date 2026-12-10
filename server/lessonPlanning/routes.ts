import express, { type Request, type Response } from 'express';
import { createApplicationInstancePermissionGuard, extractApplicationInstanceId } from '../authorization/applicationInstanceScope';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { createAuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import {
  LessonPlanningError,
  type LessonPlanApprovalStatus,
  type LessonPlanningService
} from './lessonPlanningService';

type AuthorizationMiddleware = ReturnType<typeof createAuthorizationMiddleware>;

export interface LessonPlanningRouterDeps {
  getService: () => LessonPlanningService;
  auth: AuthorizationMiddleware;
  rateLimiter: express.RequestHandler;
}

function actorFromReq(req: Request): AuthorizedPrincipal {
  return (req as Request & { authorizedPrincipal: AuthorizedPrincipal }).authorizedPrincipal;
}

function instanceIdFromReq(req: Request): string {
  return (req as Request & { applicationInstanceId?: string }).applicationInstanceId || extractApplicationInstanceId(req);
}

function sendError(req: Request, res: Response, err: unknown, fallback: string) {
  if (err instanceof LessonPlanningError) {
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
    code: 'LESSON_PLANNING_UNAVAILABLE',
    correlationId: (req as any).correlationId,
    timestamp: new Date().toISOString()
  });
}

export function createLessonPlanningRouter(deps: LessonPlanningRouterDeps): express.Router {
  const router = express.Router();
  const requirePermission = (permission: string) =>
    createApplicationInstancePermissionGuard(deps.auth, permission);

  router.use('/lesson-plans', deps.rateLimiter);

  router.get(
    '/lesson-plans',
    requirePermission(PERMISSIONS.lessonPlansRead),
    async (req: Request, res: Response) => {
      try {
        const statusParam = typeof req.query.approvalStatus === 'string'
          ? (req.query.approvalStatus as LessonPlanApprovalStatus)
          : undefined;
        const plans = await deps.getService().listLessonPlans(actorFromReq(req), instanceIdFromReq(req), {
          approvalStatus: statusParam,
          subjectId: typeof req.query.subjectId === 'string' ? req.query.subjectId : undefined,
          classId: typeof req.query.classId === 'string' ? req.query.classId : undefined,
          academicSession: typeof req.query.academicSession === 'string' ? req.query.academicSession : undefined,
          term: typeof req.query.term === 'string' ? req.query.term : undefined
        });
        res.json({ success: true, total: plans.length, lessonPlans: plans });
      } catch (err) {
        sendError(req, res, err, 'Failed to list lesson plans.');
      }
    }
  );

  router.post(
    '/lesson-plans',
    requirePermission(PERMISSIONS.lessonPlansManage),
    async (req: Request, res: Response) => {
      try {
        const created = await deps.getService().createLessonPlan(
          actorFromReq(req),
          instanceIdFromReq(req),
          req.body ?? {}
        );
        res.status(201).json({ success: true, lessonPlan: created });
      } catch (err) {
        sendError(req, res, err, 'Failed to create lesson plan.');
      }
    }
  );

  router.get(
    '/lesson-plans/:id',
    requirePermission(PERMISSIONS.lessonPlansRead),
    async (req: Request, res: Response) => {
      try {
        const detail = await deps.getService().getLessonPlanWithHistory(
          actorFromReq(req),
          instanceIdFromReq(req),
          req.params.id
        );
        res.json({ success: true, ...detail });
      } catch (err) {
        sendError(req, res, err, 'Failed to load lesson plan.');
      }
    }
  );

  router.patch(
    '/lesson-plans/:id',
    requirePermission(PERMISSIONS.lessonPlansManage),
    async (req: Request, res: Response) => {
      try {
        const updated = await deps.getService().updateLessonPlan(
          actorFromReq(req),
          instanceIdFromReq(req),
          req.params.id,
          req.body ?? {}
        );
        res.json({ success: true, lessonPlan: updated });
      } catch (err) {
        sendError(req, res, err, 'Failed to update lesson plan.');
      }
    }
  );

  router.post(
    '/lesson-plans/:id/submit',
    requirePermission(PERMISSIONS.lessonPlansSubmit),
    async (req: Request, res: Response) => {
      try {
        const submitted = await deps.getService().submitLessonPlan(
          actorFromReq(req),
          instanceIdFromReq(req),
          req.params.id,
          typeof req.body?.submissionNote === 'string' ? req.body.submissionNote : undefined
        );
        res.json({ success: true, lessonPlan: submitted });
      } catch (err) {
        sendError(req, res, err, 'Failed to submit lesson plan.');
      }
    }
  );

  router.post(
    '/lesson-plans/:id/review',
    requirePermission(PERMISSIONS.lessonPlansApprove),
    async (req: Request, res: Response) => {
      try {
        const reviewed = await deps.getService().reviewLessonPlan(
          actorFromReq(req),
          instanceIdFromReq(req),
          req.params.id,
          {
            decision: req.body?.decision,
            reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined
          }
        );
        res.json({ success: true, lessonPlan: reviewed });
      } catch (err) {
        sendError(req, res, err, 'Failed to review lesson plan.');
      }
    }
  );

  router.get(
    '/lesson-plans/:id/versions',
    requirePermission(PERMISSIONS.lessonPlansRead),
    async (req: Request, res: Response) => {
      try {
        const detail = await deps.getService().getLessonPlanWithHistory(
          actorFromReq(req),
          instanceIdFromReq(req),
          req.params.id
        );
        res.json({ success: true, versions: detail.versions });
      } catch (err) {
        sendError(req, res, err, 'Failed to load lesson plan versions.');
      }
    }
  );

  router.get(
    '/lesson-plans/:id/reviews',
    requirePermission(PERMISSIONS.lessonPlansRead),
    async (req: Request, res: Response) => {
      try {
        const detail = await deps.getService().getLessonPlanWithHistory(
          actorFromReq(req),
          instanceIdFromReq(req),
          req.params.id
        );
        res.json({ success: true, reviews: detail.reviews });
      } catch (err) {
        sendError(req, res, err, 'Failed to load lesson plan review history.');
      }
    }
  );

  return router;
}
