/**
 * Authenticated Internal Production Execution Endpoints for NERDC Acquisition:
 *   - POST /api/v1/internal/nerdc/acquisition/annual-trigger  (Cloud Scheduler OIDC)
 *   - POST /api/v1/internal/nerdc/acquisition/worker          (Cloud Tasks Worker OIDC)
 *
 * Security & Governance Guarantees:
 *   - Every request requires a cryptographically verified Google OIDC ID token
 *     (`verifyGoogleServiceIdentityToken`) matching exact expected audience and
 *     exact authorized service account email.
 *   - Untrusted headers or request body caller identities are strictly ignored.
 *   - Fails closed (503) if durable PostgreSQL or OIDC audience is unconfigured.
 *   - Automatic publication to school instances is unconditionally blocked (403).
 */

import { randomUUID } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import type { GoogleServiceIdentity } from '../../authorization/googleServiceIdentity';
import {
  createNerdcOidcAuthMiddleware,
  resolveConfiguredNerdcOidcAudience,
  type NerdcOidcRequest,
} from './nerdcOidcAndCloudTasks';
import {
  NERDC_PRODUCTION_SCHEDULE_CONTRACT,
  NerdcProductionExecutionError,
  type NerdcDocumentFetchPort,
  type NerdcProductionTaskCoordinator,
} from './nerdcProductionExecution';

export interface NerdcInternalRoutesDependencies {
  getCoordinator: () => NerdcProductionTaskCoordinator;
  getExpectedAudience?: (req: Request) => string | undefined;
  verifyServiceToken?: (
    token: string,
    expectedAudience: string,
  ) => Promise<GoogleServiceIdentity | undefined>;
  workerFetcherOverride?: NerdcDocumentFetchPort;
  workerInstanceId?: string;
}

