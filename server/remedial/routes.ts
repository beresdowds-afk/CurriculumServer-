import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { CentralAiGatewayService } from '../ai/gatewayService';
import type { AuthenticatedAiCaller } from '../ai/types';
import { AiGatewayError } from '../ai/types';
import { sendAiGatewayError } from '../ai/routes';
import { resolveApplicationInstanceIdFromRequest } from '../features/featureLifecycleService';
import { AdaptiveRemedialService, RemedialEngineError } from './remedialService';

function sendRemedialError(req: Request, res: Response, err: unknown): void {
  if (err instanceof RemedialEngineError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  if (err instanceof AiGatewayError) {
    sendAiGatewayError(res, err, req.correlationId);
    return;
  }
  res.status(503).json({
    success: false,
    code: 'REMEDIAL_SERVICE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Adaptive remedial service unavailable.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

export interface CreateRemedialRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
  centralAiGateway?: CentralAiGatewayService;
  buildGatewayCallerFromTenantReq?: (req: Request) => AuthenticatedAiCaller;
}

export function createRemedialRouter(options: CreateRemedialRouterOptions): Router {
  const router = express.Router();

  const getService = () => {
    const pool = options.getPool();
    if (!pool) {
      throw new RemedialEngineError('CONFLICT', 'PostgreSQL persistence is not configured.', 503);
    }
    return new AdaptiveRemedialService(pool, options.centralAiGateway);
  };

  router.get(
    '/remedial/policy',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialEvidenceRead),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const policy = await getService().getPolicy(principal, resolveApplicationInstanceIdFromRequest(req));
        res.json({ success: true, policy });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.put(
    '/remedial/policy',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialInterventionsApprove),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const policy = await getService().upsertPolicy(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          policy: body.policy || body
        });
        res.json({ success: true, policy });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.post(
    '/remedial/evidence',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialEvidenceWrite),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().recordStudentEvidence(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          studentId: String(body.studentId || ''),
          subjectId: String(body.subjectId || ''),
          subjectName: String(body.subjectName || ''),
          topicId: String(body.topicId || ''),
          topicTitle: String(body.topicTitle || ''),
          sourceType: String(body.sourceType || 'manual_assessment') as Parameters<ReturnType<typeof getService>['recordStudentEvidence']>[1]['sourceType'],
          sourceRefId: typeof body.sourceRefId === 'string' ? body.sourceRefId : undefined,
          scoreObtained: Number(body.scoreObtained),
          maxScore: Number(body.maxScore),
          misconceptionTags: Array.isArray(body.misconceptionTags) ? body.misconceptionTags.map(String) : undefined,
          prerequisiteGap: typeof body.prerequisiteGap === 'string' ? body.prerequisiteGap : undefined,
          teacherNotes: typeof body.teacherNotes === 'string' ? body.teacherNotes : undefined
        });
        res.status(201).json({ success: true, ...result });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.get(
    '/remedial/gaps',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialEvidenceRead),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const gaps = await getService().listGaps(principal, resolveApplicationInstanceIdFromRequest(req), {
          studentId: typeof req.query.studentId === 'string' ? req.query.studentId : undefined,
          masteryStatus: typeof req.query.masteryStatus === 'string' ? req.query.masteryStatus : undefined
        });
        res.json({ success: true, gaps });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.post(
    '/remedial/interventions',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialInterventionsManage),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const aiCaller = options.buildGatewayCallerFromTenantReq
          ? options.buildGatewayCallerFromTenantReq(req)
          : undefined;
        const intervention = await getService().draftIntervention(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          gapId: String(body.gapId || ''),
          useAi: Boolean(body.useAi),
          aiCaller,
          manualTitle: typeof body.title === 'string' ? body.title : undefined,
          manualStrategySummary: typeof body.strategySummary === 'string' ? body.strategySummary : undefined,
          manualPracticeTasks: Array.isArray(body.practiceTasks) ? body.practiceTasks : undefined
        });
        res.status(201).json({ success: true, intervention });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.post(
    '/remedial/interventions/:interventionId/review',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialInterventionsApprove),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const decision = body.decision === 'reject' ? 'reject' : 'approve';
        const intervention = await getService().reviewIntervention(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          interventionId: req.params.interventionId,
          decision,
          editedTitle: typeof body.editedTitle === 'string' ? body.editedTitle : undefined,
          editedStrategySummary: typeof body.editedStrategySummary === 'string' ? body.editedStrategySummary : undefined,
          reviewNotes: typeof body.reviewNotes === 'string' ? body.reviewNotes : undefined
        });
        res.json({ success: true, intervention });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.post(
    '/remedial/assignments',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialInterventionsManage),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const assignment = await getService().assignIntervention(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          interventionId: String(body.interventionId || ''),
          dueAt: typeof body.dueAt === 'string' ? body.dueAt : undefined
        });
        res.status(201).json({ success: true, assignment });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.post(
    '/remedial/assignments/:assignmentId/complete',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialAssignmentsComplete),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const assignment = await getService().completeAssignment(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          assignmentId: req.params.assignmentId,
          submissionNotes: typeof body.submissionNotes === 'string' ? body.submissionNotes : undefined
        });
        res.json({ success: true, assignment });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.post(
    '/remedial/reassessments',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialEvidenceWrite),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().recordReassessment(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          gapId: String(body.gapId || ''),
          assignmentId: typeof body.assignmentId === 'string' ? body.assignmentId : undefined,
          scoreObtained: Number(body.scoreObtained),
          maxScore: Number(body.maxScore),
          evaluatorNotes: typeof body.evaluatorNotes === 'string' ? body.evaluatorNotes : undefined
        });
        res.status(201).json({ success: true, ...result });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.post(
    '/remedial/gaps/:gapId/override',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialOverrideExecute),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const gap = await getService().overrideMastery(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          gapId: req.params.gapId,
          newStatus: String(body.newStatus || 'mastered') as Parameters<ReturnType<typeof getService>['overrideMastery']>[1]['newStatus'],
          justification: String(body.justification || '')
        });
        res.json({ success: true, gap });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  router.get(
    '/remedial/analytics',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.remedialEvidenceRead),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const analytics = await getService().getAnalytics(principal, resolveApplicationInstanceIdFromRequest(req));
        res.json({ success: true, analytics });
      } catch (err) {
        sendRemedialError(req, res, err);
      }
    }
  );

  return router;
}
