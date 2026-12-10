import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  PaymentConnectivityError,
  PaymentConnectivityService
} from './paymentConnectivityService';

export interface CreatePaymentConnectivityRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

function sendError(req: Request, res: Response, err: unknown): void {
  if (err instanceof PaymentConnectivityError) {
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
    code: 'PAYMENT_CONNECTIVITY_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Payment provider connectivity service unavailable.',
    correlationId: (req as any).correlationId
  });
}

export function createPaymentConnectivityRouter(
  options: CreatePaymentConnectivityRouterOptions
): Router {
  const router = express.Router();

  const requireService = (res: Response): PaymentConnectivityService | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not configured.' });
      return null;
    }
    return new PaymentConnectivityService(pool);
  };

  router.get(
    '/payment-connectivity/providers',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.paymentConnectivityRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const providers = await service.listProviderAccounts(
          principal,
          typeof req.query.schoolId === 'string' ? req.query.schoolId : undefined
        );
        res.json({ success: true, providers });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.get(
    '/payment-connectivity/operations',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.paymentConnectivityRead),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const operations = await service.listProvisioningOperations(
          principal,
          typeof req.query.schoolId === 'string' ? req.query.schoolId : undefined
        );
        res.json({ success: true, operations });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  router.post(
    '/payment-connectivity/dispatch',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.paymentConnectivityProvision),
    async (req: Request, res: Response) => {
      try {
        const service = requireService(res);
        if (!service) return;
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
        const dispatched = await service.dispatchProvisioningOperation(principal, {
          schoolId: String(req.body?.schoolId || ''),
          provider: req.body?.provider,
          operation: req.body?.operation,
          idempotencyKey,
          credentialSecretVersion: String(req.body?.credentialSecretVersion || ''),
          approval: req.body?.approval,
          configuration: req.body?.configuration
        });
        res.status(202).json({ success: true, ...dispatched });
      } catch (err) {
        sendError(req, res, err);
      }
    }
  );

  return router;
}
