import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { TenantSecurityContext } from '../src/services/tenantSecurityContext';
import { ServerTenantTokenService } from './tenantTokenService';
import { hasSecureControlPlaneSecret } from './schoolProvisioning';
import { homepageEngineManager, type HomepageEngineManager } from './homepageEngineManager';
import type { CentralWebsiteKey, LandingFooterAppKey } from '../src/types/homepageEngine';
import {
  isDurablePersistenceUnavailableError,
  SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE,
  sanitizeClientErrorMessage
} from './security/httpErrorMapper';
import { UnifiedWebsiteService } from './homepage/unifiedWebsiteService';
import {
  type CentralWebsiteActor,
  WebsiteAuthorizationError,
  WebsiteConcurrencyConflictError,
  WebsiteValidationError
} from './homepage/websiteSecurityAndValidation';

export interface HomepageRouterDeps {
  manager?: HomepageEngineManager;
  unifiedWebsiteService?: UnifiedWebsiteService;
  verifyToken?: (token: string) => { valid: boolean; context?: TenantSecurityContext; error?: string };
  signingConfigured?: () => boolean;
}

const defaultUnifiedWebsiteService = new UnifiedWebsiteService();

function buildCentralActorFromContext(ctx: TenantSecurityContext): CentralWebsiteActor {
  const role = String(ctx.role || '').trim().toLowerCase();
  const extraPermissions = (ctx as unknown as { permissions?: string[] }).permissions;
  const isControlPlaneAdmin =
    role === 'super_admin' ||
    role === 'platform_super_admin' ||
    role === 'eastforte_super_admin' ||
    role === 'platform_admin' ||
    role === 'control_plane_admin' ||
    role === 'website_editor' ||
    role === 'content_editor' ||
    role === 'website_publisher' ||
    role === 'website_viewer' ||
    role === 'auditor';

  return {
    email: ctx.email || `${role}@eastforte.platform`,
    role,
    isControlPlaneAdmin,
    tenantId: ctx.tenantId,
    permissions: Array.isArray(extraPermissions) ? extraPermissions : undefined
  };
}

