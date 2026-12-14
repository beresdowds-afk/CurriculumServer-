import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { TenantSecurityContext } from '../src/services/tenantSecurityContext';
import { ServerTenantTokenService } from './tenantTokenService';
import { hasSecureControlPlaneSecret } from './schoolProvisioning';
import { homepageEngineManager, type HomepageEngineManager } from './homepageEngineManager';
import type { LandingFooterAppKey } from '../src/types/homepageEngine';
import {
  isDurablePersistenceUnavailableError,
  SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE,
  sanitizeClientErrorMessage
} from './security/httpErrorMapper';

export interface HomepageRouterDeps {
  manager?: HomepageEngineManager;
  verifyToken?: (token: string) => { valid: boolean; context?: TenantSecurityContext; error?: string };
  signingConfigured?: () => boolean;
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
  const rawMessage = err instanceof Error ? err.message : 'Operation failed';
  const message = sanitizeClientErrorMessage(rawMessage, 'Operation failed');
  if (message.startsWith('ACCESS_DENIED')) {
    return { status: 403, code: 'ACCESS_DENIED', message };
  }
  if (
    message.startsWith('INSTANCE_NOT_FOUND') ||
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

  // Public: List provisioned instances for landing page generator switcher
  router.get('/homepage/instances', (_req: Request, res: Response) => {
    res.json({ success: true, data: manager.listProvisionedInstances() });
  });

  // Public: Published homepage configuration for an instance or domain
  router.get('/homepage/instance/:idOrDomain', (req: Request, res: Response) => {
    const config = manager.getPublicHomepage(req.params.idOrDomain);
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
  router.get('/landing-footer/:appKey', (req: Request, res: Response) => {
    const appKey = req.params.appKey as LandingFooterAppKey;
    if (appKey !== 'curriculum_server' && appKey !== 'curriculum_flow') {
      res.status(404).json({ success: false, error: `Unknown landing footer key '${req.params.appKey}'` });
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

  return router;
}

