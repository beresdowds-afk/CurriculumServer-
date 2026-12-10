import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { CustomDomainError, CustomDomainService } from './customDomainService';

export interface CreateCustomDomainRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof CustomDomainError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
      correlationId: (req as any).correlationId
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'CUSTOM_DOMAIN_SERVICE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Custom domain service unavailable.',
    correlationId: (req as any).correlationId
  });
}

export function createCustomDomainRouter(options: CreateCustomDomainRouterOptions): Router {
  const router = express.Router();

  const requireService = (res: Response): CustomDomainService | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
      return null;
    }
    return new CustomDomainService(pool);
  };

  router.get(
    '/domains',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const bindings = await service.listBindings(
          principal,
          typeof req.query.applicationInstanceId === 'string' ? req.query.applicationInstanceId : undefined
        );
        res.json({ success: true, bindings });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/domains',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const binding = await service.registerDomainBinding(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          domainName: String(req.body?.domainName || ''),
          registrarProvider: req.body?.registrarProvider || 'external_dns'
        });
        res.status(201).json({ success: true, binding });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/domains/availability',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const result = await service.checkDomainAvailability(
          String(req.body?.domainName || ''),
          req.body?.registrarProvider
        );
        res.json({ success: true, availability: result });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/domains/:bindingId/verify-dns',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const binding = await service.verifyDnsOwnership(principal, req.params.bindingId);
        res.json({ success: true, binding });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/domains/:bindingId/verify-tls',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const binding = await service.recordTlsVerification(principal, req.params.bindingId, {
          tlsStatus: req.body?.tlsStatus,
          certificateIssuer: String(req.body?.certificateIssuer || ''),
          tlsExpiresAt: typeof req.body?.tlsExpiresAt === 'string' ? req.body.tlsExpiresAt : undefined
        });
        res.json({ success: true, binding });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/domains/:bindingId/activate',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const binding = await service.activateDomainBinding(principal, req.params.bindingId);
        res.json({ success: true, binding });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/domains/:bindingId/suspend',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const binding = await service.suspendOrReleaseBinding(
          principal,
          req.params.bindingId,
          'suspended',
          String(req.body?.reason || '')
        );
        res.json({ success: true, binding });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/domains/:bindingId/release',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const binding = await service.suspendOrReleaseBinding(
          principal,
          req.params.bindingId,
          'released',
          String(req.body?.reason || '')
        );
        res.json({ success: true, binding });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/domains/branding',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.domainsRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const branding = await service.getBrandingProfile(principal, String(req.query.applicationInstanceId || ''));
        res.json({ success: true, branding });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.put(
    '/domains/branding',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.whitelabelManage),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const branding = await service.upsertBrandingProfile(principal, {
          applicationInstanceId: String(req.body?.applicationInstanceId || ''),
          portalName: String(req.body?.portalName || ''),
          primaryColor: String(req.body?.primaryColor || ''),
          accentColor: String(req.body?.accentColor || ''),
          logoStorageObjectId: req.body?.logoStorageObjectId ?? null,
          faviconStorageObjectId: req.body?.faviconStorageObjectId ?? null,
          senderEmailDomain: req.body?.senderEmailDomain ?? null,
          loginWelcomeCopy: req.body?.loginWelcomeCopy ?? null,
          footerCopyright: req.body?.footerCopyright ?? null
        });
        res.json({ success: true, branding });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
