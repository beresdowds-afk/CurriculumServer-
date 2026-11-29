import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { resolveApplicationInstanceIdFromRequest } from '../features/featureLifecycleService';
import type { CentralAiGatewayService } from './gatewayService';
import { sendAiGatewayError } from './routes';
import type { AuthenticatedAiCaller } from './types';
import { AiGatewayError } from './types';
import { AiAdvisorAndAdminService } from './advisorAndAdminService';

export interface CreateAiAdvisorRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission' | 'platformAdministrator'>;
  centralAiGateway: CentralAiGatewayService;
  buildGatewayCallerFromTenantReq: (req: Request) => AuthenticatedAiCaller;
}

export function createAiAdvisorAndPlatformAdminRouter(options: CreateAiAdvisorRouterOptions): Router {
  const router = express.Router();

  const getService = () => {
    const pool = options.getPool();
    if (!pool) {
      throw new AiGatewayError('PROVIDER_UNAVAILABLE', 'PostgreSQL persistence is not configured.', 503);
    }
    return new AiAdvisorAndAdminService(pool, options.centralAiGateway);
  };

  router.get(
    '/ai-advisor/config',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiGatewayRead),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const config = await getService().getSchoolAiConfig(principal, resolveApplicationInstanceIdFromRequest(req));
        res.json({ success: true, config });
      } catch (err) {
        sendAiGatewayError(res, err, (req as any).correlationId);
      }
    }
  );

  router.put(
    '/ai-advisor/config',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiSchoolConfigManage),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const config = await getService().upsertSchoolAiConfig(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          curriculumStandard: body.curriculumStandard || 'NERDC',
          defaultModelTier: body.defaultModelTier || 'standard',
          monthlyTokenBudget: Number(body.monthlyTokenBudget ?? 1000000),
          softCapPercent: Number(body.softCapPercent ?? 85),
          requireTeacherReviewForLessonDrafts: body.requireTeacherReviewForLessonDrafts !== false,
          enableStudentPolicyTutor: body.enableStudentPolicyTutor !== false,
          requireParentConsentForMinorTutoring: body.requireParentConsentForMinorTutoring !== false
        });
        res.json({ success: true, config });
      } catch (err) {
        sendAiGatewayError(res, err, (req as any).correlationId);
      }
    }
  );

  router.post(
    '/ai-advisor/curriculum-assist',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiCurriculumGenerate),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const result = await getService().executeCurriculumAssist(
          principal,
          options.buildGatewayCallerFromTenantReq(req),
          {
            applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
            taskType: body.taskType || 'lesson_note',
            subject: String(body.subject || ''),
            classGrade: String(body.classGrade || ''),
            topic: String(body.topic || ''),
            objectives: Array.isArray(body.objectives) ? body.objectives.map(String) : undefined,
            idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined
          }
        );
        res.json(result);
      } catch (err) {
        sendAiGatewayError(res, err, (req as any).correlationId);
      }
    }
  );

  router.post(
    '/ai-advisor/student-tutor',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiTutorUse),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const result = await getService().executeStudentTutor(
          principal,
          options.buildGatewayCallerFromTenantReq(req),
          {
            applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
            subject: String(body.subject || ''),
            topic: String(body.topic || ''),
            question: String(body.question || ''),
            parentConsentConfirmed: body.parentConsentConfirmed === true
          }
        );
        res.json(result);
      } catch (err) {
        sendAiGatewayError(res, err, (req as any).correlationId);
      }
    }
  );

  router.get(
    '/ai-advisor/usage',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiGatewayRead),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const usage = await getService().getSchoolUsageSummary(principal, resolveApplicationInstanceIdFromRequest(req));
        res.json({ success: true, usage });
      } catch (err) {
        sendAiGatewayError(res, err, (req as any).correlationId);
      }
    }
  );

  router.get(
    '/platform/ai/providers',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const provider = await getService().getPlatformProviderConfig(principal);
        res.json({ success: true, provider });
      } catch (err) {
        sendAiGatewayError(res, err, (req as any).correlationId);
      }
    }
  );

  router.put(
    '/platform/ai/providers',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const provider = await getService().updatePlatformProviderConfig(principal, (req.body || {}) as Record<string, any>);
        res.json({ success: true, provider });
      } catch (err) {
        sendAiGatewayError(res, err, (req as any).correlationId);
      }
    }
  );

  router.get(
    '/platform/ai/usage',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const analytics = await getService().getPlatformAiUsageAnalytics(principal);
        res.json({ success: true, ...analytics });
      } catch (err) {
        sendAiGatewayError(res, err, (req as any).correlationId);
      }
    }
  );

  return router;
}
