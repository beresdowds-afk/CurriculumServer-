import express, { type Request, type Response } from 'express';
import { createApplicationInstancePermissionGuard, extractApplicationInstanceId } from '../authorization/applicationInstanceScope';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { createAuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import {
  QuestionBankProvisioningError,
  type QuestionBankProvisioningService
} from './questionBankProvisioningService';
import { SchoolTextbookRepositoryError } from './schoolTextbookRepository';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';

type AuthorizationMiddleware = ReturnType<typeof createAuthorizationMiddleware>;

export interface QuestionBankProvisioningRouterDeps {
  getService: () => QuestionBankProvisioningService;
  auth: AuthorizationMiddleware;
  rateLimiter: express.RequestHandler;
}

function actorFromReq(req: Request): AuthorizedPrincipal | undefined {
  return (req as Request & { authorizedPrincipal?: AuthorizedPrincipal }).authorizedPrincipal;
}

function instanceIdFromReq(req: Request): string {
  return (req as Request & { applicationInstanceId?: string }).applicationInstanceId || extractApplicationInstanceId(req);
}

function tenantFromReq(req: Request): VerifiedTenantPrincipal {
  if (!req.trustedTenantContext) {
    throw new QuestionBankProvisioningError('FORBIDDEN', 'Verified tenant context is required.', 403);
  }
  return req.trustedTenantContext;
}

function handleProvisioningError(req: Request, res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof QuestionBankProvisioningError || err instanceof SchoolTextbookRepositoryError) {
    res.status(err.httpStatus).json({
      success: false,
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(503).json({
    success: false,
    error: err instanceof Error ? err.message : fallbackMessage,
    code: 'QUESTION_BANK_PROVISIONING_UNAVAILABLE',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

export function createQuestionBankProvisioningRouter(deps: QuestionBankProvisioningRouterDeps): express.Router {
  const router = express.Router();
  const requireInstancePermission = (permission: string) =>
    createApplicationInstancePermissionGuard(deps.auth, permission);

  router.use('/question-bank/provisioning', deps.rateLimiter);
  router.use('/question-bank/textbooks', deps.rateLimiter);

  // --- Provisioning Configuration & Mode Selection ---
  router.get(
    '/question-bank/provisioning/config',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningRead),
    async (req: Request, res: Response) => {
      try {
        const config = await deps.getService().getConfig(tenantFromReq(req), instanceIdFromReq(req));
        res.json({ success: true, config });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to load question-bank provisioning configuration');
      }
    }
  );

  router.put(
    '/question-bank/provisioning/config',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningManage),
    async (req: Request, res: Response) => {
      try {
        const config = await deps.getService().configureProvisioning(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.body ?? {},
          actorFromReq(req)
        );
        res.json({ success: true, config });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to update question-bank provisioning configuration');
      }
    }
  );

  router.post(
    '/question-bank/provisioning/switch-mode',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningManage),
    async (req: Request, res: Response) => {
      try {
        const config = await deps.getService().switchSourceMode(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.body ?? {},
          actorFromReq(req)
        );
        res.json({ success: true, config });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to switch question-bank content source mode');
      }
    }
  );

  router.post(
    '/question-bank/provisioning/disable',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningManage),
    async (req: Request, res: Response) => {
      try {
        const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
        const config = await deps.getService().disableProvisioning(
          tenantFromReq(req),
          instanceIdFromReq(req),
          reason,
          actorFromReq(req)
        );
        res.json({ success: true, config });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to disable question-bank content provisioning');
      }
    }
  );

  router.get(
    '/question-bank/provisioning/overview',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningRead),
    async (req: Request, res: Response) => {
      try {
        const overview = await deps.getService().getOverview(tenantFromReq(req), instanceIdFromReq(req));
        res.json({ success: true, overview });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to load question-bank provisioning overview');
      }
    }
  );

  // --- Asynchronous, Checkpointed Initialization Jobs ---
  router.post(
    '/question-bank/provisioning/initialize',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningManage),
    async (req: Request, res: Response) => {
      try {
        const body = req.body ?? {};
        const idempotencyKey =
          typeof body.idempotencyKey === 'string'
            ? body.idempotencyKey
            : typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key']
            : undefined;
        const result = await deps.getService().startInitializationJob(
          tenantFromReq(req),
          instanceIdFromReq(req),
          {
            ...body,
            idempotencyKey,
            executeImmediately: body.executeImmediately !== false
          },
          actorFromReq(req)
        );
        res.status(result.idempotentReplay ? 200 : 202).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          job: result.job
        });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to initialize school question bank');
      }
    }
  );

  router.get(
    '/question-bank/provisioning/jobs',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningRead),
    async (req: Request, res: Response) => {
      try {
        const jobs = await deps.getService().listInitializationJobs(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.query.limit ? Number(req.query.limit) : undefined
        );
        res.json({ success: true, total: jobs.length, jobs });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to list question-bank initialization jobs');
      }
    }
  );

  router.get(
    '/question-bank/provisioning/jobs/:jobId',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningRead),
    async (req: Request, res: Response) => {
      try {
        const job = await deps.getService().getInitializationJob(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.jobId
        );
        if (!job) {
          res.status(404).json({ success: false, error: 'Initialization job not found', code: 'NOT_FOUND' });
          return;
        }
        res.json({ success: true, job });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to load question-bank initialization job');
      }
    }
  );

  router.post(
    '/question-bank/provisioning/jobs/:jobId/retry',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningManage),
    async (req: Request, res: Response) => {
      try {
        const job = await deps.getService().retryInitializationJob(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.jobId,
          actorFromReq(req)
        );
        res.json({ success: true, job });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to retry question-bank initialization job');
      }
    }
  );

  router.post(
    '/question-bank/provisioning/jobs/:jobId/cancel',
    requireInstancePermission(PERMISSIONS.questionBankProvisioningManage),
    async (req: Request, res: Response) => {
      try {
        const job = await deps.getService().cancelInitializationJob(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.jobId,
          actorFromReq(req)
        );
        res.json({ success: true, job });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to cancel question-bank initialization job');
      }
    }
  );

  // --- School-Owned Textbooks & Authorised Materials Repository (Mode A) ---
  router.get(
    '/question-bank/textbooks',
    requireInstancePermission(PERMISSIONS.questionBankTextbooksRead),
    async (req: Request, res: Response) => {
      try {
        const textbooks = await deps.getService().schoolTextbooks.listTextbooks(
          tenantFromReq(req),
          instanceIdFromReq(req),
          {
            subjectReferenceId: req.query.subjectReferenceId as string | undefined,
            classGradeName: req.query.classGradeName as string | undefined,
            approvalStatus: req.query.approvalStatus as string | undefined,
            includeArchived: req.query.includeArchived === 'true'
          }
        );
        res.json({ success: true, total: textbooks.length, textbooks });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to list school-owned textbooks');
      }
    }
  );

  router.post(
    '/question-bank/textbooks',
    requireInstancePermission(PERMISSIONS.questionBankTextbooksManage),
    async (req: Request, res: Response) => {
      try {
        const textbook = await deps.getService().schoolTextbooks.createTextbook(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.body ?? {},
          actorFromReq(req)
        );
        res.status(201).json({ success: true, textbook });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to register school-owned textbook');
      }
    }
  );

  router.patch(
    '/question-bank/textbooks/:textbookId',
    requireInstancePermission(PERMISSIONS.questionBankTextbooksManage),
    async (req: Request, res: Response) => {
      try {
        const textbook = await deps.getService().schoolTextbooks.updateTextbook(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.textbookId,
          req.body ?? {},
          actorFromReq(req)
        );
        res.json({ success: true, textbook });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to update school-owned textbook');
      }
    }
  );

  router.post(
    '/question-bank/textbooks/:textbookId/review',
    requireInstancePermission(PERMISSIONS.questionBankTextbooksReview),
    async (req: Request, res: Response) => {
      try {
        const body = req.body ?? {};
        const decision = body.approvalStatus ?? body.decision;
        const notes = typeof body.notes === 'string' ? body.notes : typeof body.reason === 'string' ? body.reason : undefined;
        const textbook = await deps.getService().schoolTextbooks.reviewTextbook(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.textbookId,
          decision,
          notes,
          actorFromReq(req)
        );
        res.json({ success: true, textbook });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to review school-owned textbook');
      }
    }
  );

  router.get(
    '/question-bank/textbooks/:textbookId/versions',
    requireInstancePermission(PERMISSIONS.questionBankTextbooksRead),
    async (req: Request, res: Response) => {
      try {
        const versions = await deps.getService().schoolTextbooks.listTextbookVersions(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.textbookId
        );
        res.json({ success: true, total: versions.length, versions });
      } catch (err) {
        handleProvisioningError(req, res, err, 'Failed to load school-owned textbook version history');
      }
    }
  );

  return router;
}
