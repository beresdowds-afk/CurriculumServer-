import express, { type Request, type Response, type Router } from 'express';
import type {
  GenerateSchoolAssessmentRequest,
  GenerateSchoolQuestionsRequest,
  GenerateVariableQuestionsRequest,
  SchoolAssessmentCategory
} from '../../packages/shared-types/src/assessmentGeneration';
import type { DatabasePool } from '../db/postgres';
import {
  createApplicationInstancePermissionGuard,
  extractApplicationInstanceId
} from '../authorization/applicationInstanceScope';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { createAuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
type TenantPrincipal = VerifiedTenantPrincipal;
import { PostgresSchoolAssessmentRepository } from './assessmentRepository';
import { CentralTextbookRetrievalAdapter } from './centralTextbookRetrievalAdapter';
import { GeminiAssessmentClient } from './geminiAssessmentClient';
import { SchoolAssessmentGenerationService } from './assessmentGenerationService';
import { SchoolAssessmentError, type VerifiedAssessmentActor } from './assessmentTypes';
import { checkNoExaminationTenantTampering } from './examinationEcosystemContract';

type AuthorizationMiddleware = ReturnType<typeof createAuthorizationMiddleware>;

export interface SchoolAssessmentRouterDeps {
  getPool: () => DatabasePool | null;
  auth: AuthorizationMiddleware;
  rateLimiter: express.RequestHandler;
  serviceFactory?: (pool: DatabasePool | null) => {
    service: SchoolAssessmentGenerationService;
    repository: { resolveSchoolIdForInstance(principal: TenantPrincipal, instanceId: string): Promise<string> };
  };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sendAssessmentError(res: Response, err: unknown, correlationId?: string): void {
  if (err instanceof SchoolAssessmentError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  const message = err instanceof Error ? err.message : 'Unexpected assessment generation error.';
  res.status(500).json({
    success: false,
    error: message,
    code: 'INTERNAL_ASSESSMENT_ERROR',
    correlationId,
    timestamp: new Date().toISOString()
  });
}

function tenantFromReq(req: Request): TenantPrincipal | undefined {
  return (req as Request & { trustedTenantContext?: TenantPrincipal }).trustedTenantContext;
}

function actorFromReq(req: Request): AuthorizedPrincipal | undefined {
  return (req as Request & { authorizedPrincipal?: AuthorizedPrincipal }).authorizedPrincipal;
}

function instanceIdFromReq(req: Request): string {
  return (
    (req as Request & { applicationInstanceId?: string }).applicationInstanceId ||
    extractApplicationInstanceId(req)
  );
}

function assertNoTenantTampering(
  req: Request,
  verifiedTenantId: string,
  verifiedInstanceId: string,
  verifiedSchoolId?: string
): void {
  const check = checkNoExaminationTenantTampering(req, {
    tenantId: verifiedTenantId,
    applicationInstanceId: verifiedInstanceId,
    schoolId: verifiedSchoolId
  });
  if (!check.valid) {
    throw new SchoolAssessmentError(
      'FORBIDDEN',
      check.message || 'Cross-tenant or cross-instance request rejected.',
      403
    );
  }
}

export function createSchoolAssessmentRouter(deps: SchoolAssessmentRouterDeps): Router {
  const router = express.Router();
  const requireInstancePermission = (permission: string) =>
    createApplicationInstancePermissionGuard(deps.auth, permission);

  router.use('/question-bank/generate', deps.rateLimiter);
  router.use('/question-bank/variable-questions', deps.rateLimiter);
  router.use('/assessments/generate', deps.rateLimiter);
  router.use('/assessments/jobs', deps.rateLimiter);
  router.use('/assessments/papers', deps.rateLimiter);
  router.use('/assessments/usage', deps.rateLimiter);

  const buildRuntime = () => {
    const pool = deps.getPool();
    if (deps.serviceFactory) {
      return deps.serviceFactory(pool);
    }
    if (!pool) {
      throw new SchoolAssessmentError(
        'ASSESSMENT_PERSISTENCE_UNAVAILABLE',
        'PostgreSQL persistence is required for school assessment generation. File-based or in-memory fallbacks are disabled.',
        503
      );
    }
    const repository = new PostgresSchoolAssessmentRepository(pool);
    const textbookProvider = new CentralTextbookRetrievalAdapter(pool);
    const geminiClient = new GeminiAssessmentClient();
    const service = new SchoolAssessmentGenerationService(repository, textbookProvider, geminiClient);
    return { service, repository };
  };

  const resolveVerifiedActor = async (
    req: Request,
    repository: { resolveSchoolIdForInstance(principal: TenantPrincipal, instanceId: string): Promise<string> }
  ): Promise<VerifiedAssessmentActor> => {
    const tenant = tenantFromReq(req);
    const authorized = actorFromReq(req);
    if (!tenant || !authorized) {
      throw new SchoolAssessmentError('FORBIDDEN', 'Verified tenant identity is required.', 403);
    }

    const applicationInstanceId = instanceIdFromReq(req);
    if (!applicationInstanceId || !UUID_REGEX.test(applicationInstanceId)) {
      throw new SchoolAssessmentError(
        'VALIDATION_ERROR',
        'A valid school applicationInstanceId UUID is required.',
        400
      );
    }

    assertNoTenantTampering(req, tenant.tenantId, applicationInstanceId);

    const schoolId = await repository.resolveSchoolIdForInstance(tenant, applicationInstanceId);
    assertNoTenantTampering(req, tenant.tenantId, applicationInstanceId, schoolId);
    const role = authorized.roles?.[0] || tenant.role || 'teacher';
    const permissions = new Set<string>();
    for (const grant of authorized.grants || []) {
      const matchesInstance =
        grant.scopes.length === 0 ||
        grant.scopes.some(
          s =>
            s.resourceType === 'application_instance' &&
            s.resourceId.toLowerCase() === applicationInstanceId.toLowerCase()
        );
      if (matchesInstance) {
        for (const p of grant.permissions) permissions.add(p);
      }
    }

    const userId = authorized.userId || tenant.userId;
    if (!userId) {
      throw new SchoolAssessmentError('FORBIDDEN', 'Verified actor user identity is required.', 403);
    }

    return {
      tenant,
      schoolId,
      applicationInstanceId,
      userId,
      role,
      permissions
    };
  };

  // POST /api/v1/question-bank/generate — Unified textbook-grounded school question generation
  router.post(
    '/question-bank/generate',
    requireInstancePermission(PERMISSIONS.assessmentsGenerate),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const body = (req.body || {}) as GenerateSchoolQuestionsRequest;
        const result = await service.generateSchoolQuestions(actor, body, correlationId);
        res.status(201).json({
          success: true,
          ...result,
          correlationId,
          timestamp: new Date().toISOString()
        });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/question-bank/variable-questions — Textbook-grounded parallel variable forms
  router.post(
    '/question-bank/variable-questions',
    requireInstancePermission(PERMISSIONS.assessmentsGenerate),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const body = (req.body || {}) as GenerateVariableQuestionsRequest;
        const result = await service.generateVariableQuestions(actor, body, correlationId);
        res.status(201).json({
          success: true,
          ...result,
          correlationId,
          timestamp: new Date().toISOString()
        });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // PATCH /api/v1/question-bank/items/:questionId — Versioned edit (preserves published exam snapshots)
  router.patch(
    '/question-bank/items/:questionId',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const questionId = String(req.params.questionId || '').trim();
        if (!UUID_REGEX.test(questionId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid questionId UUID is required.', 400);
        }
        const updated = await service.editQuestionBankItem(actor, questionId, req.body || {});
        res.json({
          success: true,
          item: updated,
          correlationId,
          timestamp: new Date().toISOString()
        });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/assessments/generate — Generate Classroom Test, CA, Mid-Term, End-of-Term, or Mock Exam
  router.post(
    '/assessments/generate',
    requireInstancePermission(PERMISSIONS.assessmentsGenerate),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const body = (req.body || {}) as GenerateSchoolAssessmentRequest;
        const result = await service.generateSchoolAssessment(actor, body, correlationId);
        res.status(201).json({
          success: true,
          ...result,
          correlationId,
          timestamp: new Date().toISOString()
        });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // GET /api/v1/assessments/jobs — List school's durable generation jobs
  router.get(
    '/assessments/jobs',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const limit = req.query.limit ? Number(req.query.limit) : 40;
        const jobs = await service.listJobs(actor, limit);
        res.json({ success: true, jobs, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // GET /api/v1/assessments/jobs/:jobId — Inspect specific job
  router.get(
    '/assessments/jobs/:jobId',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const jobId = String(req.params.jobId || '').trim();
        if (!UUID_REGEX.test(jobId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid jobId UUID is required.', 400);
        }
        const job = await service.getJob(actor, jobId);
        res.json({ success: true, job, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/assessments/jobs/:jobId/cancel — Cancel active generation job
  router.post(
    '/assessments/jobs/:jobId/cancel',
    requireInstancePermission(PERMISSIONS.assessmentsGenerate),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const jobId = String(req.params.jobId || '').trim();
        if (!UUID_REGEX.test(jobId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid jobId UUID is required.', 400);
        }
        const job = await service.cancelJob(actor, jobId);
        res.json({ success: true, job, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/assessments/jobs/recover — Recover stale interrupted jobs after restart
  router.post(
    '/assessments/jobs/recover',
    requireInstancePermission(PERMISSIONS.assessmentsGenerate),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const staleMinutes = Number((req.body as Record<string, unknown> | undefined)?.staleMinutes || 5);
        const recovered = await service.recoverInterruptedJobs(actor, staleMinutes);
        res.json({ success: true, recovered, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/assessments/jobs/:jobId/resume — Resume recoverable job preserving committed questions
  router.post(
    '/assessments/jobs/:jobId/resume',
    requireInstancePermission(PERMISSIONS.assessmentsGenerate),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const jobId = String(req.params.jobId || '').trim();
        if (!UUID_REGEX.test(jobId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid jobId UUID is required.', 400);
        }
        const resumed = await service.resumeGenerationJob(actor, jobId);
        res.json({ success: true, ...resumed, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // GET /api/v1/assessments/papers — Filtered listing of school-owned assessment papers
  router.get(
    '/assessments/papers',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const exams = await service.listExams(actor, {
          ...(typeof req.query.subjectReferenceId === 'string' ? { subjectReferenceId: req.query.subjectReferenceId } : {}),
          ...(typeof req.query.classGradeName === 'string' ? { classGradeName: req.query.classGradeName } : {}),
          ...(typeof req.query.assessmentCategory === 'string'
            ? { assessmentCategory: req.query.assessmentCategory as SchoolAssessmentCategory }
            : {})
        });
        res.json({ success: true, exams, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // GET /api/v1/assessments/exams/:examId — Read school-owned exam metadata
  router.get(
    '/assessments/exams/:examId',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const examId = String(req.params.examId || '').trim();
        if (!UUID_REGEX.test(examId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid examId UUID is required.', 400);
        }
        const exam = await service.getExam(actor, examId);
        res.json({ success: true, exam, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/assessments/exams/:examId/review — Moderate / approve / reject school exam
  router.post(
    '/assessments/exams/:examId/review',
    requireInstancePermission(PERMISSIONS.assessmentsReview),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const examId = String(req.params.examId || '').trim();
        if (!UUID_REGEX.test(examId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid examId UUID is required.', 400);
        }
        const body = (req.body || {}) as { decision?: string; notes?: string };
        const decision = body.decision;
        if (
          decision !== 'submitted' &&
          decision !== 'approved' &&
          decision !== 'rejected' &&
          decision !== 'changes_requested'
        ) {
          throw new SchoolAssessmentError(
            'VALIDATION_ERROR',
            'decision must be one of submitted, approved, rejected, changes_requested.',
            400
          );
        }
        const exam = await service.reviewExam(actor, examId, decision, String(body.notes || ''));
        res.json({ success: true, exam, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/assessments/exams/:examId/validate-composition — 11-point strict composition validation
  router.post(
    '/assessments/exams/:examId/validate-composition',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const examId = String(req.params.examId || '').trim();
        if (!UUID_REGEX.test(examId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid examId UUID is required.', 400);
        }
        const validation = await service.validateExamCompositionForExam(actor, examId, req.body || {});
        res.status(validation.valid ? 200 : 422).json({
          success: validation.valid,
          validation,
          correlationId,
          timestamp: new Date().toISOString()
        });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/assessments/exams/:examId/revisions — Create draft revision from published exam without mutating immutable snapshot
  router.post(
    '/assessments/exams/:examId/revisions',
    requireInstancePermission(PERMISSIONS.assessmentsGenerate),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const examId = String(req.params.examId || '').trim();
        if (!UUID_REGEX.test(examId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid examId UUID is required.', 400);
        }
        const revision = await service.createExamRevision(actor, examId, req.body || {});
        res.status(201).json({ success: true, exam: revision, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // POST /api/v1/assessments/exams/:examId/publish — Publish immutable examination snapshot
  router.post(
    '/assessments/exams/:examId/publish',
    requireInstancePermission(PERMISSIONS.assessmentsPublish),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const examId = String(req.params.examId || '').trim();
        if (!UUID_REGEX.test(examId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid examId UUID is required.', 400);
        }
        const notes =
          typeof (req.body as Record<string, unknown> | undefined)?.notes === 'string'
            ? String((req.body as Record<string, unknown>).notes)
            : undefined;
        const snapshot = await service.publishExamSnapshot(actor, examId, notes);
        res.status(201).json({ success: true, snapshot, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // GET /api/v1/assessments/exams/:examId/student-view — Student-safe immutable snapshot (NO answer keys!)
  router.get(
    '/assessments/exams/:examId/student-view',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const examId = String(req.params.examId || '').trim();
        if (!UUID_REGEX.test(examId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid examId UUID is required.', 400);
        }
        const snapshot = await service.getStudentSafeSnapshot(actor, examId);
        res.json({ success: true, snapshot, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // GET /api/v1/assessments/exams/:examId/printable — Official printable examination paper strictly from published snapshot (NO answer keys!)
  const handlePrintableExamPaper = async (req: Request, res: Response) => {
    const correlationId = (req as unknown as { correlationId?: string }).correlationId;
    try {
      const { service, repository } = buildRuntime();
      const actor = await resolveVerifiedActor(req, repository);
      const examId = String(req.params.examId || '').trim();
      if (!UUID_REGEX.test(examId)) {
        throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid examId UUID is required.', 400);
      }
      const source = (req.method === 'POST' ? req.body || {} : req.query || {}) as Record<string, unknown>;
      const variantRaw = String(source.paperVariant || 'A').toUpperCase();
      const paperVariant = (variantRaw === 'B' || variantRaw === 'C' || variantRaw === 'D' ? variantRaw : 'A') as
        | 'A'
        | 'B'
        | 'C'
        | 'D';
      const includeOmrSheet =
        source.includeOmrSheet === undefined
          ? true
          : source.includeOmrSheet === true || String(source.includeOmrSheet).toLowerCase() === 'true';

      const printableDocument = await service.getPrintableExamPaper(actor, examId, {
        paperVariant,
        includeOmrSheet,
        ...(typeof source.schoolName === 'string' ? { schoolName: source.schoolName } : {}),
        ...(typeof source.schoolAddress === 'string' ? { schoolAddress: source.schoolAddress } : {}),
        ...(typeof source.schoolMotto === 'string' ? { schoolMotto: source.schoolMotto } : {}),
        ...(typeof source.centerCode === 'string' ? { centerCode: source.centerCode } : {}),
        ...(typeof source.principalName === 'string' ? { principalName: source.principalName } : {}),
        ...(typeof source.subjectTeacherName === 'string' ? { subjectTeacherName: source.subjectTeacherName } : {})
      });
      res.json({ success: true, printableDocument, correlationId, timestamp: new Date().toISOString() });
    } catch (err) {
      sendAssessmentError(res, err, correlationId);
    }
  };

  router.get(
    '/assessments/exams/:examId/printable',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    handlePrintableExamPaper
  );

  router.post(
    '/assessments/exams/:examId/printable',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    handlePrintableExamPaper
  );

  // GET /api/v1/assessments/exams/:examId/marking-scheme — Confidential staff-only marking scheme & answer keys
  router.get(
    '/assessments/exams/:examId/marking-scheme',
    requireInstancePermission(PERMISSIONS.assessmentsMarkingSchemeRead),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const examId = String(req.params.examId || '').trim();
        if (!UUID_REGEX.test(examId)) {
          throw new SchoolAssessmentError('VALIDATION_ERROR', 'Valid examId UUID is required.', 400);
        }
        const snapshot = await service.getConfidentialMarkingScheme(actor, examId);
        res.json({
          success: true,
          examId,
          snapshotId: snapshot.id,
          snapshotSha256: snapshot.snapshotSha256,
          answerKeys: snapshot.answerKeys || [],
          markingSchemes: snapshot.markingSchemes || [],
          textbookReferences: snapshot.textbookReferences,
          approvalHistory: snapshot.approvalHistory,
          correlationId,
          timestamp: new Date().toISOString()
        });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  // GET /api/v1/assessments/usage — Per-school AI usage & token attribution summary
  router.get(
    '/assessments/usage',
    requireInstancePermission(PERMISSIONS.assessmentsUsageRead),
    async (req: Request, res: Response) => {
      const correlationId = (req as unknown as { correlationId?: string }).correlationId;
      try {
        const { service, repository } = buildRuntime();
        const actor = await resolveVerifiedActor(req, repository);
        const usage = await service.getUsageSummary(actor);
        res.json({ success: true, usage, correlationId, timestamp: new Date().toISOString() });
      } catch (err) {
        sendAssessmentError(res, err, correlationId);
      }
    }
  );

  return router;
}
