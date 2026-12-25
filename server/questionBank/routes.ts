import express, { type Request, type Response } from 'express';
import type { CentralAiGatewayService } from '../ai/gatewayService';
import type { AuthenticatedAiCaller } from '../ai/types';
import { createApplicationInstancePermissionGuard, extractApplicationInstanceId } from '../authorization/applicationInstanceScope';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { createAuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import { InstanceQuestionBankError } from './instanceQuestionBankRepository';
import type { InstanceQuestionBankService } from './instanceQuestionBankService';
import type { SchoolAssessmentGenerationService } from '../assessments/assessmentGenerationService';
import { SchoolAssessmentError } from '../assessments/assessmentTypes';
import { checkNoExaminationTenantTampering } from '../assessments/examinationEcosystemContract';
import type { VerifiedTenantPrincipal as TenantPrincipal } from '../db/tenantContext';

type AuthorizationMiddleware = ReturnType<typeof createAuthorizationMiddleware>;

export interface QuestionBankRouterDeps {
  getService: () => InstanceQuestionBankService;
  auth: AuthorizationMiddleware;
  rateLimiter: express.RequestHandler;
  centralAiGatewayService?: CentralAiGatewayService;
  buildGatewayCallerFromTenantReq?: (req: Request) => AuthenticatedAiCaller;
  sendAiGatewayError?: (res: Response, err: unknown, correlationId?: string) => void;
  getSchoolAssessmentRuntime?: () => {
    service: SchoolAssessmentGenerationService;
    resolveSchoolId: (principal: TenantPrincipal, instanceId: string) => Promise<string>;
  } | null;
}

function actorFromReq(req: Request): AuthorizedPrincipal | undefined {
  return (req as Request & { authorizedPrincipal?: AuthorizedPrincipal }).authorizedPrincipal;
}

function instanceIdFromReq(req: Request): string {
  return (req as Request & { applicationInstanceId?: string }).applicationInstanceId || extractApplicationInstanceId(req);
}

function tenantFromReq(req: Request): TenantPrincipal {
  if (!req.trustedTenantContext) {
    throw new InstanceQuestionBankError('FORBIDDEN', 'Verified tenant context is required.');
  }
  return req.trustedTenantContext;
}

function handleInstanceQuestionBankError(req: Request, res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof InstanceQuestionBankError) {
    const status =
      err.code === 'NOT_FOUND' ? 404 :
      err.code === 'FORBIDDEN' ? 403 :
      err.code === 'CONFLICT' ? 409 :
      err.code === 'UNAPPROVED_QUESTIONS_BLOCKED' || err.code === 'INELIGIBLE_QUESTIONS_BLOCKED' ? 422 :
      typeof err.details?.statusCode === 'number' ? err.details.statusCode :
      400;
    res.status(status).json({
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
    code: 'INSTANCE_QUESTION_BANK_UNAVAILABLE',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

export function createQuestionBankRouter(deps: QuestionBankRouterDeps): express.Router {
  const router = express.Router();
  const requireInstancePermission = (permission: string) =>
    createApplicationInstancePermissionGuard(deps.auth, permission);

  const rejectTenantTampering: express.RequestHandler = (req, res, next) => {
    const tenant = req.trustedTenantContext;
    const instanceId = instanceIdFromReq(req);
    if (tenant && instanceId) {
      const check = checkNoExaminationTenantTampering(req, {
        tenantId: tenant.tenantId,
        applicationInstanceId: instanceId
      });
      if (!check.valid) {
        res.status(403).json({
          success: false,
          error: check.message || 'Cross-tenant or cross-instance tampering rejected.',
          code: 'FORBIDDEN',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
    }
    next();
  };

  router.use('/question-bank', deps.rateLimiter, rejectTenantTampering);
  router.use('/assessment-blueprints', deps.rateLimiter, rejectTenantTampering);
  router.use('/assessments/exams', deps.rateLimiter, rejectTenantTampering);
  router.use('/assessments/records', deps.rateLimiter, rejectTenantTampering);

  router.get(
    '/question-bank/categories',
    requireInstancePermission(PERMISSIONS.questionBankRead),
    async (req: Request, res: Response) => {
      try {
        const categories = await deps.getService().listCategories(tenantFromReq(req), instanceIdFromReq(req));
        res.json({ success: true, total: categories.length, categories });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to list question bank categories');
      }
    }
  );

  router.post(
    '/question-bank/categories',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const { name, description, subjectReferenceId } = req.body ?? {};
        if (!name || typeof name !== 'string') {
          res.status(400).json({ success: false, error: 'Category name is required', code: 'VALIDATION_ERROR' });
          return;
        }
        const category = await deps.getService().createCategory(
          tenantFromReq(req),
          instanceIdFromReq(req),
          { name, description, subjectReferenceId },
          actorFromReq(req)
        );
        res.status(201).json({ success: true, category });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to create question category');
      }
    }
  );

  router.patch(
    '/question-bank/categories/:id',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const { name, description, subjectReferenceId } = req.body ?? {};
        const category = await deps.getService().updateCategory(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.id,
          { name, description, subjectReferenceId },
          actorFromReq(req)
        );
        res.json({ success: true, category });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to update question category');
      }
    }
  );

  router.get(
    '/question-bank',
    requireInstancePermission(PERMISSIONS.questionBankRead),
    async (req: Request, res: Response) => {
      try {
        const {
          subjectId,
          subjectReferenceId,
          classGrade,
          questionType,
          reviewStatus,
          difficulty,
          categoryId,
          includeArchived
        } = req.query;
        const questions = await deps.getService().listQuestions(
          tenantFromReq(req),
          instanceIdFromReq(req),
          {
            subjectReferenceId: (subjectReferenceId || subjectId) as string,
            classGradeName: classGrade as string,
            questionType: questionType as string,
            reviewStatus: reviewStatus as string,
            difficulty: difficulty as string,
            categoryId: categoryId as string,
            includeArchived: includeArchived === 'true'
          }
        );
        res.json({ success: true, total: questions.length, questions });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to load instance question bank');
      }
    }
  );

  router.post(
    '/question-bank',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const payload = req.body ?? {};
        const subjectReferenceId = payload.subjectReferenceId || payload.subjectId;
        if (!payload.stem || !subjectReferenceId || typeof payload.correctAnswer !== 'string' || !payload.correctAnswer.trim()) {
          res.status(400).json({
            success: false,
            error: 'Missing required question parameters: stem, subjectReferenceId, correctAnswer',
            code: 'VALIDATION_ERROR'
          });
          return;
        }
        const saved = await deps.getService().createQuestion(
          tenantFromReq(req),
          instanceIdFromReq(req),
          {
            id: payload.id,
            categoryId: payload.categoryId,
            subjectReferenceId,
            classGradeName: payload.classGrade || payload.classGradeName || 'JSS 1',
            curriculumVersionId: payload.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024',
            topicReferenceId: payload.topicId || payload.topicReferenceId || 'general',
            learningObjectiveIds: payload.learningObjectiveIds || [],
            questionType: payload.questionType || 'objective',
            stem: payload.stem,
            options: payload.options,
            correctAnswer: payload.correctAnswer,
            explanation: payload.explanation || '',
            markingRubric: payload.markingRubric,
            marks: payload.marks ?? 2,
            difficulty: payload.difficulty || 'Medium',
            cognitiveDemand: payload.cognitiveDemand || 'Application',
            sourceType: payload.sourceType || 'teacher_authored',
            sourceReference: payload.sourceReference,
            creationMethod: payload.creationMethod || 'manual',
            reviewStatus: payload.reviewStatus || 'pending_review',
            metadata: payload.metadata
          },
          actorFromReq(req)
        );
        res.status(201).json({ success: true, question: saved });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to save question');
      }
    }
  );

  router.post(
    '/question-bank/items/:id/submit',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const updated = await deps.getService().submitQuestionForReview(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.id,
          actorFromReq(req)
        );
        res.json({ success: true, question: updated });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to submit question for review');
      }
    }
  );

  router.post(
    '/question-bank/items/:id/review',
    requireInstancePermission(PERMISSIONS.questionBankReview),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const body = req.body ?? {};
        const reviewStatus = body.reviewStatus ?? body.decision;
        const reason = typeof body.reason === 'string'
          ? body.reason
          : typeof body.notes === 'string'
          ? body.notes
          : undefined;
        const tenant = tenantFromReq(req);
        const updated = await deps.getService().reviewQuestion(
          tenant,
          instanceIdFromReq(req),
          id,
          reviewStatus,
          actorFromReq(req),
          reason
        );
        TamperEvidentAuditService.logPlatformAction({
          actor: tenant.email || tenant.userId || 'school_curator',
          actorRole: tenant.role,
          tenantId: tenant.tenantId,
          action:
            reviewStatus === 'approved'
              ? 'question_item_approved'
              : reviewStatus === 'rejected'
              ? 'question_item_rejected'
              : reviewStatus === 'withdrawn'
              ? 'question_item_withdrawn'
              : 'question_item_reviewed',
          target: `question:${id}`,
          result: 'SUCCESS',
          outcome: 'SUCCESS',
          resourceType: 'instance_question_item',
          resourceId: id,
          details: `School Question ${id} updated to status '${reviewStatus}'`,
          ipAddress: req.ip || '127.0.0.1'
        });
        res.json({ success: true, question: updated, item: updated });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to review question item');
      }
    }
  );

  router.post(
    '/question-bank/items/:id/archive',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
        const question = await deps.getService().archiveQuestion(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.id,
          reason,
          actorFromReq(req)
        );
        res.json({ success: true, archived: true, question });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to archive question item');
      }
    }
  );

  router.delete(
    '/question-bank/items/:id',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
        const result = await deps.getService().deleteOrArchiveQuestion(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.id,
          actorFromReq(req),
          reason
        );
        if (!result.found) {
          res.status(404).json({ success: false, error: 'Question not found', code: 'NOT_FOUND' });
          return;
        }
        res.json({
          success: true,
          deleted: result.deleted,
          archived: result.archived,
          ...(result.question ? { question: result.question } : {})
        });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to delete question item');
      }
    }
  );

  router.post(
    '/question-bank/seed-past-questions',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const list = await deps.getService().seedStarterPastQuestions(
          tenantFromReq(req),
          instanceIdFromReq(req),
          actorFromReq(req)
        );
        res.json({ success: true, total: list.length, questions: list });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to seed instance past questions');
      }
    }
  );

  router.post(
    '/question-bank/seed-theory-questions',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const list = await deps.getService().seedStarterTheoryQuestions(
          tenantFromReq(req),
          instanceIdFromReq(req),
          actorFromReq(req)
        );
        res.json({ success: true, total: list.length, questions: list });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to seed instance theory questions');
      }
    }
  );

  router.post(
    '/question-bank/seed-practical-questions',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const list = await deps.getService().seedStarterPracticalQuestions(
          tenantFromReq(req),
          instanceIdFromReq(req),
          actorFromReq(req)
        );
        res.json({ success: true, total: list.length, questions: list });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to seed instance practical questions');
      }
    }
  );

  const handleGenerate = (questionKind: 'practical' | 'theory' | 'objective') => async (req: Request, res: Response) => {
    const correlationId = req.correlationId as string | undefined;
    try {
      const { subjectName, subjectId, classGrade, topic, topicId, chapterId, sectionId, curriculumVersionId, count, questionType, idempotencyKey } = req.body ?? {};
      const resolvedSubject = subjectId || subjectName;
      if (!resolvedSubject || !classGrade) {
        res.status(400).json({
          success: false,
          error: 'Missing required parameters: subjectName (or subjectId) and classGrade',
          code: 'VALIDATION_ERROR'
        });
        return;
      }

      // Preferred production path: textbook-grounded, cross-school-unique SchoolAssessmentGenerationService
      const assessmentRuntime = deps.getSchoolAssessmentRuntime?.();
      if (assessmentRuntime) {
        const tenant = tenantFromReq(req);
        const instanceId = instanceIdFromReq(req);
        const authorized = actorFromReq(req);
        const schoolId = await assessmentRuntime.resolveSchoolId(tenant, instanceId);
        const permissions = new Set<string>();
        for (const grant of authorized?.grants || []) {
          const matchesInstance =
            grant.scopes.length === 0 ||
            grant.scopes.some(
              s =>
                s.resourceType === 'application_instance' &&
                s.resourceId.toLowerCase() === instanceId.toLowerCase()
            );
          if (matchesInstance) {
            for (const p of grant.permissions) permissions.add(p);
          }
        }
        // question_bank.manage callers on legacy generate-* endpoints are granted generation right
        permissions.add(PERMISSIONS.assessmentsGenerate);
        const effectiveType =
          questionKind === 'theory'
            ? (questionType || 'theory')
            : questionKind;

        const outcome = await assessmentRuntime.service.generateSchoolQuestions(
          {
            tenant,
            schoolId,
            applicationInstanceId: instanceId,
            userId: authorized?.userId || tenant?.userId || 'teacher',
            role: authorized?.roles?.[0] || tenant?.role || 'teacher',
            permissions
          },
          {
            subjectReferenceId: String(resolvedSubject),
            classGradeName: String(classGrade),
            ...(curriculumVersionId ? { curriculumVersionId: String(curriculumVersionId) } : {}),
            ...(topicId || topic ? { topicReferenceId: String(topicId || topic) } : {}),
            ...(chapterId ? { chapterId: String(chapterId) } : {}),
            ...(sectionId ? { sectionId: String(sectionId) } : {}),
            questionType: effectiveType,
            count: Number(count || (questionKind === 'objective' ? 3 : 2)),
            ...(idempotencyKey ? { idempotencyKey: String(idempotencyKey) } : {})
          },
          correlationId
        );

        res.json({
          success: true,
          count: outcome.questions.length,
          questions: outcome.questions,
          job: outcome.job,
          textbookGrounding: outcome.textbookGrounding,
          uniquenessReport: outcome.uniquenessReport,
          reviewRequired: true,
          correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }

      if (!deps.centralAiGatewayService || !deps.buildGatewayCallerFromTenantReq || !deps.sendAiGatewayError) {
        res.status(503).json({ success: false, error: 'AI generation service unavailable', code: 'AI_GATEWAY_UNAVAILABLE' });
        return;
      }
      const caller = deps.buildGatewayCallerFromTenantReq(req);
      const effectiveType = questionKind === 'theory' ? (questionType || 'theory') : questionKind;
      const { createHash, randomBytes } = await import('node:crypto');
      const schoolVariationSeed = createHash('sha256')
        .update(`${caller.tenantId || 'tenant'}:${caller.applicationInstanceId || 'instance'}:${Date.now()}:${randomBytes(8).toString('hex')}`)
        .digest('hex')
        .slice(0, 24);
      const gatewayResult = await deps.centralAiGatewayService.execute<{ questions: Array<Record<string, unknown>> }>({
        caller,
        envelope: {
          applicationId: 'SCHOOL_INSTANCE',
          capability: 'SCHOOL_QUESTION_BANK_GENERATION',
          taskType: 'question_bank_items',
          tenantId: caller.tenantId || undefined,
          applicationInstanceId: caller.applicationInstanceId || undefined,
          payload: {
            subjectName: resolvedSubject,
            classGrade,
            topic: topic || (questionKind === 'practical' ? 'Laboratory Practical' : questionKind === 'objective' ? 'General Core Topics' : 'Core Curriculum'),
            count: count || (questionKind === 'objective' ? 3 : 2),
            questionType: effectiveType,
            schoolVariationSeed,
            originalityDirective: `Generate original, school-specific assessment items uniquely tailored for instance variation ${schoolVariationSeed}. Do not reuse canned questions verbatim.`
          },
          correlationId
        }
      });

      const qbService = deps.getService();
      const createdItems: Array<Awaited<ReturnType<typeof qbService.createQuestion>>> = [];
      const tenant = tenantFromReq(req);
      const instanceId = instanceIdFromReq(req);
      const actor = actorFromReq(req);
      for (const rawItem of gatewayResult.data.questions || []) {
        const item = rawItem as Record<string, unknown>;
        const saved = await qbService.createQuestion(tenant, instanceId, {
          subjectReferenceId: subjectId || subjectName,
          classGradeName: classGrade,
          topicReferenceId: topic || (questionKind === 'practical' ? 'practical-general' : 'general'),
          questionType: effectiveType,
          stem: String(item.stem || ''),
          ...(questionKind === 'objective' ? { options: item.options as Parameters<typeof qbService.createQuestion>[2]['options'] } : {}),
          correctAnswer: String(item.correctAnswer || (questionKind === 'objective' ? 'A' : 'See model answer')),
          explanation: String(item.explanation || ''),
          ...(questionKind !== 'objective' ? { markingRubric: (Array.isArray(item.markingRubric) ? item.markingRubric : []) as Parameters<typeof qbService.createQuestion>[2]['markingRubric'] } : {}),
          marks: questionKind === 'objective' ? 2 : (typeof item.marks === 'number' ? item.marks : (questionKind === 'practical' ? 10 : 8)),
          difficulty: String(item.difficulty || 'Medium') as Parameters<typeof qbService.createQuestion>[2]['difficulty'],
          cognitiveDemand: String(item.cognitiveDemand || (questionKind === 'practical' ? 'Analysis' : 'Application')),
          sourceType: 'ai_practice',
          sourceReference: `Central AI Gateway Question Bank Generator (seed:${schoolVariationSeed})`,
          creationMethod: 'ai_assisted',
          reviewStatus: 'pending_review',
          metadata: {
            schoolVariationSeed,
            aiGatewayRequestId: gatewayResult.requestId
          }
        }, actor);
        createdItems.push(saved);
      }
      const originalityFingerprintSha256 = createHash('sha256')
        .update(createdItems.map(q => q.stem.trim().toLowerCase()).sort().join('||'))
        .digest('hex');
      res.json({
        success: true,
        count: createdItems.length,
        questions: createdItems,
        reviewRequired: true,
        schoolVariationSeed,
        originalityFingerprintSha256,
        gatewayRequestId: gatewayResult.requestId,
        routing: gatewayResult.routing,
        usage: gatewayResult.usage
      });
    } catch (err) {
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
      if (err instanceof Error && err.name === 'AiGatewayError' && deps.sendAiGatewayError) {
        deps.sendAiGatewayError(res, err, correlationId);
        return;
      }
      handleInstanceQuestionBankError(req, res, err, `Failed to generate ${questionKind} questions`);
    }
  };

  // --- Curated Versioned Sample Examination Paper Seed Datasets (Explicit Opt-In) ---
  router.get(
    '/question-bank/seed-datasets',
    requireInstancePermission(PERMISSIONS.questionBankRead),
    async (_req: Request, res: Response) => {
      try {
        const datasets = deps.getService().listSeedDatasets();
        res.json({ success: true, total: datasets.length, datasets });
      } catch (err) {
        handleInstanceQuestionBankError(_req, res, err, 'Failed to load curated sample datasets');
      }
    }
  );

  router.get(
    '/question-bank/seed-datasets/installations',
    requireInstancePermission(PERMISSIONS.questionBankRead),
    async (req: Request, res: Response) => {
      try {
        const installations = await deps.getService().listSeedDatasetInstallations(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.query.limit ? Number(req.query.limit) : undefined
        );
        res.json({ success: true, total: installations.length, installations });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to load seed dataset installation history');
      }
    }
  );

  router.post(
    '/question-bank/seed-datasets/:datasetId/install',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const body = req.body ?? {};
        const result = await deps.getService().installSeedDataset(
          tenantFromReq(req),
          instanceIdFromReq(req),
          {
            datasetId: req.params.datasetId,
            dryRun: Boolean(body.dryRun),
            subjects: Array.isArray(body.subjects) ? body.subjects : undefined,
            classGrades: Array.isArray(body.classGrades) ? body.classGrades : undefined,
            questionTypes: Array.isArray(body.questionTypes) ? body.questionTypes : undefined,
            itemKeys: Array.isArray(body.itemKeys) ? body.itemKeys : undefined,
            idempotencyKey:
              typeof body.idempotencyKey === 'string'
                ? body.idempotencyKey
                : typeof req.headers['idempotency-key'] === 'string'
                ? req.headers['idempotency-key']
                : undefined,
            allowUpgradeUnmodified: Boolean(body.allowUpgradeUnmodified)
          },
          actorFromReq(req)
        );
        res.status(result.dryRun || result.idempotentReplay ? 200 : 201).json({
          success: true,
          installation: result
        });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to install curated sample dataset');
      }
    }
  );

  // --- Production-Grade Bulk Sample-Paper Import (CSV, XLSX, JSON) ---
  router.post(
    '/question-bank/bulk-import/preview',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const body = req.body ?? {};
        const format = typeof body.format === 'string'
          ? body.format
          : Array.isArray(body.items)
          ? 'json'
          : '';
        const preview = await deps.getService().previewBulkImport(
          tenantFromReq(req),
          instanceIdFromReq(req),
          {
            format,
            fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
            content: typeof body.content === 'string' ? body.content : undefined,
            contentBase64: typeof body.contentBase64 === 'string' ? body.contentBase64 : undefined,
            items: Array.isArray(body.items) ? body.items : undefined,
            fieldMapping: body.fieldMapping && typeof body.fieldMapping === 'object' ? body.fieldMapping : undefined,
            defaultSubjectReferenceId:
              typeof body.defaultSubjectReferenceId === 'string' ? body.defaultSubjectReferenceId : undefined,
            defaultClassGradeName:
              typeof body.defaultClassGradeName === 'string' ? body.defaultClassGradeName : undefined,
            defaultCurriculumVersionId:
              typeof body.defaultCurriculumVersionId === 'string' ? body.defaultCurriculumVersionId : undefined
          },
          actorFromReq(req)
        );
        res.json({ success: true, preview });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to preview bulk question import');
      }
    }
  );

  router.get(
    '/question-bank/bulk-import/batches',
    requireInstancePermission(PERMISSIONS.questionBankRead),
    async (req: Request, res: Response) => {
      try {
        const batches = await deps.getService().listBulkImportBatches(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.query.limit ? Number(req.query.limit) : undefined
        );
        res.json({ success: true, total: batches.length, batches });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to load bulk import batch history');
      }
    }
  );

  router.post(
    '/question-bank/bulk-import',
    requireInstancePermission(PERMISSIONS.questionBankManage),
    async (req: Request, res: Response) => {
      try {
        const body = req.body ?? {};
        const format = typeof body.format === 'string'
          ? body.format
          : Array.isArray(body.items)
          ? 'json'
          : '';
        const result = await deps.getService().commitBulkImport(
          tenantFromReq(req),
          instanceIdFromReq(req),
          {
            format,
            fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
            content: typeof body.content === 'string' ? body.content : undefined,
            contentBase64: typeof body.contentBase64 === 'string' ? body.contentBase64 : undefined,
            items: Array.isArray(body.items) ? body.items : undefined,
            fieldMapping: body.fieldMapping && typeof body.fieldMapping === 'object' ? body.fieldMapping : undefined,
            defaultSubjectReferenceId:
              typeof body.defaultSubjectReferenceId === 'string' ? body.defaultSubjectReferenceId : undefined,
            defaultClassGradeName:
              typeof body.defaultClassGradeName === 'string' ? body.defaultClassGradeName : undefined,
            defaultCurriculumVersionId:
              typeof body.defaultCurriculumVersionId === 'string' ? body.defaultCurriculumVersionId : undefined,
            mode: body.mode === 'partial_verified' ? 'partial_verified' : 'atomic',
            idempotencyKey:
              typeof body.idempotencyKey === 'string'
                ? body.idempotencyKey
                : typeof req.headers['idempotency-key'] === 'string'
                ? req.headers['idempotency-key']
                : undefined
          },
          actorFromReq(req)
        );
        res.status(result.idempotentReplay ? 200 : 201).json({
          success: true,
          batch: result,
          total: result.totalRows,
          accepted: result.insertedRows,
          duplicatesSkipped: result.skippedDuplicateRows,
          rejected: result.rejectedRows,
          questions: result.insertedQuestions,
          errors: result.rowReport.filter(r => r.status === 'rejected')
        });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to bulk import questions');
      }
    }
  );

  router.post('/question-bank/generate-practical', requireInstancePermission(PERMISSIONS.questionBankManage), handleGenerate('practical'));
  router.post('/question-bank/generate-theory', requireInstancePermission(PERMISSIONS.questionBankManage), handleGenerate('theory'));
  router.post('/question-bank/generate-objective', requireInstancePermission(PERMISSIONS.questionBankManage), handleGenerate('objective'));

  router.get(
    '/assessment-blueprints',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      try {
        const blueprints = await deps.getService().listBlueprints(tenantFromReq(req), instanceIdFromReq(req));
        res.json({ success: true, blueprints });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to load assessment blueprints');
      }
    }
  );

  router.post(
    '/assessment-blueprints',
    requireInstancePermission(PERMISSIONS.assessmentsManage),
    async (req: Request, res: Response) => {
      try {
        const payload = req.body ?? {};
        const blueprint = await deps.getService().createBlueprint(
          tenantFromReq(req),
          instanceIdFromReq(req),
          {
            title: payload.title,
            subjectReferenceId: payload.subjectReferenceId || payload.subjectId,
            classGradeName: payload.classGradeName || payload.classGrade,
            term: payload.term || 'Term 1',
            curriculumVersionId: payload.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024',
            assessmentType: payload.assessmentType || 'exam',
            questionFormatsCount: payload.questionFormatsCount || {},
            totalMarks: Number(payload.totalMarks || 100),
            difficultyMix: payload.difficultyMix || {},
            timeAllowanceMinutes: payload.timeAllowanceMinutes,
            allowVerifiedPastQuestions: payload.allowVerifiedPastQuestions,
            allowAiPracticeQuestions: payload.allowAiPracticeQuestions,
            completedTopicsOnly: payload.completedTopicsOnly,
            selectedTopicIds: payload.selectedTopicIds,
            scopeAuthorizationId: payload.scopeAuthorizationId,
            selectedObjectiveIds: payload.selectedObjectiveIds,
            sourceDeliveryIds: payload.sourceDeliveryIds,
            authorizedTeacherUserId: payload.authorizedTeacherUserId,
            academicSession: payload.academicSession,
            section: payload.section
          },
          actorFromReq(req)
        );
        res.status(201).json({ success: true, blueprint });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to create assessment blueprint');
      }
    }
  );

  router.post(
    '/assessment-blueprints/:blueprintId/construct-exam',
    requireInstancePermission(PERMISSIONS.assessmentsManage),
    async (req: Request, res: Response) => {
      try {
        const body = req.body ?? {};
        const result = await deps.getService().constructExamFromBlueprint(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.params.blueprintId,
          {
            examCode: typeof body.examCode === 'string' ? body.examCode : undefined,
            title: typeof body.title === 'string' ? body.title : undefined,
            academicSession: typeof body.academicSession === 'string' ? body.academicSession : undefined,
            durationMinutes: typeof body.durationMinutes === 'number' ? body.durationMinutes : undefined,
            instructions: Array.isArray(body.instructions) ? body.instructions : undefined,
            strictComposition: Boolean(body.strictComposition)
          },
          actorFromReq(req)
        );
        res.status(201).json({
          success: true,
          exam: result.exam,
          blueprint: result.blueprint,
          selectedQuestions: result.selectedQuestions,
          shortfallWarnings: result.shortfallWarnings
        });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to construct examination from blueprint');
      }
    }
  );

  router.get(
    '/assessments/exams',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      try {
        const exams = await deps.getService().listExamConfigurations(tenantFromReq(req), instanceIdFromReq(req));
        res.json({ success: true, exams });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to list exam configurations');
      }
    }
  );

  router.post(
    '/assessments/exams',
    requireInstancePermission(PERMISSIONS.assessmentsManage),
    async (req: Request, res: Response) => {
      try {
        const exam = await deps.getService().createExamConfiguration(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.body ?? {},
          actorFromReq(req)
        );
        res.status(201).json({ success: true, exam });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to create exam configuration');
      }
    }
  );

  router.get(
    '/assessments/records',
    requireInstancePermission(PERMISSIONS.assessmentsRead),
    async (req: Request, res: Response) => {
      try {
        const records = await deps.getService().listAssessmentRecords(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.query.examConfigurationId as string | undefined
        );
        res.json({ success: true, records });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to list assessment records');
      }
    }
  );

  router.post(
    '/assessments/records',
    requireInstancePermission(PERMISSIONS.assessmentsManage),
    async (req: Request, res: Response) => {
      try {
        const record = await deps.getService().recordAssessmentSubmission(
          tenantFromReq(req),
          instanceIdFromReq(req),
          req.body ?? {},
          actorFromReq(req)
        );
        res.status(201).json({ success: true, record });
      } catch (err) {
        handleInstanceQuestionBankError(req, res, err, 'Failed to persist assessment record');
      }
    }
  );

  return router;
}
