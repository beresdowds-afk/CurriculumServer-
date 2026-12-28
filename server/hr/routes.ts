import express, { type Request, type Response, type Router } from 'express';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import { createSlidingWindowRateLimiter } from '../sharedServices/rateLimiter';
import { HrManagementError, HrManagementService } from './hrManagementService';

export interface HrRouterDependencies {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: AuthorizationMiddleware;
  serviceOverride?: HrManagementService;
}

function sendOk(req: Request, res: Response, data: unknown, status = 200): void {
  res.status(status).json({
    success: true,
    data,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

function sendErr(req: Request, res: Response, err: unknown): void {
  const correlationId = req.correlationId;
  if (err instanceof HrManagementError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
      details: err.details,
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  if (err instanceof Error && err.message === 'FORBIDDEN') {
    res.status(403).json({
      success: false,
      error: 'Insufficient school-local HR permissions.',
      code: 'FORBIDDEN',
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(500).json({
    success: false,
    error: 'An unexpected HR service error occurred.',
    code: 'HR_INTERNAL_ERROR',
    correlationId,
    timestamp: new Date().toISOString()
  });
}

function resolveInstanceId(req: Request, tenant?: VerifiedTenantPrincipal): string {
  const fromQuery = typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId.trim() : '';
  const fromHeader = typeof req.headers['x-application-instance-id'] === 'string' ? req.headers['x-application-instance-id'].trim() : '';
  const fromBody = typeof req.body?.applicationInstanceId === 'string' ? req.body.applicationInstanceId.trim() : '';
  const candidates = [fromQuery, fromHeader, fromBody].filter(Boolean);
  if (new Set(candidates).size > 1) {
    throw new HrManagementError('CONFLICTING_INSTANCE_ID', 'Conflicting applicationInstanceId parameters.', 400);
  }
  return candidates[0] || tenant?.applicationInstanceId || '';
}

export function createHrManagementRouter(deps: HrRouterDependencies): {
  router: Router;
  getService: () => HrManagementService;
} {
  const router = express.Router();
  let cached: HrManagementService | undefined = deps.serviceOverride;

  const getService = (): HrManagementService => {
    if (!cached) {
      const pool = deps.getPool();
      if (!pool) {
        throw new HrManagementError('DATABASE_UNAVAILABLE', 'HR persistence is temporarily unavailable.', 503);
      }
      cached = new HrManagementService({ pool });
    }
    return cached;
  };

  const requirePublicRateLimit = createSlidingWindowRateLimiter({
    serviceLabel: 'cf_hr_public_recruitment_portal',
    windowMs: 60_000,
    maxRequests: 40,
    keyGenerator: req =>
      `hr-public:${req.ip || 'unknown'}:${req.params.applicationInstanceId || 'any'}`
  });

  // =========================================================================
  // 1. PUBLIC SCHOOL RECRUITMENT PORTAL (Isolated from School Employee Auth)
  // =========================================================================
  router.get('/hr/public/:applicationInstanceId/portal', requirePublicRateLimit, async (req, res) => {
    try {
      const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
      const data = await getService().getPublicRecruitmentPortal(tenantId, req.params.applicationInstanceId);
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/public/:applicationInstanceId/applications', requirePublicRateLimit, async (req, res) => {
    try {
      const data = await getService().submitPublicApplication({
        ...req.body,
        applicationInstanceId: req.params.applicationInstanceId
      });
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/public/:applicationInstanceId/applications/track', requirePublicRateLimit, async (req, res) => {
    try {
      const data = await getService().trackPublicApplication({
        tenantId: String(req.body?.tenantId || ''),
        applicationInstanceId: req.params.applicationInstanceId,
        referenceNumber: String(req.body?.referenceNumber || ''),
        trackingSecret: String(req.body?.trackingSecret || '')
      });
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/public/:applicationInstanceId/applications/withdraw', requirePublicRateLimit, async (req, res) => {
    try {
      const data = await getService().withdrawPublicApplication({
        tenantId: String(req.body?.tenantId || ''),
        applicationInstanceId: req.params.applicationInstanceId,
        referenceNumber: String(req.body?.referenceNumber || ''),
        trackingSecret: String(req.body?.trackingSecret || '')
      });
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  // =========================================================================
  // 2. AUTHENTICATED SCHOOL-LOCAL HR SUITE (School Session + Local RBAC ONLY)
  // =========================================================================
  const auth = deps.authorizationMiddleware;

  router.get('/hr/config', auth.requirePermission(PERMISSIONS.hrConfigRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().getSchoolHrConfig(tenant, actor, resolveInstanceId(req, tenant));
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.patch('/hr/config', auth.requirePermission(PERMISSIONS.hrConfigManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().updateSchoolHrConfig(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/campaigns', auth.requirePermission(PERMISSIONS.hrRecruitmentManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().createCampaign(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/vacancies', auth.requirePermission(PERMISSIONS.hrRecruitmentRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().listVacancies(tenant, actor, resolveInstanceId(req, tenant));
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/vacancies', auth.requirePermission(PERMISSIONS.hrRecruitmentManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().createVacancy(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.patch('/hr/vacancies/:vacancyId/status', auth.requirePermission(PERMISSIONS.hrRecruitmentManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().updateVacancyStatus(
        tenant,
        actor,
        resolveInstanceId(req, tenant),
        req.params.vacancyId,
        req.body?.status
      );
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/applications', auth.requirePermission(PERMISSIONS.hrApplicantsRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const vacancyId = typeof req.query.vacancyId === 'string' ? req.query.vacancyId : undefined;
      const data = await getService().listApplications(tenant, actor, resolveInstanceId(req, tenant), vacancyId);
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/applications/:applicationId/stage', auth.requirePermission(PERMISSIONS.hrApplicantsManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().advanceApplicationStage(
        tenant,
        actor,
        resolveInstanceId(req, tenant),
        req.params.applicationId,
        req.body || {}
      );
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/interviews', auth.requirePermission(PERMISSIONS.hrInterviewsManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().scheduleInterview(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/interviews/:interviewId/assessments', auth.requirePermission(PERMISSIONS.hrInterviewsAssess), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().submitInterviewAssessment(tenant, actor, resolveInstanceId(req, tenant), {
        ...(req.body || {}),
        interviewId: req.params.interviewId
      });
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/offers', auth.requirePermission(PERMISSIONS.hrAppointmentsApprove), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().issueEmploymentOffer(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/offers/:offerId/onboard', auth.requirePermission(PERMISSIONS.hrEmployeesManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().respondAndOnboardOffer(
        tenant,
        actor,
        resolveInstanceId(req, tenant),
        req.params.offerId,
        req.body || {}
      );
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/employees', auth.requirePermission(PERMISSIONS.hrEmployeesRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().listEmployees(tenant, actor, resolveInstanceId(req, tenant), 'full');
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/directory', auth.requirePermission(PERMISSIONS.hrDirectoryRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().listEmployees(tenant, actor, resolveInstanceId(req, tenant), 'directory');
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/documents', auth.requirePermission(PERMISSIONS.hrDocumentsRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const staffId = typeof req.query.staffId === 'string' ? req.query.staffId : undefined;
      const data = await getService().listEmployeeDocuments(tenant, actor, resolveInstanceId(req, tenant), staffId);
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/documents', auth.requirePermission(PERMISSIONS.hrDocumentsManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().uploadEmployeeDocument(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/documents/:documentId/rescan', auth.requirePermission(PERMISSIONS.hrDocumentsManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().rescanQuarantinedDocument(
        tenant,
        actor,
        resolveInstanceId(req, tenant),
        req.params.documentId,
        req.body || {}
      );
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/documents/:documentId/download', auth.requirePermission(PERMISSIONS.hrDocumentsRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().authorizeEmployeeDocumentDownload(
        tenant,
        actor,
        resolveInstanceId(req, tenant),
        req.params.documentId
      );
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/lifecycle/transitions', auth.requirePermission(PERMISSIONS.hrLifecycleManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().recordEmploymentTransition(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/lifecycle/contracts', auth.requirePermission(PERMISSIONS.hrLifecycleManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().createEmploymentContract(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/lifecycle/leave', auth.requirePermission(PERMISSIONS.hrLifecycleManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().recordLeaveRequest(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/lifecycle/training', auth.requirePermission(PERMISSIONS.hrLifecycleManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().recordTrainingRecord(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/lifecycle/appraisals', auth.requirePermission(PERMISSIONS.hrConfidentialManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().recordPerformanceAppraisal(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/lifecycle/disciplinary', auth.requirePermission(PERMISSIONS.hrConfidentialManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().recordDisciplinaryAction(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/lifecycle/separations', auth.requirePermission(PERMISSIONS.hrLifecycleManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().separateEmployee(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/assignments', auth.requirePermission(PERMISSIONS.hrAssignmentsApprove), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().assignStaffResponsibility(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.put('/hr/communications/channels', auth.requirePermission(PERMISSIONS.hrCommunicationsManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().configureCommunicationChannel(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/communications/send', auth.requirePermission(PERMISSIONS.hrCommunicationsManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().sendSchoolHrCommunication(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/communications/retry', auth.requirePermission(PERMISSIONS.hrCommunicationsManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().retryScheduledHrCommunications(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/communications/logs', auth.requirePermission(PERMISSIONS.hrCommunicationsManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().listCommunicationLogs(tenant, actor, resolveInstanceId(req, tenant));
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/reports', auth.requirePermission(PERMISSIONS.hrReportsRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().generateHrReports(tenant, actor, resolveInstanceId(req, tenant));
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.get('/hr/audit', auth.requirePermission(PERMISSIONS.hrAuditRead), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().listAuditLogs(tenant, actor, resolveInstanceId(req, tenant));
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  // Teacher & Staff Lifecycle — Resignation & Retirement Applications (Mandatory Principal Approval)
  router.get('/hr/separations/applications', auth.activeMembership, async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().listSeparationApplications(tenant, actor, resolveInstanceId(req, tenant));
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/separations/applications', auth.activeMembership, async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().submitSeparationApplication(tenant, actor, resolveInstanceId(req, tenant), req.body || {});
      sendOk(req, res, data, 201);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/separations/applications/:applicationId/clearance', auth.requirePermission(PERMISSIONS.hrLifecycleManage), async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().processSeparationClearance(
        tenant,
        actor,
        resolveInstanceId(req, tenant),
        req.params.applicationId,
        req.body || {}
      );
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  router.post('/hr/separations/applications/:applicationId/principal-decision', auth.activeMembership, async (req, res) => {
    try {
      const tenant = req.trustedTenantContext as VerifiedTenantPrincipal;
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      const data = await getService().decideSeparationApplicationByPrincipal(
        tenant,
        actor,
        resolveInstanceId(req, tenant),
        req.params.applicationId,
        {
          decision: req.body?.decision === 'rejected' ? 'rejected' : 'approved',
          decisionNotes: typeof req.body?.decisionNotes === 'string' ? req.body.decisionNotes : undefined
        }
      );
      sendOk(req, res, data);
    } catch (err) {
      sendErr(req, res, err);
    }
  });

  return { router, getService };
}
