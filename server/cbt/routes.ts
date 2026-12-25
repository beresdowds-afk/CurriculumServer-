import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { resolveApplicationInstanceIdFromRequest } from '../features/featureLifecycleService';
import { checkNoExaminationTenantTampering } from '../assessments/examinationEcosystemContract';
import { CbtLockdownError, SecureCbtLockdownService } from './cbtLockdownService';

function sendCbtError(req: Request, res: Response, err: unknown): void {
  if (err instanceof CbtLockdownError) {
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
    code: 'CBT_SERVICE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Secure CBT Lockdown service unavailable.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

export interface CreateCbtRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

export function createCbtLockdownRouter(options: CreateCbtRouterOptions): Router {
  const router = express.Router();

  const getService = () => {
    const pool = options.getPool();
    if (!pool) {
      throw new CbtLockdownError('SECRET_UNAVAILABLE', 'PostgreSQL persistence is not configured.', 503);
    }
    return new SecureCbtLockdownService(pool);
  };

  router.use('/cbt', (req: Request, res: Response, next) => {
    const principal = req.trustedTenantContext as VerifiedTenantPrincipal | undefined;
    if (principal) {
      let instanceId = '';
      try {
        instanceId = resolveApplicationInstanceIdFromRequest(req);
      } catch {
        // Defer missing instanceId handling to route handler
      }
      if (instanceId) {
        const check = checkNoExaminationTenantTampering(req, {
          tenantId: principal.tenantId,
          applicationInstanceId: instanceId
        });
        if (!check.valid) {
          res.status(403).json({
            success: false,
            code: 'FORBIDDEN',
            error: check.message || 'Cross-tenant or cross-instance tampering rejected.',
            correlationId: req.correlationId,
            timestamp: new Date().toISOString()
          });
          return;
        }
      }
    }
    next();
  });

  router.get(
    '/cbt/exams',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtExamsRead),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const exams = await getService().listExams(principal, resolveApplicationInstanceIdFromRequest(req));
        res.json({ success: true, exams });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/exams',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtExamsManage),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const exam = await getService().createExam(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          title: String(body.title || ''),
          subjectId: String(body.subjectId || ''),
          subjectName: String(body.subjectName || ''),
          classId: typeof body.classId === 'string' ? body.classId : undefined,
          academicSession: String(body.academicSession || '2026/2027'),
          term: String(body.term || 'First Term'),
          durationMinutes: Number(body.durationMinutes || 60),
          passMark: Number(body.passMark ?? 50),
          scheduledStartAt: String(body.scheduledStartAt || new Date().toISOString()),
          scheduledEndAt: String(body.scheduledEndAt || new Date(Date.now() + 7200000).toISOString()),
          questions: Array.isArray(body.questions) ? body.questions : undefined,
          questionIds: Array.isArray(body.questionIds) ? body.questionIds.map(String) : undefined,
          examSnapshotId: typeof body.examSnapshotId === 'string' ? body.examSnapshotId : undefined,
          examConfigurationId: typeof body.examConfigurationId === 'string' ? body.examConfigurationId : undefined,
          eligibleStudentIds: Array.isArray(body.eligibleStudentIds) ? body.eligibleStudentIds.map(String) : [],
          requiresDualApproval: typeof body.requiresDualApproval === 'boolean' ? body.requiresDualApproval : undefined
        });
        res.status(201).json({ success: true, exam });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/exams/from-snapshot',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtExamsManage),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const exam = await getService().createExamFromPublishedSnapshot(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          examSnapshotId: typeof body.examSnapshotId === 'string' ? body.examSnapshotId : undefined,
          examConfigurationId: typeof body.examConfigurationId === 'string' ? body.examConfigurationId : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          subjectName: typeof body.subjectName === 'string' ? body.subjectName : undefined,
          classId: typeof body.classId === 'string' ? body.classId : undefined,
          passMark: typeof body.passMark === 'number' ? body.passMark : undefined,
          scheduledStartAt: String(body.scheduledStartAt || new Date().toISOString()),
          scheduledEndAt: String(body.scheduledEndAt || new Date(Date.now() + 7200000).toISOString()),
          eligibleStudentIds: Array.isArray(body.eligibleStudentIds) ? body.eligibleStudentIds.map(String) : [],
          requiresDualApproval: typeof body.requiresDualApproval === 'boolean' ? body.requiresDualApproval : undefined
        });
        res.status(201).json({ success: true, exam });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/exams/:examId/approve',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtExamsApprove),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().approveAndReleaseExam(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          examId: req.params.examId,
          decision: body.decision === 'rejected' ? 'rejected' : 'approved',
          notes: typeof body.notes === 'string' ? body.notes : undefined
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/sessions/start',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtSessionsAttempt),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const session = await getService().startOrResumeCandidateSession(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          examId: String(body.examId || ''),
          studentId: String(body.studentId || ''),
          deviceFingerprint: String(body.deviceFingerprint || ''),
          kioskModeAttested: body.kioskModeAttested === 'managed_kiosk_attested' ? 'managed_kiosk_attested' : 'standard_browser'
        });
        res.status(201).json({ success: true, ...session });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.put(
    '/cbt/sessions/:sessionId/answers',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtSessionsAttempt),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().autosaveAnswer(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          sessionId: req.params.sessionId,
          sessionToken: String(body.sessionToken || req.headers['x-cbt-session-token'] || ''),
          questionId: String(body.questionId || ''),
          selectedOption: typeof body.selectedOption === 'string' ? body.selectedOption : undefined,
          writtenResponse: typeof body.writtenResponse === 'string' ? body.writtenResponse : undefined,
          flaggedByStudent: Boolean(body.flaggedByStudent),
          clientSequence: typeof body.clientSequence === 'number' ? body.clientSequence : 0
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/sessions/:sessionId/incidents',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtSessionsAttempt),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().recordLockdownIncident(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          sessionId: req.params.sessionId,
          sessionToken:
            typeof body.sessionToken === 'string'
              ? body.sessionToken
              : typeof req.headers['x-cbt-session-token'] === 'string'
              ? req.headers['x-cbt-session-token']
              : undefined,
          eventType: String(body.eventType || 'tab_switch') as Parameters<ReturnType<typeof getService>['recordLockdownIncident']>[1]['eventType'],
          details: (body.details && typeof body.details === 'object' ? body.details : {}) as Record<string, unknown>
        });
        res.status(201).json({ success: true, ...result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/sessions/:sessionId/submit',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtSessionsAttempt),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const idempotencyKey =
          typeof body.idempotencyKey === 'string'
            ? body.idempotencyKey
            : typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key']
            : '';
        const sessionToken =
          typeof body.sessionToken === 'string'
            ? body.sessionToken
            : typeof req.headers['x-cbt-session-token'] === 'string'
            ? req.headers['x-cbt-session-token']
            : undefined;
        const result = await getService().submitSession(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          sessionId: req.params.sessionId,
          sessionToken,
          idempotencyKey,
          submissionMode: String(body.submissionMode || 'candidate_submit') as Parameters<ReturnType<typeof getService>['submitSession']>[1]['submissionMode']
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.get(
    '/cbt/invigilator/sessions',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtInvigilateManage),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const sessions = await getService().listInvigilatorSessions(
          principal,
          resolveApplicationInstanceIdFromRequest(req),
          typeof req.query.examId === 'string' ? req.query.examId : undefined
        );
        res.json({ success: true, sessions });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/invigilator/sessions/:sessionId/actions',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtInvigilateManage),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().invigilatorAction(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          sessionId: req.params.sessionId,
          actionType: String(body.actionType || '') as Parameters<ReturnType<typeof getService>['invigilatorAction']>[1]['actionType'],
          extraMinutes: typeof body.extraMinutes === 'number' ? body.extraMinutes : undefined,
          reason: String(body.reason || '')
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/marking/:examId/publish',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtResultsPublish),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().markAndPublishResults(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          examId: req.params.examId,
          subjectiveGrades: Array.isArray(body.subjectiveGrades) ? body.subjectiveGrades : [],
          publish: body.publish !== false
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  // --- Staged Marking, Moderation, Separation-of-Duties Approval, Publication, Student Results & Appeals ---
  router.get(
    '/cbt/exams/:examId/results',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtResultsPublish),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const results = await getService().listExamResultsForStaff(
          principal,
          resolveApplicationInstanceIdFromRequest(req),
          req.params.examId
        );
        res.json({ success: true, total: results.length, results });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.get(
    '/cbt/exams/:examId/my-result',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtExamsRead),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const result = await getService().getStudentPublishedResult(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          examId: req.params.examId,
          studentId: typeof req.query.studentId === 'string' ? req.query.studentId : undefined
        });
        res.json({ success: true, result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/exams/:examId/submissions/:submissionId/mark',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtResultsPublish),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().markSubmission(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          examId: req.params.examId,
          submissionId: req.params.submissionId,
          rubricBreakdown: Array.isArray(body.rubricBreakdown) ? body.rubricBreakdown : undefined,
          subjectiveScore: typeof body.subjectiveScore === 'number' ? body.subjectiveScore : undefined,
          examinerNotes: typeof body.examinerNotes === 'string' ? body.examinerNotes : undefined,
          studentName: typeof body.studentName === 'string' ? body.studentName : undefined,
          studentEmail: typeof body.studentEmail === 'string' ? body.studentEmail : undefined
        });
        res.status(201).json({ success: true, result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/results/:resultId/moderate',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtResultsPublish),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const result = await getService().moderateSubmission(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          resultRecordId: req.params.resultId,
          moderationAdjustment: Number(body.moderationAdjustment || 0),
          moderatorNotes: String(body.moderatorNotes || '')
        });
        res.json({ success: true, result });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/exams/:examId/results/approve',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtExamsApprove),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const outcome = await getService().approveExamResults(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          examId: req.params.examId,
          approvalNotes: typeof body.approvalNotes === 'string' ? body.approvalNotes : undefined
        });
        res.json({ success: true, ...outcome });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/exams/:examId/results/publish-approved',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtResultsPublish),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const outcome = await getService().publishApprovedResults(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          examId: req.params.examId
        });
        res.json({ success: true, ...outcome });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/results/:resultId/appeals',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtExamsRead),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const appeal = await getService().submitResultAppeal(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          resultRecordId: req.params.resultId,
          reason: String(body.reason || '')
        });
        res.status(201).json({ success: true, appeal });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.post(
    '/cbt/appeals/:appealId/resolve',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtResultsPublish),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, unknown>;
        const outcome = await getService().resolveResultAppeal(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          appealId: req.params.appealId,
          decision: body.decision === 'upheld_score_changed' ? 'upheld_score_changed' : 'dismissed',
          revisedScore: typeof body.revisedScore === 'number' ? body.revisedScore : undefined,
          resolutionNotes: String(body.resolutionNotes || '')
        });
        res.json({ success: true, ...outcome });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  router.get(
    '/cbt/exams/:examId/results/audit',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.cbtResultsPublish),
    async (req: Request, res: Response) => {
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const auditLogs = await getService().listExamResultAuditLogs(
          principal,
          resolveApplicationInstanceIdFromRequest(req),
          req.params.examId
        );
        res.json({ success: true, total: auditLogs.length, auditLogs });
      } catch (err) {
        sendCbtError(req, res, err);
      }
    }
  );

  return router;
}
