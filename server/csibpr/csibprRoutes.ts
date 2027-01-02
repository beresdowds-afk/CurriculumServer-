/**
 * CSIBPR Express Router (`/api/v1/csibpr/*` or mounted under `/api/v1/school-billing-runtime/*`)
 *
 * Security Invariants:
 *   - Every operational endpoint requires verified authentication (`trustedTenantContext`
 *     + `authorizedPrincipal`) and enforces PIAM/School IAM permissions server-side.
 *   - Webhook endpoint (`/webhooks/:provider`) captures exact raw request bytes
 *     before JSON parsing and verifies cryptographic provider HMAC signatures.
 *   - Never echoes raw credentials or stack traces in HTTP error payloads.
 *   - Emits `Cache-Control: no-store, private` on all financial responses.
 */

import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import {
  CSIBPR_SUPPORTED_PROVIDER_CODES,
  type CsibprInvoiceStatus,
  type CsibprPaymentTransaction,
  type CsibprProviderCode
} from '../../packages/shared-types/src/csibpr';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { redactSecrets } from '../schoolPaymentRuntime/schoolPaymentRuntimeService';
import { CsibprProviderError } from './csibprProviderAdapters';
import { CsibprError, type CsibprService } from './csibprService';

export interface AuthenticatedCsibprRequest extends Request {
  trustedTenantContext?: VerifiedTenantPrincipal;
  authorizedPrincipal?: AuthorizedPrincipal;
  correlationId?: string;
  rawBody?: string;
}

export interface CsibprRouterOptions {
  readonly service?: CsibprService;
  readonly getService?: (req: Request) => CsibprService | null;
  readonly authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
  readonly basePath?: string; // defaults to '/csibpr'
}

function sendCsibprError(req: Request, res: Response, err: unknown): void {
  const correlationId = (req as AuthenticatedCsibprRequest).correlationId || randomUUID();
  if (err instanceof CsibprError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: redactSecrets(err.message),
      correlationId
    });
    return;
  }
  if (err instanceof CsibprProviderError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: redactSecrets(err.message),
      correlationId
    });
    return;
  }
  const msg = err instanceof Error ? redactSecrets(err.message) : 'Unexpected CSIBPR runtime error.';
  res.status(500).json({
    success: false,
    code: 'CSIBPR_INTERNAL_ERROR',
    error: msg,
    correlationId
  });
}

function isProviderCode(value: string): value is CsibprProviderCode {
  return (CSIBPR_SUPPORTED_PROVIDER_CODES as readonly string[]).includes(value);
}

