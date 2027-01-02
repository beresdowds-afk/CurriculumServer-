import express, { type Request, type Response, type Router } from 'express';
import type {
  LegacyDocumentConfidentiality,
  LegacyFieldMappingRule,
  LegacyMigrationDomain,
  LegacyMigrationSourceRecord
} from '../../packages/shared-types/src/legacyDataMigration';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import { PostgresDomainImportAdapter } from './domainMigrationAdapters';
import { PostgresLegacyMigrationRepository } from './legacyMigrationRepository';
import {
  LegacyMigrationError,
  LegacyMigrationService,
  type LegacyMigrationActorContext,
  type LegacyMigrationFeatureEntitlementChecker
} from './legacyMigrationService';

export interface LegacyMigrationSchoolResolverResult {
  readonly schoolId: string;
  readonly applicationInstanceId: string;
}

export interface LegacyMigrationRouterDependencies {
  readonly getPool?: () => DatabasePool | null;
  readonly getService?: () => LegacyMigrationService;
  readonly authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
  readonly resolveSchoolScope: (req: Request) => Promise<LegacyMigrationSchoolResolverResult | null>;
  readonly entitlementChecker?: LegacyMigrationFeatureEntitlementChecker;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof LegacyMigrationError) {
    res.status(error.httpStatus).json({
      success: false,
      code: error.code,
      error: error.message,
      details: error.details
    });
    return;
  }
  if (error instanceof Error && error.message === 'FORBIDDEN') {
    res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Permission denied.' });
    return;
  }
  console.error('F20 legacy migration route error:', error);
  res.status(503).json({
    success: false,
    code: 'LEGACY_MIGRATION_UNAVAILABLE',
    error: 'Legacy data migration service is temporarily unavailable.'
  });
}

async function resolveActor(
  req: Request,
  resolveSchoolScope: LegacyMigrationRouterDependencies['resolveSchoolScope']
): Promise<LegacyMigrationActorContext> {
  const principal: AuthorizedPrincipal | undefined = req.authorizedPrincipal;
  if (!principal) {
    throw new LegacyMigrationError('FORBIDDEN', 'Authentication required.', 401);
  }
  const schoolScope = await resolveSchoolScope(req);
  if (!schoolScope) {
    throw new LegacyMigrationError(
      'NOT_FOUND',
      'No active school instance is bound to this authenticated session.',
      404
    );
  }
  return {
    principal,
    schoolId: schoolScope.schoolId,
    applicationInstanceId: schoolScope.applicationInstanceId
  };
}

