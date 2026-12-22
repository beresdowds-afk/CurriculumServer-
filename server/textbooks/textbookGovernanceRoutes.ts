import { Router, type Request, type RequestHandler, type Response } from 'express';
import type {
  TextbookPolicyScopeLevel,
  UpsertTextbookPolicyRequest
} from '../../packages/shared-types/src/textbookGovernance';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { CentralTextbookError } from './centralTextbookRepository';
import type { CentralTextbookService } from './centralTextbookService';

function mapGovernanceError(err: unknown): { status: number; code: string; message: string } {
  if (err instanceof CentralTextbookError) {
    const status =
      err.code === 'NOT_FOUND'
        ? 404
        : err.code === 'FORBIDDEN'
          ? 403
          : err.code === 'CONFLICT' || err.code === 'APPROVAL_REQUIRED'
            ? 409
            : 400;
    return { status, code: err.code, message: err.message };
  }
  const message = err instanceof Error ? err.message : 'Textbook governance service unavailable';
  const isDbUnavailable = /PostgreSQL|DATABASE_URL|connection|ECONNREFUSED|not configured/i.test(message);
  return {
    status: isDbUnavailable ? 503 : 500,
    code: isDbUnavailable ? 'TEXTBOOK_GOVERNANCE_DB_UNAVAILABLE' : 'TEXTBOOK_GOVERNANCE_ERROR',
    message
  };
}