export function createNerdcInternalExecutionRouter(
  deps: NerdcInternalRoutesDependencies,
): Router {
  const router = express.Router();
  const getExpectedAudience =
    deps.getExpectedAudience ?? (() => resolveConfiguredNerdcOidcAudience(process.env));
  const workerInstancePrefix =
    deps.workerInstanceId ?? `cloud-run-nerdc-worker-${process.env.K_REVISION || randomUUID().slice(0, 8)}`;

  const requireSchedulerOidc = createNerdcOidcAuthMiddleware({
    role: 'scheduler',
    expectedServiceAccountEmail: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
    getExpectedAudience,
    verifyServiceToken: deps.verifyServiceToken,
  });

  const requireWorkerOidc = createNerdcOidcAuthMiddleware({
    role: 'worker',
    expectedServiceAccountEmail: NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerServiceAccount,
    getExpectedAudience,
    verifyServiceToken: deps.verifyServiceToken,
  });

  /**
   * POST /api/v1/internal/nerdc/acquisition/annual-trigger
   * Invoked by Cloud Scheduler (`0 2 15 8 *`, `Africa/Lagos`) via OIDC.
   * Creates or resumes a durable acquisition job and dispatches bounded Cloud Tasks.
   */
  router.post('/annual-trigger', requireSchedulerOidc, async (req: Request, res: Response) => {
    const oidcReq = req as NerdcOidcRequest;
    const principal = oidcReq.nerdcVerifiedOidcPrincipal;
    if (!principal) {
      res.status(401).json({
        success: false,
        code: 'NERDC_OIDC_TOKEN_INVALID',
        error: 'Verified OIDC scheduler identity is required.',
      });
      return;
    }

    if (req.body?.autoPublishToSchools === true) {
      res.status(403).json({
        success: false,
        code: 'NERDC_AUTO_PUBLISH_FORBIDDEN',
        error: 'Automatic publication to school instances is strictly forbidden; editorial review is mandatory.',
      });
      return;
    }

    const currentYear = new Date().getUTCFullYear();
    const rawYear = req.body?.cycleYear;
    const cycleYear =
      typeof rawYear === 'number' && Number.isInteger(rawYear) && rawYear >= 2020 && rawYear <= 2100
        ? rawYear
        : currentYear;
    const maxBatchSize =
      typeof req.body?.maxBatchSize === 'number' && Number.isInteger(req.body.maxBatchSize)
        ? req.body.maxBatchSize
        : undefined;
    const sourceIds = Array.isArray(req.body?.sourceIds)
      ? req.body.sourceIds.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
      : undefined;

    try {
      const coordinator = deps.getCoordinator();
      const result = await coordinator.handleAnnualSchedulerTrigger({
        // Strictly derived from cryptographically verified Google OIDC token
        callerServiceAccount: principal.email,
        oidcAudience: principal.audience,
        cycleYear,
        maxBatchSize,
        sourceIds,
      });

      res.status(202).json({
        success: true,
        data: {
          jobId: result.jobId,
          resumedJob: result.resumedJob,
          cycleYear,
          enqueuedCount: result.enqueuedCount,
          deduplicatedCount: result.deduplicatedCount,
          editorialReviewMandatory: true,
          autoPublishToSchoolInstances: false,
          tasks: result.tasks.map((t) => ({
            taskId: t.taskId,
            sourceId: t.sourceId,
            status: t.status,
            cloudTaskName: t.cloudTaskName,
            nextAttemptAt: t.nextAttemptAt,
          })),
        },
        correlationId: oidcReq.correlationId,
        timestamp: new Date().toISOString(),
      });
    } catch (err: unknown) {
      if (err instanceof NerdcProductionExecutionError) {
        res.status(err.httpStatus).json({
          success: false,
          code: err.code,
          error: err.message,
          correlationId: oidcReq.correlationId,
        });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const isStandbyOrUnavailable =
        message.includes('NERDC_CLOUD_TASKS_DISPATCH_DISABLED') ||
        message.includes('DATABASE_URL') ||
        message.includes('DATABASE_UNAVAILABLE') ||
        message.includes('not configured');
      res.status(isStandbyOrUnavailable ? 503 : 500).json({
        success: false,
        code: message.includes('NERDC_CLOUD_TASKS_DISPATCH_DISABLED')
          ? 'NERDC_CLOUD_TASKS_DISPATCH_DISABLED'
          : 'NERDC_ANNUAL_TRIGGER_FAILED',
        error: message,
        correlationId: oidcReq.correlationId,
      });
    }
  });

  /**
   * POST /api/v1/internal/nerdc/acquisition/worker
   * Invoked by Cloud Tasks (`nerdc-curriculum-acquisition-queue`) via OIDC.
   * Claims durable task lease and executes authoritative `CurriculumAcquisitionOrchestrator`.
   */
  router.post('/worker', requireWorkerOidc, async (req: Request, res: Response) => {
    const oidcReq = req as NerdcOidcRequest;
    const principal = oidcReq.nerdcVerifiedOidcPrincipal;
    if (!principal) {
      res.status(401).json({
        success: false,
        code: 'NERDC_OIDC_TOKEN_INVALID',
        error: 'Verified OIDC worker identity is required.',
      });
      return;
    }

    if (req.body?.autoPublishToSchools === true) {
      res.status(403).json({
        success: false,
        code: 'NERDC_AUTO_PUBLISH_FORBIDDEN',
        error: 'Automatic publication to school instances is strictly forbidden; editorial review is mandatory.',
      });
      return;
    }

    const taskId = typeof req.body?.taskId === 'string' ? req.body.taskId.trim() : '';
    if (!taskId) {
      res.status(400).json({
        success: false,
        code: 'NERDC_WORKER_TASK_ID_REQUIRED',
        error: 'Cloud Tasks worker payload must include a non-empty taskId.',
      });
      return;
    }

    const leaseDurationMs =
      typeof req.body?.leaseDurationMs === 'number' &&
      Number.isInteger(req.body.leaseDurationMs) &&
      req.body.leaseDurationMs >= 5_000 &&
      req.body.leaseDurationMs <= 900_000
        ? req.body.leaseDurationMs
        : 120_000;

    const workerId = `${workerInstancePrefix}:${randomUUID().slice(0, 8)}`;

    try {
      const coordinator = deps.getCoordinator();
      const result = await coordinator.handleWorkerTaskDelivery({
        taskId,
        workerId,
        leaseDurationMs,
        fetcher: deps.workerFetcherOverride,
        autoPublishToSchools: false,
      });

      // Return 503 for retry_scheduled so Cloud Tasks applies exponential retry backoff;
      // return 200 for succeeded, already_terminal, or dead_letter so Cloud Tasks stops redelivering.
      const statusCode = result.retryable ? 503 : 200;
      res.status(statusCode).json({
        success: !result.retryable,
        data: {
          outcome: result.outcome,
          retryable: result.retryable,
          task: result.task,
          editorialReviewMandatory: true,
          autoPublishToSchoolInstances: false,
        },
        correlationId: oidcReq.correlationId,
        timestamp: new Date().toISOString(),
      });
    } catch (err: unknown) {
      if (err instanceof NerdcProductionExecutionError) {
        res.status(err.httpStatus).json({
          success: false,
          code: err.code,
          error: err.message,
          correlationId: oidcReq.correlationId,
        });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      res.status(503).json({
        success: false,
        code: 'NERDC_WORKER_EXECUTION_FAILED',
        error: message,
        correlationId: oidcReq.correlationId,
      });
    }
  });

  return router;
}