export function createCsibprRouter(options: CsibprRouterOptions): Router {
  const router = express.Router();
  const prefix = options.basePath ?? '/csibpr';

  const resolveService = (req: Request, res: Response): CsibprService | null => {
    const svc = options.service ?? options.getService?.(req) ?? null;
    if (!svc) {
      res.status(503).json({
        success: false,
        code: 'CSIBPR_RUNTIME_NOT_CONFIGURED',
        error: 'Dedicated school CSIBPR runtime is not attached or provisioned for this school instance.'
      });
      return null;
    }
    return svc;
  };

  const requireAuthContext = (
    req: Request
  ): { principal: VerifiedTenantPrincipal; actor: AuthorizedPrincipal; correlationId: string } => {
    const authReq = req as AuthenticatedCsibprRequest;
    if (!authReq.trustedTenantContext || !authReq.authorizedPrincipal) {
      throw new CsibprError('UNAUTHORIZED_ACTION', 'Verified school authentication and authorization are required.', 401);
    }
    return {
      principal: authReq.trustedTenantContext,
      actor: authReq.authorizedPrincipal,
      correlationId: authReq.correlationId || randomUUID()
    };
  };

  // Prevent caching of sensitive financial responses
  router.use(prefix, (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, private');
    next();
  });

  // =========================================================================
  // 1. SCHOOL-SPECIFIC WEBHOOK ENDPOINT (Raw-Body HMAC Signature Verified)
  // =========================================================================
  router.post(
    `${prefix}/webhooks/:provider`,
    express.raw({ type: '*/*', limit: '256kb' }),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const providerRaw = String(req.params.provider || '').trim().toLowerCase();
        if (!isProviderCode(providerRaw)) {
          res.status(400).json({ success: false, code: 'INVALID_PROVIDER', error: 'Unknown payment provider.' });
          return;
        }
        const authReq = req as AuthenticatedCsibprRequest;
        const rawBody =
          typeof authReq.rawBody === 'string'
            ? authReq.rawBody
            : Buffer.isBuffer(req.body)
              ? req.body.toString('utf8')
              : typeof req.body === 'string'
                ? req.body
                : JSON.stringify(req.body ?? {});

        const result = await svc.processProviderWebhook({
          providerCode: providerRaw,
          rawBody,
          headers: req.headers,
          correlationId: authReq.correlationId
        });
        res.status(200).json({ success: true, ...result });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  // =========================================================================
  // 2. READINESS & AUTHORIZED PROVIDERS
  // =========================================================================
  router.get(
    `${prefix}/readiness`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal } = requireAuthContext(req);
        if (principal.tenantId.toLowerCase() !== svc.identity.tenantId.toLowerCase()) {
          throw new CsibprError('SCHOOL_INSTANCE_IDENTITY_MISMATCH', 'Cross-school readiness access denied.', 403);
        }
        const probeProviders = req.query.probeProviders === 'true';
        const report = await svc.evaluateReadiness({ probeProviders });
        res.json({ success: true, readiness: report });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.get(
    `${prefix}/providers`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const providers = await svc.listAuthorizedProviders(principal, actor);
        res.json({ success: true, providers });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  // =========================================================================
  // 3. F21.1 SCHOOL BILLING & INVOICES
  // =========================================================================
  router.get(
    `${prefix}/invoices`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollView),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const invoices = await svc.listInvoices(principal, actor, {
          status: typeof req.query.status === 'string' ? (req.query.status as CsibprInvoiceStatus) : undefined,
          payerReferenceId: typeof req.query.payerReferenceId === 'string' ? req.query.payerReferenceId : undefined
        });
        res.json({ success: true, invoices });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.post(
    `${prefix}/invoices`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollPrepare),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor, correlationId } = requireAuthContext(req);
        const result = await svc.createInvoice(principal, actor, {
          ...(req.body ?? {}),
          correlationId
        });
        res.status(201).json({ success: true, ...result });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.post(
    `${prefix}/invoices/:invoiceId/void`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollFinalize),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const invoice = await svc.voidInvoice(
          principal,
          actor,
          String(req.params.invoiceId || ''),
          String(req.body?.reason || '')
        );
        res.json({ success: true, invoice });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  // =========================================================================
  // 4. F21.6 PAYMENT COLLECTION, INDEPENDENT VERIFICATION & REFUNDS
  // =========================================================================
  router.get(
    `${prefix}/transactions`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollPaymentView),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const transactions = await svc.listTransactions(principal, actor, {
          invoiceId: typeof req.query.invoiceId === 'string' ? req.query.invoiceId : undefined,
          providerCode:
            typeof req.query.providerCode === 'string' && isProviderCode(req.query.providerCode)
              ? req.query.providerCode
              : undefined,
          status: typeof req.query.status === 'string' ? (req.query.status as CsibprPaymentTransaction['status']) : undefined
        });
        res.json({ success: true, transactions });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.post(
    `${prefix}/payments/collect`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollPaymentInitiate),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor, correlationId } = requireAuthContext(req);
        const headerIdem = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
        const result = await svc.initiatePaymentCollection(principal, actor, {
          ...(req.body ?? {}),
          idempotencyKey: req.body?.idempotencyKey || headerIdem,
          correlationId
        });
        res.status(result.idempotentReplay ? 200 : 201).json({ success: true, ...result });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.post(
    `${prefix}/payments/:reference/verify`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor, correlationId } = requireAuthContext(req);
        const result = await svc.verifyPaymentTransaction(
          principal,
          actor,
          String(req.params.reference || ''),
          correlationId
        );
        res.json({ success: true, ...result });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.post(
    `${prefix}/payments/:transactionId/refund`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollPaymentAuthorize),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor, correlationId } = requireAuthContext(req);
        const headerIdem = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
        const result = await svc.initiateRefund(principal, actor, {
          transactionId: String(req.params.transactionId || ''),
          amountMinor: Number(req.body?.amountMinor),
          reason: String(req.body?.reason || ''),
          idempotencyKey: String(req.body?.idempotencyKey || headerIdem || randomUUID()),
          correlationId
        });
        res.status(200).json({ success: true, ...result });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  // =========================================================================
  // 5. F21.7 RECONCILIATION & F20 ACCOUNTING OUTBOX
  // =========================================================================
  router.post(
    `${prefix}/reconciliation/run`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor, correlationId } = requireAuthContext(req);
        const providerRaw = typeof req.body?.providerCode === 'string' ? req.body.providerCode.trim().toLowerCase() : '';
        const summary = await svc.runReconciliation(principal, actor, {
          providerCode: isProviderCode(providerRaw) ? providerRaw : undefined,
          correlationId
        });
        res.json({ success: true, summary });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.get(
    `${prefix}/reconciliation`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const entries = await svc.listReconciliationEntries(principal, actor, Number(req.query.limit || 100));
        res.json({ success: true, entries });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.get(
    `${prefix}/webhooks/events`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const events = await svc.listWebhookEvents(principal, actor, Number(req.query.limit || 100));
        res.json({ success: true, events });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.get(
    `${prefix}/f20/outbox`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const events = await svc.listF20OutboxEvents(principal, actor);
        res.json({ success: true, events });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.post(
    `${prefix}/f20/outbox/retry`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollReconcile),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const events = await svc.retryPendingF20Outbox(principal, actor);
        res.json({ success: true, events });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  // =========================================================================
  // 6. F21.8 REPORTS & AUDIT TRAIL
  // =========================================================================
  router.get(
    `${prefix}/reports/summary`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollReportsView),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const summary = await svc.getBillingSummaryReport(principal, actor);
        res.json({ success: true, summary });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  router.get(
    `${prefix}/audit`,
    options.authorizationMiddleware.requirePermission(PERMISSIONS.payrollReportsView),
    async (req: Request, res: Response) => {
      try {
        const svc = resolveService(req, res);
        if (!svc) return;
        const { principal, actor } = requireAuthContext(req);
        const events = await svc.listAuditEvents(principal, actor, Number(req.query.limit || 100));
        res.json({ success: true, events });
      } catch (err) {
        sendCsibprError(req, res, err);
      }
    }
  );

  return router;
}
