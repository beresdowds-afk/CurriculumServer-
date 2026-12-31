import express, { type Request, type Response, type Router } from 'express';
import type { DatabasePool } from '../db/postgres';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import { resolveApplicationInstanceIdFromRequest } from '../features/featureLifecycleService';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { CentralAiGatewayService } from './gatewayService';
import { AiAdvisorAndAdminService } from './advisorAndAdminService';
import { AiGatewayError, type AuthenticatedAiCaller } from './types';

export interface CreateAiAdvisorAndPlatformAdminRouterOptions {
  getPool?: () => DatabasePool | undefined;
  pool?: DatabasePool | null;
  authorizationMiddleware: AuthorizationMiddleware;
  centralAiGateway: CentralAiGatewayService;
  buildGatewayCallerFromTenantReq?: (req: Request) => AuthenticatedAiCaller;
}

export type CreateAiAdvisorAndAdminRouterOptions = CreateAiAdvisorAndPlatformAdminRouterOptions;

function toPrincipal(req: Request): VerifiedTenantPrincipal {
  const principal = req.trustedTenantContext as VerifiedTenantPrincipal | undefined;
  if (!principal) {
    throw new AiGatewayError(
      'UNAUTHENTICATED',
      'A verified tenant or control-plane principal is required.',
      401
    );
  }
  return principal;
}

function toCaller(
  req: Request,
  buildGatewayCallerFromTenantReq?: (req: Request) => AuthenticatedAiCaller
): AuthenticatedAiCaller {
  if (buildGatewayCallerFromTenantReq) {
    return buildGatewayCallerFromTenantReq(req);
  }
  const principal = toPrincipal(req);
  const authorized = req.authorizedPrincipal;
  const isPlatformAdmin = principal.role === 'super_admin' || Boolean(req.platformPrincipal);
  return {
    callerType: isPlatformAdmin ? 'platform_admin' : 'tenant_user',
    authSource: isPlatformAdmin ? 'control_plane_token' : 'session_token',
    userId: principal.userId || principal.email || 'authenticated-user',
    email: principal.email || '',
    role: principal.role,
    tenantId: isPlatformAdmin ? null : principal.tenantId,
    schoolId: null,
    applicationInstanceId:
      resolveApplicationInstanceIdFromRequest(req) || principal.applicationInstanceId || null,
    sessionId: principal.sessionId,
    permissions: authorized
      ? Array.from(new Set(authorized.grants.flatMap(g => g.permissions)))
      : req.platformPrincipal
        ? [...req.platformPrincipal.permissions]
        : [],
    verifiedPrincipal: principal,
    authorizedPrincipal: authorized
  };
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof AiGatewayError) {
    res.status(err.httpStatus).json({ error: err.code, message: err.message, details: err.details });
    return;
  }
  const message = err instanceof Error ? err.message : 'Unexpected AI service error.';
  res.status(500).json({ error: 'INTERNAL_ERROR', message });
}