function getSuperAdminPrincipal(req: Request, res: Response): VerifiedTenantPrincipal | null {
  const principal = req.trustedTenantContext as VerifiedTenantPrincipal | undefined;
  if (!principal || principal.role !== 'super_admin') {
    res.status(403).json({
      success: false,
      error: 'Super Admin control-plane authorization is required for textbook generation governance.',
      code: 'FORBIDDEN',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return null;
  }
  return principal;
}

export function createTextbookGovernanceRouter(deps: {
  requireSuperAdmin: RequestHandler;
  getTextbookService: () => CentralTextbookService;
}): Router {
  const router = Router();
  router.use(deps.requireSuperAdmin);

  // 1. Dashboard Overview KPIs
  router.get('/dashboard', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const metrics = await deps.getTextbookService().governance.getDashboardMetrics(actor);
      res.json({
        success: true,
        data: metrics,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 2. Dynamic NERDC Education Level -> Class -> Subject -> Curriculum Version Matrix
  router.get('/matrix', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const rows = await deps.getTextbookService().governance.getDynamicCurriculumMatrix(actor, {
        educationLevelId: typeof req.query.educationLevelId === 'string' ? req.query.educationLevelId : undefined,
        classGradeId: typeof req.query.classGradeId === 'string' ? req.query.classGradeId : undefined,
        subjectId: typeof req.query.subjectId === 'string' ? req.query.subjectId : undefined,
        curriculumVersionId:
          typeof req.query.curriculumVersionId === 'string' ? req.query.curriculumVersionId : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined
      });
      res.json({
        success: true,
        data: rows,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 3. List Policies
  router.get('/policies', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const scopeLevel =
        typeof req.query.scopeLevel === 'string' &&
        ['global', 'class_level', 'subject_class'].includes(req.query.scopeLevel)
          ? (req.query.scopeLevel as TextbookPolicyScopeLevel)
          : undefined;
      const enabled =
        req.query.enabled === 'true' ? true : req.query.enabled === 'false' ? false : undefined;
      const policies = await deps.getTextbookService().governance.listPolicies(actor, {
        scopeLevel,
        educationLevelId: typeof req.query.educationLevelId === 'string' ? req.query.educationLevelId : undefined,
        classGradeId: typeof req.query.classGradeId === 'string' ? req.query.classGradeId : undefined,
        subjectId: typeof req.query.subjectId === 'string' ? req.query.subjectId : undefined,
        enabled
      });
      res.json({
        success: true,
        data: policies,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 4. Create or Update Policy (Creates New Immutable Version)
  router.post('/policies', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const body = (req.body ?? {}) as UpsertTextbookPolicyRequest;
      if (!body.scopeLevel || !['global', 'class_level', 'subject_class'].includes(body.scopeLevel)) {
        res.status(400).json({
          success: false,
          error: 'scopeLevel must be one of global, class_level, or subject_class.',
          code: 'VALIDATION_ERROR',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      const result = await deps.getTextbookService().governance.upsertPolicy(actor, body);
      res.status(201).json({
        success: true,
        data: result,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 5. Get Policy Detail + Versions + Activation History
  router.get('/policies/:policyId', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const svc = deps.getTextbookService().governance;
      const policy = await svc.getPolicyById(actor, req.params.policyId);
      if (!policy) {
        res.status(404).json({
          success: false,
          error: `Policy ${req.params.policyId} not found.`,
          code: 'NOT_FOUND',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      const [versions, activationHistory] = await Promise.all([
        svc.listPolicyVersions(actor, req.params.policyId),
        svc.listActivationHistory(actor, req.params.policyId)
      ]);
      res.json({
        success: true,
        data: { policy, versions, activationHistory },
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 6. Activate Specific Policy Version
  router.post('/policies/:policyId/activate', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const { versionId, reason } = req.body ?? {};
      if (!versionId || typeof versionId !== 'string') {
        res.status(400).json({
          success: false,
          error: 'versionId is required.',
          code: 'VALIDATION_ERROR',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      const updated = await deps
        .getTextbookService()
        .governance.activatePolicyVersion(actor, req.params.policyId, versionId, String(reason || 'Activated by Super Admin'));
      res.json({
        success: true,
        data: updated,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 7. Rollback Policy to Previous Immutable Version
  router.post('/policies/:policyId/rollback', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const { targetVersionId, reason } = req.body ?? {};
      if (!targetVersionId || typeof targetVersionId !== 'string') {
        res.status(400).json({
          success: false,
          error: 'targetVersionId is required for policy rollback.',
          code: 'VALIDATION_ERROR',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      const updated = await deps
        .getTextbookService()
        .governance.rollbackPolicyToVersion(
          actor,
          req.params.policyId,
          targetVersionId,
          String(reason || 'Super Admin rollback')
        );
      res.json({
        success: true,
        data: updated,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 8. Enable / Disable Policy
  router.post('/policies/:policyId/toggle', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const { enabled, reason } = req.body ?? {};
      if (typeof enabled !== 'boolean') {
        res.status(400).json({
          success: false,
          error: 'Boolean enabled flag is required.',
          code: 'VALIDATION_ERROR',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      const updated = await deps
        .getTextbookService()
        .governance.togglePolicyEnabled(actor, req.params.policyId, enabled, String(reason || ''));
      res.json({
        success: true,
        data: updated,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 9. Preview Resolved Policy + Compiled Dynamic Gemini System Instructions
  router.post('/preview-instructions', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const { subjectIdOrCode, classGrade, curriculumVersionId, academicSession, stage, candidateRules } = req.body ?? {};
      if (!subjectIdOrCode || !classGrade) {
        res.status(400).json({
          success: false,
          error: 'subjectIdOrCode and classGrade are required.',
          code: 'VALIDATION_ERROR',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      const preview = await deps.getTextbookService().generation.previewResolvedPolicyAndInstructions(actor, {
        subjectIdOrCode: String(subjectIdOrCode),
        classGrade: String(classGrade),
        curriculumVersionId: curriculumVersionId ? String(curriculumVersionId) : undefined,
        academicSession: academicSession ? String(academicSession) : undefined,
        stage,
        candidateRules
      });
      res.json({
        success: true,
        data: preview,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 10. Run Controlled Test Generation (Non-Publishable Draft + Independent 7-Dimension QA)
  router.post('/test-generation', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const { subjectIdOrCode, classGrade, curriculumVersionId, academicSession, topicIdsFilter, candidateRules } =
        req.body ?? {};
      if (!subjectIdOrCode || !classGrade) {
        res.status(400).json({
          success: false,
          error: 'subjectIdOrCode and classGrade are required.',
          code: 'VALIDATION_ERROR',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      const result = await deps.getTextbookService().generation.runControlledTestGeneration(actor, {
        subjectIdOrCode: String(subjectIdOrCode),
        classGrade: String(classGrade),
        curriculumVersionId: curriculumVersionId ? String(curriculumVersionId) : undefined,
        academicSession: academicSession ? String(academicSession) : undefined,
        topicIdsFilter: Array.isArray(topicIdsFilter) ? topicIdsFilter.map(String) : undefined,
        candidateRules
      });
      res.status(201).json({
        success: true,
        data: result,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 11. Targeted Chapter Remediation (without regenerating whole textbook)
  router.post('/textbooks/:textbookId/chapters/:chapterId/remediate', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const remediationGuidance = String(req.body?.remediationGuidance || '').trim();
      if (!remediationGuidance) {
        res.status(400).json({
          success: false,
          error: 'remediationGuidance is required.',
          code: 'VALIDATION_ERROR',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      const result = await deps.getTextbookService().generation.regenerateChapterWithRemediation(actor, {
        textbookId: req.params.textbookId,
        chapterId: req.params.chapterId,
        remediationGuidance
      });
      res.json({
        success: true,
        data: result,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 12. List Governed Illustrations for Textbook
  router.get('/textbooks/:textbookId/illustrations', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const illustrations = await deps
        .getTextbookService()
        .governance.getIllustrationsForTextbook(actor, req.params.textbookId);
      res.json({
        success: true,
        data: illustrations,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 13. Render & Multimodally Verify Textbook Illustration
  router.post('/textbooks/:textbookId/illustrations/:illustrationId/render-and-verify', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const result = await deps
        .getTextbookService()
        .renderAndVerifyIllustration(actor, req.params.textbookId, req.params.illustrationId);
      res.json({
        success: true,
        data: result,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 14. Flag Textbooks for Review on Curriculum Version Change (Never Auto-Mutates Published Books)
  router.post('/curriculum-versions/:curriculumVersionId/flag-review', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const reason = String(req.body?.reason || 'Curriculum version updated').trim();
      const flaggedCount = await deps
        .getTextbookService()
        .governance.flagTextbooksForCurriculumVersionChange(actor, req.params.curriculumVersionId, reason);
      res.json({
        success: true,
        data: { curriculumVersionId: req.params.curriculumVersionId, flaggedCount },
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 15. Governance Audit Logs
  router.get('/audit-logs', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const limit = Number(req.query.limit || 100);
      const logs = await deps.getTextbookService().governance.listGovernanceAuditLogs(actor, limit);
      res.json({
        success: true,
        data: logs,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  // 16. Operational Observability Summary (Queue Health, Latency, Tokens, Cost, QA & Publishing Metrics)
  router.get('/observability', async (req: Request, res: Response) => {
    const actor = getSuperAdminPrincipal(req, res);
    if (!actor) return;
    try {
      const summary = await deps.getTextbookService().getOperationalSummary(actor);
      res.json({
        success: true,
        data: summary,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      const mapped = mapGovernanceError(err);
      res.status(mapped.status).json({
        success: false,
        error: mapped.message,
        code: mapped.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  });

  return router;
}