function sendError(req: Request, res: Response, status: number, code: string, error: string): void {
  res.status(status).json({
    success: false,
    error,
    code,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

function mapManagerErrorStatus(err: unknown): { status: number; code: string; message: string } {
  if (isDurablePersistenceUnavailableError(err)) {
    console.warn(
      `[DurablePersistenceGuard] Rejected non-durable write in production for component=${err.component || 'HomepageEngineManager'}`
    );
    return {
      status: 503,
      code: 'DURABLE_PERSISTENCE_UNAVAILABLE',
      message: SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE
    };
  }
  if (err instanceof WebsiteAuthorizationError) {
    return { status: 403, code: err.code, message: err.message };
  }
  if (err instanceof WebsiteConcurrencyConflictError) {
    return { status: 409, code: err.code, message: err.message };
  }
  if (err instanceof WebsiteValidationError) {
    return { status: 400, code: err.code, message: err.message };
  }
  const rawMessage = err instanceof Error ? err.message : 'Operation failed';
  const message = sanitizeClientErrorMessage(rawMessage, 'Operation failed');
  if (message.startsWith('ACCESS_DENIED')) {
    return { status: 403, code: 'ACCESS_DENIED', message };
  }
  if (
    message.startsWith('INSTANCE_NOT_FOUND') ||
    message.startsWith('WEBSITE_NOT_FOUND') ||
    message.startsWith('VERSION_NOT_FOUND') ||
    message.startsWith('NO_DRAFT_FOUND') ||
    message.startsWith('APPROVAL_NOT_FOUND')
  ) {
    return { status: 404, code: 'NOT_FOUND', message };
  }
  if (message.startsWith('CONFLICT')) {
    return { status: 409, code: 'CONFLICT', message };
  }
  return { status: 400, code: 'VALIDATION_ERROR', message };
}

export function createHomepageRouter(deps: HomepageRouterDeps = {}): Router {
  const router = express.Router();
  const manager = deps.manager ?? homepageEngineManager;
  const websiteService = deps.unifiedWebsiteService ?? defaultUnifiedWebsiteService;
  const verifyToken = deps.verifyToken ?? ((token: string) => ServerTenantTokenService.verifyTenantToken(token));
  const signingConfigured = deps.signingConfigured ?? hasSecureControlPlaneSecret;

  const requireAdminToken = (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = (req.headers.authorization || '') as string;
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      sendError(req, res, 401, 'UNAUTHENTICATED', 'Valid cryptographic Bearer token is required.');
      return;
    }

    let configured = false;
    try {
      configured = signingConfigured();
    } catch {
      configured = false;
    }
    if (!configured) {
      sendError(req, res, 503, 'AUTH_CONFIGURATION_UNAVAILABLE', 'Token verification is unavailable.');
      return;
    }

    const verification = verifyToken(token);
    if (!verification.valid || !verification.context) {
      sendError(req, res, 401, 'UNAUTHENTICATED', verification.error || 'Invalid or expired security token.');
      return;
    }

    req.tenantContext = verification.context;
    next();
  };

  // Public: Available homepage templates
  router.get('/homepage/templates', (_req: Request, res: Response) => {
    res.json({ success: true, data: manager.getTemplates() });
  });

  // Public: Domain to instance resolution
  router.get('/homepage/resolve', (req: Request, res: Response) => {
    const domain = req.query.domain as string;
    if (!domain) {
      res.status(400).json({ success: false, error: 'Domain query parameter is required' });
      return;
    }
    const resolvedInstanceId = manager.resolveInstanceByDomain(domain);
    res.json({
      success: true,
      data: {
        domain,
        resolvedInstanceId,
        isResolved: !!resolvedInstanceId
      }
    });
  });

  // Public: Unified domain resolution across Curriculum Server, Curriculum Flow, and school instances
  router.get('/websites/resolve', async (req: Request, res: Response) => {
    const domain = String(req.query.domain || '').trim();
    if (!domain) {
      sendError(req, res, 400, 'VALIDATION_ERROR', 'Domain query parameter is required.');
      return;
    }
    try {
      const resolved = await websiteService.resolvePublicWebsiteByDomain(domain);
      res.json({ success: true, data: resolved });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Public: Published central EastForte website configuration (NEVER returns unpublished drafts)
  router.get('/websites/public/:siteKey', async (req: Request, res: Response) => {
    const siteKey = req.params.siteKey as CentralWebsiteKey;
    if (siteKey !== 'curriculum_server' && siteKey !== 'curriculum_flow') {
      sendError(req, res, 404, 'NOT_FOUND', `Unknown public website '${req.params.siteKey}'.`);
      return;
    }
    try {
      const published = await websiteService.getPublicCentralWebsite(siteKey);
      res.json({ success: true, data: published });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Public: List provisioned instances for landing page generator switcher
  router.get('/homepage/instances', (_req: Request, res: Response) => {
    res.json({ success: true, data: manager.listProvisionedInstances() });
  });

  // Public: Published homepage configuration for an instance or domain
  router.get('/homepage/instance/:idOrDomain', async (req: Request, res: Response) => {
    const durableConfig = await websiteService.getPublicSchoolHomepage(req.params.idOrDomain);
    const config = durableConfig ?? manager.getPublicHomepage(req.params.idOrDomain);
    if (!config) {
      res.status(404).json({
        success: false,
        error: `No published homepage configuration found for instance or domain '${req.params.idOrDomain}'`
      });
      return;
    }
    res.json({ success: true, data: config });
  });

  // Public: Get platform landing page footer (Curriculum Server or Curriculum Flow)
  router.get('/landing-footer/:appKey', async (req: Request, res: Response) => {
    const appKey = req.params.appKey as LandingFooterAppKey;
    if (appKey !== 'curriculum_server' && appKey !== 'curriculum_flow') {
      res.status(404).json({ success: false, error: `Unknown landing footer key '${req.params.appKey}'` });
      return;
    }
    if (websiteService.isDurableBackendConfigured()) {
      const footer = await websiteService.getPlatformFooter(appKey);
      res.json({ success: true, data: footer });
      return;
    }
    res.json({ success: true, data: manager.getPlatformFooter(appKey) });
  });

  // Super Admin ONLY: Update platform landing page footer (Curriculum Server or Curriculum Flow)
  router.put('/server/landing-footer/:appKey', requireAdminToken, (req: Request, res: Response) => {
    const appKey = req.params.appKey as LandingFooterAppKey;
    if (appKey !== 'curriculum_server' && appKey !== 'curriculum_flow') {
      res.status(404).json({ success: false, error: `Unknown landing footer key '${req.params.appKey}'` });
      return;
    }
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorEmail = actorContext.email || `${actorContext.role}@${actorContext.tenantId}`;
      const updated = manager.updatePlatformFooter(appKey, req.body || {}, actorEmail, {
        role: actorContext.role,
        tenantId: actorContext.tenantId,
        email: actorContext.email
      });
      res.json({ success: true, data: updated });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Admin: List all provisioned instances with editorial metadata
  router.get('/server/homepage-instances', requireAdminToken, (req: Request, res: Response) => {
    const actorContext = req.tenantContext as TenantSecurityContext;
    const all = manager.listProvisionedInstances();
    const scoped = actorContext.role === 'super_admin'
      ? all
      : all.filter(item => item.tenantId === actorContext.tenantId || item.instanceId === actorContext.tenantId);
    res.json({ success: true, data: scoped });
  });

  // Admin: Get full homepage configuration (draft, published, versions, pending approvals, access policy)
  router.get('/server/homepage/:instanceId', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const data = manager.getAdminHomepage(req.params.instanceId, {
        role: actorContext.role,
        tenantId: actorContext.tenantId,
        email: actorContext.email
      });
      res.json({ success: true, data });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // School Proprietor / ICT / Dual Proprietor-Principal: Save draft configuration (never public)
  router.put('/server/homepage/:instanceId/draft', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorEmail = actorContext.email || 'admin@school.sch.ng';
      const updatedDraft = manager.saveDraft(req.params.instanceId, req.body || {}, actorEmail, {
        role: actorContext.role,
        tenantId: actorContext.tenantId,
        email: actorContext.email
      });
      res.json({ success: true, data: updatedDraft });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // School Proprietor (direct publish) or ICT Staff (queued for Proprietor approval): Update institutional footer
  router.patch('/server/homepage/:instanceId/footer', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorEmail = actorContext.email || 'admin@school.sch.ng';
      const result = manager.updateInstanceFooter(req.params.instanceId, req.body || {}, actorEmail, {
        role: actorContext.role,
        tenantId: actorContext.tenantId,
        email: actorContext.email
      });
      const isPending = result.status === 'pending_proprietor_approval';
      res.status(isPending ? 202 : 200).json({
        success: true,
        pendingApproval: isPending,
        approval: result.approval,
        data: result.publishedConfig
      });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // School Proprietor (direct publish) or ICT Staff (queued for Proprietor approval): Publish landing page edits
  router.post('/server/homepage/:instanceId/publish', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorEmail = actorContext.email || 'admin@school.sch.ng';
      const changelog = typeof req.body?.changelog === 'string' && req.body.changelog.trim()
        ? req.body.changelog.trim()
        : 'Published homepage updates from visual editor';
      const result = manager.publishHomepage(req.params.instanceId, actorEmail, changelog, {
        role: actorContext.role,
        tenantId: actorContext.tenantId,
        email: actorContext.email
      });
      const isPending = result.status === 'pending_proprietor_approval';
      res.status(isPending ? 202 : 200).json({
        success: true,
        pendingApproval: isPending,
        approval: result.approval,
        data: result.publishedConfig
      });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // List pending & reviewed ICT footer/landing-page approval requests for a school instance
  router.get('/server/homepage/:instanceId/pending-approvals', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const approvals = manager.listPendingApprovals(req.params.instanceId, {
        role: actorContext.role,
        tenantId: actorContext.tenantId,
        email: actorContext.email
      });
      res.json({ success: true, data: approvals });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // School Proprietor (or Principal doubling as Proprietor) ONLY: Approve and publish an ICT edit request
  router.post('/server/homepage/:instanceId/approvals/:approvalId/approve', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorEmail = actorContext.email || 'proprietor@school.sch.ng';
      const reviewNotes = typeof req.body?.reviewNotes === 'string' && req.body.reviewNotes.trim()
        ? req.body.reviewNotes.trim()
        : 'Approved by School Proprietor';
      const result = manager.approvePendingChange(
        req.params.instanceId,
        req.params.approvalId,
        actorEmail,
        reviewNotes,
        {
          role: actorContext.role,
          tenantId: actorContext.tenantId,
          email: actorContext.email
        }
      );
      res.json({ success: true, approval: result.approval, data: result.publishedConfig });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // School Proprietor (or Principal doubling as Proprietor) ONLY: Reject an ICT edit request
  router.post('/server/homepage/:instanceId/approvals/:approvalId/reject', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorEmail = actorContext.email || 'proprietor@school.sch.ng';
      const reviewNotes = typeof req.body?.reviewNotes === 'string' && req.body.reviewNotes.trim()
        ? req.body.reviewNotes.trim()
        : 'Rejected by School Proprietor';
      const result = manager.rejectPendingChange(
        req.params.instanceId,
        req.params.approvalId,
        actorEmail,
        reviewNotes,
        {
          role: actorContext.role,
          tenantId: actorContext.tenantId,
          email: actorContext.email
        }
      );
      res.json({ success: true, approval: result.approval });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // School Proprietor or Platform Super Admin: Configure whether Proprietor doubles as Principal
  router.put('/server/homepage/:instanceId/proprietor-principal-role', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorEmail = actorContext.email || 'proprietor@school.sch.ng';
      const doublesAsPrincipal = Boolean(req.body?.isProprietorAlsoPrincipal);
      const result = manager.setProprietorDoublesAsPrincipal(
        req.params.instanceId,
        doublesAsPrincipal,
        actorEmail,
        {
          role: actorContext.role,
          tenantId: actorContext.tenantId,
          email: actorContext.email
        }
      );
      res.json({ success: true, data: result });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // School Proprietor (or Principal doubling as Proprietor) ONLY: Rollback to previous version snapshot
  router.post('/server/homepage/:instanceId/rollback', requireAdminToken, (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorEmail = actorContext.email || 'proprietor@school.sch.ng';
      const targetVersion = Number(req.body?.targetVersionNumber);
      if (!targetVersion) {
        res.status(400).json({ success: false, error: 'targetVersionNumber is required' });
        return;
      }
      const restored = manager.rollbackVersion(req.params.instanceId, targetVersion, actorEmail, {
        role: actorContext.role,
        tenantId: actorContext.tenantId,
        email: actorContext.email
      });
      res.json({ success: true, data: restored });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // F0 & Authoritative Provisioning: Idempotently initialize & verify a school instance's default homepage
  router.post('/server/homepage/:instanceId/initialize-f0', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const actorRole = String(actorContext.role || '').toLowerCase();
      const instanceId = req.params.instanceId;
      const requestedTenantId = String(req.body?.tenantId || actorContext.tenantId || instanceId).trim();
      const isAuthorized =
        actorRole === 'super_admin' ||
        actorRole === 'platform_super_admin' ||
        ((actorRole === 'proprietor' || actorRole === 'school_admin') &&
          (actorContext.tenantId === requestedTenantId || actorContext.tenantId === instanceId));
      if (!isAuthorized) {
        sendError(
          req,
          res,
          403,
          'ACCESS_DENIED',
          'ACCESS_DENIED: Only Control Plane provisioning or the owning School Proprietor can initialize F0 homepage state.'
        );
        return;
      }

      const readiness = await websiteService.initializeSchoolHomepageForProvisioning({
        instanceId,
        tenantId: requestedTenantId,
        schoolName: String(req.body?.schoolName || instanceId),
        schoolSlug: typeof req.body?.schoolSlug === 'string' ? req.body.schoolSlug : undefined,
        domain: typeof req.body?.domain === 'string' ? req.body.domain : undefined,
        presetType: req.body?.presetType,
        templateId: req.body?.templateId,
        contactEmail: typeof req.body?.contactEmail === 'string' ? req.body.contactEmail : undefined,
        contactPhone: typeof req.body?.contactPhone === 'string' ? req.body.contactPhone : undefined,
        addressText: typeof req.body?.addressText === 'string' ? req.body.addressText : undefined,
        city: typeof req.body?.city === 'string' ? req.body.city : undefined,
        state: typeof req.body?.state === 'string' ? req.body.state : undefined,
        actorEmail: actorContext.email || `${actorRole}@eastforte.system`
      });
      res.status(readiness.createdNew ? 201 : 200).json({ success: true, data: readiness });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // School Proprietor / ICT: Register validated media asset metadata for a school homepage
  router.post('/server/homepage/:instanceId/media', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actorContext = req.tenantContext as TenantSecurityContext;
      const asset = await websiteService.registerSchoolMediaAsset(
        req.params.instanceId,
        req.body || {},
        {
          role: actorContext.role,
          tenantId: actorContext.tenantId,
          email: actorContext.email
        }
      );
      res.status(201).json({ success: true, data: asset });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // ===========================================================================
  // CONTROL PLANE ADMINISTRATION -> WEBSITE MANAGEMENT
  // Independently manages ONLY Curriculum Server & Curriculum Flow websites
  // ===========================================================================

  // List managed central EastForte websites (Curriculum Server & Curriculum Flow)
  router.get('/server/websites', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const websites = await websiteService.listCentralWebsites(actor);
      res.json({ success: true, data: websites });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Get full admin payload for a central website (published, draft, versions, approvals, audit, media, permissions)
  router.get('/server/websites/:siteKey', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const payload = await websiteService.getCentralWebsiteAdmin(req.params.siteKey, actor);
      res.json({ success: true, data: payload });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Save draft for a central website (NEVER modifies live published configuration)
  router.put('/server/websites/:siteKey/draft', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const savedDraft = await websiteService.saveCentralWebsiteDraft(
        req.params.siteKey,
        req.body || {},
        actor
      );
      res.json({ success: true, data: savedDraft });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Publish central website draft atomically (enforces website_management.publish)
  router.post('/server/websites/:siteKey/publish', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const published = await websiteService.publishCentralWebsite(req.params.siteKey, actor, {
        publishNote: typeof req.body?.publishNote === 'string' ? req.body.publishNote : undefined,
        expectedPublishedVersion:
          typeof req.body?.expectedPublishedVersion === 'number'
            ? req.body.expectedPublishedVersion
            : undefined,
        expectedDraftRevision:
          typeof req.body?.expectedDraftRevision === 'number'
            ? req.body.expectedDraftRevision
            : undefined,
        requirePublisherSeparation: Boolean(req.body?.requirePublisherSeparation)
      });
      res.json({ success: true, data: published });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Submit central website draft for publisher approval (when editor lacks publish permission)
  router.post('/server/websites/:siteKey/approvals/submit', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const approval = await websiteService.submitCentralWebsiteForApproval(
        req.params.siteKey,
        actor,
        typeof req.body?.summary === 'string' ? req.body.summary : undefined
      );
      res.status(202).json({ success: true, pendingApproval: true, data: approval });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Approve and atomically publish a queued central website submission
  router.post('/server/websites/:siteKey/approvals/:approvalId/approve', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const result = await websiteService.approveCentralWebsiteApproval(
        req.params.siteKey,
        req.params.approvalId,
        actor,
        typeof req.body?.reviewNote === 'string' ? req.body.reviewNote : undefined
      );
      res.json({ success: true, approval: result.approval, data: result.published });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Roll back a central website to a historical snapshot (creates NEW version N+1)
  router.post('/server/websites/:siteKey/rollback', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const targetVersionNumber = Number(req.body?.targetVersionNumber);
      if (!Number.isInteger(targetVersionNumber) || targetVersionNumber < 1) {
        sendError(req, res, 400, 'VALIDATION_ERROR', 'targetVersionNumber must be a positive integer.');
        return;
      }
      const restored = await websiteService.rollbackCentralWebsite(
        req.params.siteKey,
        targetVersionNumber,
        actor,
        typeof req.body?.note === 'string' ? req.body.note : undefined
      );
      res.json({ success: true, data: restored });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Register media asset metadata for a central website
  router.post('/server/websites/:siteKey/media', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const asset = await websiteService.registerCentralWebsiteMediaAsset(
        req.params.siteKey,
        req.body || {},
        actor
      );
      res.status(201).json({ success: true, data: asset });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  // Read central website audit trail
  router.get('/server/websites/:siteKey/audit', requireAdminToken, async (req: Request, res: Response) => {
    try {
      const actor = buildCentralActorFromContext(req.tenantContext as TenantSecurityContext);
      const logs = await websiteService.getCentralWebsiteAuditLogs(req.params.siteKey, actor);
      res.json({ success: true, data: logs });
    } catch (err) {
      const mapped = mapManagerErrorStatus(err);
      sendError(req, res, mapped.status, mapped.code, mapped.message);
    }
  });

  return router;
}