export function createAiAdvisorAndPlatformAdminRouter(
  options: CreateAiAdvisorAndPlatformAdminRouterOptions
): Router {
  const router = express.Router();
  const getService = (): AiAdvisorAndAdminService => {
    const pool = options.getPool ? options.getPool() : options.pool ?? undefined;
    if (!pool) {
      throw new AiGatewayError(
        'PROVIDER_UNAVAILABLE',
        'PostgreSQL persistence is required for AI administration.',
        503
      );
    }
    return new AiAdvisorAndAdminService(pool, options.centralAiGateway);
  };

  // --- School AI Curriculum Advisor (mounted under /api/v1) ---
  router.get(
    '/ai-advisor/config',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiGatewayRead),
    async (req, res) => {
      try {
        const instanceId = resolveApplicationInstanceIdFromRequest(req);
        const config = await getService().getSchoolAiConfig(toPrincipal(req), instanceId);
        res.json({ config });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.put(
    '/ai-advisor/config',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiSchoolConfigManage),
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const instanceId = resolveApplicationInstanceIdFromRequest(req);
        const config = await getService().upsertSchoolAiConfig(toPrincipal(req), {
          applicationInstanceId: instanceId,
          schoolId: String(body.schoolId || ''),
          curriculumStandard: body.curriculumStandard as 'NERDC' | 'WAEC' | 'NECO' | 'CAMBRIDGE' | 'CUSTOM',
          defaultModelTier: body.defaultModelTier as 'fast' | 'standard' | 'reasoning',
          monthlyTokenBudget: body.monthlyTokenBudget !== undefined ? Number(body.monthlyTokenBudget) : undefined,
          softCapPercent: body.softCapPercent !== undefined ? Number(body.softCapPercent) : undefined,
          requireTeacherReviewForLessonDrafts:
            body.requireTeacherReviewForLessonDrafts !== undefined
              ? Boolean(body.requireTeacherReviewForLessonDrafts)
              : undefined,
          enableStudentPolicyTutor:
            body.enableStudentPolicyTutor !== undefined ? Boolean(body.enableStudentPolicyTutor) : undefined,
          requireParentConsentForMinorTutoring:
            body.requireParentConsentForMinorTutoring !== undefined
              ? Boolean(body.requireParentConsentForMinorTutoring)
              : undefined
        });
        res.json({ config });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/ai-advisor/assist',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiCurriculumGenerate),
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().executeCurriculumAssist(
          toPrincipal(req),
          toCaller(req, options.buildGatewayCallerFromTenantReq),
          {
            applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
            taskType: String(body.taskType || 'lesson_note') as
              | 'lesson_note'
              | 'scheme_of_work'
              | 'adaptive_remedial'
              | 'curriculum_tutor',
            subject: String(body.subject || ''),
            classGrade: String(body.classGrade || ''),
            topic: String(body.topic || ''),
            additionalContext: body.additionalContext ? String(body.additionalContext) : undefined,
            idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : undefined
          }
        );
        res.json(result);
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/ai-advisor/student-tutor',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiTutorUse),
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().executeStudentTutor(
          toPrincipal(req),
          toCaller(req, options.buildGatewayCallerFromTenantReq),
          {
            applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
            subject: String(body.subject || ''),
            topic: String(body.topic || ''),
            question: String(body.question || ''),
            studentIsMinor: body.studentIsMinor !== undefined ? Boolean(body.studentIsMinor) : true,
            parentConsentConfirmed: Boolean(body.parentConsentConfirmed)
          }
        );
        res.json(result);
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.get(
    '/ai-advisor/usage',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.aiGatewayRead),
    async (req, res) => {
      try {
        const instanceId = resolveApplicationInstanceIdFromRequest(req);
        const cfg = await getService().getSchoolAiConfig(toPrincipal(req), instanceId);
        const effectiveBudget =
          cfg?.authorizedCommercialTokenCap != null
            ? Math.min(cfg.monthlyTokenBudget, cfg.authorizedCommercialTokenCap)
            : cfg?.monthlyTokenBudget ?? 1_000_000;
        const usage = await getService().getSchoolUsageSummary(
          toPrincipal(req),
          instanceId,
          effectiveBudget,
          cfg?.softCapPercent ?? 85
        );
        res.json({ usage });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  // --- Platform AI Administration (super_admin control-plane only, mounted under /api/v1) ---
  router.get(
    '/platform/ai/models',
    options.authorizationMiddleware.platformAdministrator,
    async (_req, res) => {
      try {
        const models = getService().listRegisteredModels();
        res.json({ models });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.get(
    '/platform/ai/provider',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const provider = await getService().getPlatformProviderConfig(toPrincipal(req));
        res.json({ provider });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.put(
    '/platform/ai/provider',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const provider = await getService().updatePlatformProviderConfig(toPrincipal(req), {
          enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
          defaultFastModel: body.defaultFastModel ? String(body.defaultFastModel) : undefined,
          defaultStandardModel: body.defaultStandardModel ? String(body.defaultStandardModel) : undefined,
          defaultReasoningModel: body.defaultReasoningModel ? String(body.defaultReasoningModel) : undefined,
          fallbackModel: body.fallbackModel ? String(body.fallbackModel) : undefined,
          fallbackEnabled: body.fallbackEnabled !== undefined ? Boolean(body.fallbackEnabled) : undefined,
          globalRateLimitRpm: body.globalRateLimitRpm !== undefined ? Number(body.globalRateLimitRpm) : undefined,
          globalDailyRequestLimit:
            body.globalDailyRequestLimit !== undefined ? Number(body.globalDailyRequestLimit) : undefined,
          globalMonthlyTokenLimit:
            body.globalMonthlyTokenLimit !== undefined ? Number(body.globalMonthlyTokenLimit) : undefined,
          estimatedCostPer1kInputUsd:
            body.estimatedCostPer1kInputUsd !== undefined ? Number(body.estimatedCostPer1kInputUsd) : undefined,
          estimatedCostPer1kOutputUsd:
            body.estimatedCostPer1kOutputUsd !== undefined ? Number(body.estimatedCostPer1kOutputUsd) : undefined,
          reason: body.reason ? String(body.reason) : undefined
        });
        res.json({ provider });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/platform/ai/provider/probe',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const probe = await getService().probePlatformProviderHealth(toPrincipal(req), {
          liveInferenceProbe: Boolean(body.liveInferenceProbe),
          modelId: body.modelId ? String(body.modelId) : undefined
        });
        res.status(probe.healthy ? 200 : 503).json({ probe });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/platform/ai/emergency-shutdown',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const provider = await getService().setEmergencyShutdown(toPrincipal(req), {
          shutdown: Boolean(body.shutdown),
          reason: String(body.reason || '')
        });
        res.json({ provider });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.put(
    '/platform/ai/models/:modelId/status',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const provider = await getService().setModelAvailability(toPrincipal(req), {
          modelId: String(req.params.modelId || ''),
          enabled: Boolean(body.enabled),
          reason: String(body.reason || '')
        });
        res.json({ provider });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.put(
    '/platform/ai/capabilities/:capabilityId/status',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const provider = await getService().setCapabilityAvailability(toPrincipal(req), {
          capabilityId: String(req.params.capabilityId || ''),
          enabled: Boolean(body.enabled),
          reason: String(body.reason || '')
        });
        res.json({ provider });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/platform/ai/schools/:tenantId/instances/:instanceId/activate',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().activateSchoolAi(toPrincipal(req), {
          tenantId: String(req.params.tenantId),
          applicationInstanceId: String(req.params.instanceId),
          schoolId: String(body.schoolId || ''),
          applicationId: (body.applicationId as 'CURRICULUM_FLOW' | 'SCHOOL_INSTANCE' | undefined) || 'SCHOOL_INSTANCE',
          authorizedMonthlyTokenCap: Number(body.authorizedMonthlyTokenCap || 1_000_000),
          initialSchoolTokenBudget:
            body.initialSchoolTokenBudget !== undefined ? Number(body.initialSchoolTokenBudget) : undefined,
          dailyRequestLimit: body.dailyRequestLimit !== undefined ? Number(body.dailyRequestLimit) : undefined,
          monthlyRequestLimit: body.monthlyRequestLimit !== undefined ? Number(body.monthlyRequestLimit) : undefined,
          maxConcurrentRequests:
            body.maxConcurrentRequests !== undefined ? Number(body.maxConcurrentRequests) : undefined,
          allowedModels: Array.isArray(body.allowedModels) ? body.allowedModels.map(String) : undefined,
          idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : undefined
        });
        res.status(result.idempotentReplay ? 200 : 201).json({ activation: result });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/platform/ai/schools/:tenantId/instances/:instanceId/suspend',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().suspendSchoolAi(toPrincipal(req), {
          tenantId: String(req.params.tenantId),
          applicationInstanceId: String(req.params.instanceId),
          reason: String(body.reason || '')
        });
        res.json({ suspension: result });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/platform/ai/schools/:tenantId/instances/:instanceId/restore',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().restoreSchoolAi(toPrincipal(req), {
          tenantId: String(req.params.tenantId),
          applicationInstanceId: String(req.params.instanceId),
          schoolId: String(body.schoolId || ''),
          approvalReference: String(body.approvalReference || ''),
          reason: String(body.reason || 'Approved restoration')
        });
        res.json({ restoration: result });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/platform/ai/schools/:tenantId/instances/:instanceId/revoke',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().revokeSchoolAi(toPrincipal(req), {
          tenantId: String(req.params.tenantId),
          applicationInstanceId: String(req.params.instanceId),
          reason: String(body.reason || '')
        });
        res.json({ revocation: result });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.get(
    '/platform/ai/schools/:tenantId/instances/:instanceId/status',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const status = await getService().getSchoolAiStatus(toPrincipal(req), {
          tenantId: String(req.params.tenantId),
          applicationInstanceId: String(req.params.instanceId)
        });
        res.json({ status });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.put(
    '/platform/ai/schools/:tenantId/instances/:instanceId/commercial-cap',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const updated = await getService().updateSchoolCommercialTokenCap(toPrincipal(req), {
          tenantId: String(req.params.tenantId),
          applicationInstanceId: String(req.params.instanceId),
          authorizedMonthlyTokenCap: Number(body.authorizedMonthlyTokenCap),
          reason: String(body.reason || '')
        });
        res.json({ commercialCap: updated });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.post(
    '/platform/ai/schools/:tenantId/instances/:instanceId/reconcile-subscription',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const status = String(body.subscriptionStatus || '') as
          | 'active'
          | 'grace_period'
          | 'suspended'
          | 'expired'
          | 'cancelled'
          | 'revoked';
        if (!['active', 'grace_period', 'suspended', 'expired', 'cancelled', 'revoked'].includes(status)) {
          throw new AiGatewayError('VALIDATION_ERROR', `Unsupported subscriptionStatus '${status}'.`, 400);
        }
        const reconciliation = await getService().reconcileSchoolSubscriptionAiState(toPrincipal(req), {
          tenantId: String(req.params.tenantId),
          applicationInstanceId: String(req.params.instanceId),
          subscriptionId: body.subscriptionId ? String(body.subscriptionId) : null,
          subscriptionStatus: status,
          reason: String(body.reason || '')
        });
        res.json({ reconciliation });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.get(
    '/platform/ai/usage',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const analytics = await getService().getPlatformAiUsageAnalytics(toPrincipal(req));
        res.json(analytics);
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.get(
    '/platform/ai/usage/by-school',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const limit = req.query.limit ? Number(req.query.limit) : 50;
        const schools = await getService().getPlatformUsageBySchool(toPrincipal(req), limit);
        res.json({ schools });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  router.get(
    '/platform/ai/audit-logs',
    options.authorizationMiddleware.platformAdministrator,
    async (req, res) => {
      try {
        const limit = req.query.limit ? Number(req.query.limit) : 50;
        const logs = await getService().listPlatformAdminAuditLogs(toPrincipal(req), limit);
        res.json({ logs });
      } catch (err) {
        handleError(res, err);
      }
    }
  );

  return router;
}

export const createAiAdvisorAndAdminRouter = createAiAdvisorAndPlatformAdminRouter;