export function createLegacyMigrationRouter(deps: LegacyMigrationRouterDependencies): Router {
  const router = express.Router();
  let cachedService: LegacyMigrationService | null = null;

  const getService = (): LegacyMigrationService => {
    if (deps.getService) return deps.getService();
    if (!cachedService) {
      const pool = deps.getPool ? deps.getPool() : null;
      cachedService = pool
        ? new LegacyMigrationService({
            repository: new PostgresLegacyMigrationRepository(pool),
            domainAdapter: new PostgresDomainImportAdapter(pool),
            entitlementChecker: deps.entitlementChecker,
            isProduction: process.env.NODE_ENV === 'production'
          })
        : new LegacyMigrationService({
            entitlementChecker: deps.entitlementChecker,
            isProduction: process.env.NODE_ENV === 'production'
          });
    }
    return cachedService;
  };

  router.get(
    '/overview',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().getOverview(actor);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/settings',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().getSettings(actor);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.patch(
    '/settings',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationApprove),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().updateSettings(actor, (req.body || {}) as Record<string, unknown>);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listProjects(actor);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationProjectCreate),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().createProject(actor, {
          name: String(body.name || ''),
          description: typeof body.description === 'string' ? body.description : '',
          legacySystemName: typeof body.legacySystemName === 'string' ? body.legacySystemName : null,
          targetDomains: Array.isArray(body.targetDomains)
            ? (body.targetDomains as LegacyMigrationDomain[])
            : [],
          retentionDays: typeof body.retentionDays === 'number' ? body.retentionDays : undefined
        });
        res.status(201).json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().getProject(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/documents',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listDocuments(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/documents',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationUpload),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const base64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : '';
        const content = Buffer.from(base64, 'base64');
        const data = await getService().uploadSourceDocument(actor, {
          projectId: req.params.projectId,
          sourceName: typeof body.sourceName === 'string' ? body.sourceName : undefined,
          sourceType: body.sourceType as LegacyMigrationSourceRecord['sourceType'] | undefined,
          domain: body.domain as LegacyMigrationDomain,
          confidentiality: body.confidentiality as LegacyDocumentConfidentiality | undefined,
          historicalPeriodLabel:
            typeof body.historicalPeriodLabel === 'string' ? body.historicalPeriodLabel : null,
          originalFileName: String(body.originalFileName || ''),
          declaredMimeType: String(body.declaredMimeType || ''),
          content
        });
        res.status(201).json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/documents/:documentId/content',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const { document, content } = await getService().getDocumentContent(
          actor,
          req.params.projectId,
          req.params.documentId
        );
        res.setHeader('Content-Type', document.mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${document.sanitizedFileName}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(content);
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/extract',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationExtract),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().extractDocument(actor, {
          projectId: req.params.projectId,
          documentId: String(body.documentId || ''),
          maxAttempts: typeof body.maxAttempts === 'number' ? body.maxAttempts : undefined,
          mappingProfileId: typeof body.mappingProfileId === 'string' ? body.mappingProfileId : undefined
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/extraction-jobs',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listExtractionJobs(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/mapping-profiles',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listMappingProfiles(actor);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/mapping-profiles',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationMappingManage),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().saveMappingProfile(actor, {
          projectId: typeof body.projectId === 'string' ? body.projectId : null,
          profileName: String(body.profileName || ''),
          domain: body.domain as LegacyMigrationDomain,
          rules: Array.isArray(body.rules) ? (body.rules as LegacyFieldMappingRule[]) : [],
          reusableAtSchoolLevel: body.reusableAtSchoolLevel !== false
        });
        res.status(201).json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/apply-mapping',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationMappingManage),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().applyMappingToProject(actor, {
          projectId: req.params.projectId,
          domain: body.domain as LegacyMigrationDomain,
          rules: Array.isArray(body.rules) ? (body.rules as LegacyFieldMappingRule[]) : []
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/staging-records',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listStagingRecords(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.patch(
    '/projects/:projectId/staging-records/:recordId',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationValidationManage),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().reviewStagingRecord(actor, {
          projectId: req.params.projectId,
          recordId: req.params.recordId,
          mappedFieldsPatch:
            body.mappedFieldsPatch && typeof body.mappedFieldsPatch === 'object'
              ? (body.mappedFieldsPatch as Record<string, unknown>)
              : undefined,
          duplicateResolution: body.duplicateResolution as
            | 'pending'
            | 'merge_existing'
            | 'skip_duplicate'
            | 'create_distinct'
            | undefined,
          rejectRecord: body.rejectRecord === true,
          confirmHumanReview: body.confirmHumanReview === true
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/validate',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationValidationManage),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().validateProject(actor, req.params.projectId, {
          knownClasses: Array.isArray(body.knownClasses) ? body.knownClasses.map(String) : undefined,
          knownSubjects: Array.isArray(body.knownSubjects) ? body.knownSubjects.map(String) : undefined
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/preview',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationPreview),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().createDryRunPreviewBatch(actor, {
          projectId: req.params.projectId,
          batchName: String(body.batchName || 'Dry-Run Migration Batch'),
          stagingRecordIds: Array.isArray(body.stagingRecordIds)
            ? body.stagingRecordIds.map(String)
            : undefined,
          idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined
        });
        res.status(201).json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/submit-approval',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationSubmit),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().submitBatchForApproval(actor, {
          projectId: req.params.projectId,
          batchId: String(body.batchId || '')
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/approve',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationApprove),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().decideBatchApproval(actor, {
          projectId: req.params.projectId,
          batchId: String(body.batchId || ''),
          decision: 'approved',
          notes: String(body.notes || 'Approved by School Principal/Proprietor')
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/reject',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationApprove),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().decideBatchApproval(actor, {
          projectId: req.params.projectId,
          batchId: String(body.batchId || ''),
          decision: 'rejected',
          notes: String(body.notes || 'Rejected during Principal review')
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/execute',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationExecute),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().executeApprovedBatch(actor, {
          projectId: req.params.projectId,
          batchId: String(body.batchId || '')
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/retry-batch',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationExecute),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const body = (req.body || {}) as Record<string, unknown>;
        const data = await getService().executeApprovedBatch(actor, {
          projectId: req.params.projectId,
          batchId: String(body.batchId || '')
        });
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/batches',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listBatches(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/approvals',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listApprovals(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/record-links',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listRecordLinks(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/reconciliation',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().getReconciliationReport(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/audit-logs',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationAuditRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listAuditLogs(actor, req.params.projectId);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/audit-logs',
    deps.authorizationMiddleware.requirePermission(PERMISSIONS.legacyMigrationAuditRead),
    async (req: Request, res: Response) => {
      try {
        const actor = await resolveActor(req, deps.resolveSchoolScope);
        const data = await getService().listAuditLogs(actor);
        res.json({ success: true, data });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  return router;
}
