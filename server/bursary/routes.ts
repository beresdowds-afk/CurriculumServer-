import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { SchoolSettlementProvider as SettlementProvider } from '../../packages/shared-types/src/schoolSettlementAccounts';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { resolveApplicationInstanceIdFromRequest } from '../features/featureLifecycleService';
import { BursaryEngineError, BursaryPspMultiSplitService } from './bursaryService';
import { createDefaultPspAdapters, PspGatewayError } from './pspPaymentAdapters';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sendBursaryError(req: Request, res: Response, err: unknown): void {
  if (err instanceof BursaryEngineError || err instanceof PspGatewayError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: (req as any).correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'BURSARY_SERVICE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Bursary PSP Multi-Split service unavailable.',
    correlationId: (req as any).correlationId,
    timestamp: new Date().toISOString()
  });
}

export interface CreateBursaryRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
}

export function createBursaryRouter(options: CreateBursaryRouterOptions): Router {
  const router = express.Router();
  const adapters = createDefaultPspAdapters();

  const getService = () => {
    const pool = options.getPool();
    if (!pool) {
      throw new BursaryEngineError('FEATURE_NOT_ENABLED', 'PostgreSQL persistence is not configured.', 503);
    }
    return new BursaryPspMultiSplitService(pool, adapters);
  };

  router.get(
    '/bursary/overview',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursaryFeesRead),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const schoolId = typeof req.query.schoolId === 'string' && req.query.schoolId.trim()
          ? req.query.schoolId.trim()
          : undefined;
        const data = await getService().listOverview(
          principal,
          resolveApplicationInstanceIdFromRequest(req),
          schoolId
        );
        res.json({
          success: true,
          ...data,
          providerCapabilities: Object.entries(adapters).map(([provider, adapter]) => ({
            provider,
            supportsExternalMultiSplit: adapter.supportsExternalMultiSplit
          }))
        });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/fee-schedules',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursaryFeesManage),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const schedule = await getService().createFeeSchedule(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          feePolicyId: String(body.feePolicyId || ''),
          title: String(body.title || ''),
          academicSession: String(body.academicSession || '2026/2027'),
          term: String(body.term || 'First Term'),
          classGroupLabel: String(body.classGroupLabel || 'All Classes'),
          currency: (body.currency || 'NGN') as 'NGN' | 'GHS' | 'KES' | 'USD',
          lineItems: Array.isArray(body.lineItems) ? body.lineItems : [],
          dueDate: String(body.dueDate || new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10))
        });
        res.status(201).json({ success: true, schedule });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/invoices',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursaryInvoicesManage),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const invoice = await getService().issueStudentInvoice(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          studentId: String(body.studentId || ''),
          feeScheduleId: typeof body.feeScheduleId === 'string' ? body.feeScheduleId : undefined,
          academicSession: String(body.academicSession || '2026/2027'),
          term: String(body.term || 'First Term'),
          currency: (body.currency || 'NGN') as 'NGN' | 'GHS' | 'KES' | 'USD',
          dueDate: String(body.dueDate || new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10)),
          items: Array.isArray(body.items) ? body.items : []
        });
        res.status(201).json({ success: true, invoice });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/allocation-rules',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursarySplitsManage),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const rule = await getService().createAllocationRule(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          ruleName: String(body.ruleName || ''),
          provider: String(body.provider || 'paystack') as SettlementProvider,
          splitMode: body.splitMode === 'flat_minor_with_residual' ? 'flat_minor_with_residual' : 'percentage_bps',
          beneficiaries: Array.isArray(body.beneficiaries) ? body.beneficiaries : []
        });
        res.status(201).json({ success: true, rule });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/allocation-rules/:ruleId/approve',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursarySplitsApprove),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const result = await getService().approveAllocationRule(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          ruleId: req.params.ruleId,
          decision: body.decision === 'rejected' ? 'rejected' : 'approved',
          notes: typeof body.notes === 'string' ? body.notes : undefined
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/payments/initialize',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursaryPaymentsInitiate),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const idempotencyKey =
          typeof body.idempotencyKey === 'string'
            ? body.idempotencyKey
            : typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key']
            : '';
        const payment = await getService().initializePayment(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          invoiceId: String(body.invoiceId || ''),
          allocationRuleId: String(body.allocationRuleId || ''),
          amountMinor: Number(body.amountMinor || 0),
          customerEmail: String(body.customerEmail || ''),
          idempotencyKey,
          callbackUrl: typeof body.callbackUrl === 'string' ? body.callbackUrl : undefined
        });
        res.status(201).json({ success: true, payment });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/webhooks/:provider',
    async (req: Request, res: Response) => {
      try {
        const provider = req.params.provider as SettlementProvider;
        if (provider !== 'paystack' && provider !== 'flutterwave' && provider !== 'opay') {
          throw new BursaryEngineError('VALIDATION_ERROR', `Unsupported PSP webhook provider '${req.params.provider}'.`, 400);
        }
        const rawBody =
          Buffer.isBuffer((req as any).rawBody)
            ? ((req as any).rawBody as Buffer).toString('utf8')
            : typeof req.body === 'string'
            ? req.body
            : JSON.stringify(req.body || {});
        const body = (typeof req.body === 'object' && req.body ? req.body : {}) as Record<string, any>;
        const dataNode = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, any>;
        const metadata = (dataNode.metadata && typeof dataNode.metadata === 'object' ? dataNode.metadata : {}) as Record<string, any>;

        const tenantId = String(
          (req as any).trustedTenantContext?.tenantId ||
          req.headers['x-tenant-id'] ||
          metadata.tenantId ||
          ''
        ).trim();
        const schoolId = String(req.headers['x-school-id'] || metadata.schoolId || body.schoolId || '').trim();
        if (!UUID_REGEX.test(tenantId) || !UUID_REGEX.test(schoolId)) {
          throw new BursaryEngineError('VALIDATION_ERROR', 'Valid tenantId and schoolId metadata or headers are required for webhook attribution.', 400);
        }

        const principal: VerifiedTenantPrincipal =
          ((req as any).trustedTenantContext as VerifiedTenantPrincipal) ||
          createVerifiedTenantPrincipal({
            valid: true,
            context: {
              tenantId,
              appId: 'bursary_psp_webhook',
              schoolName: '',
              subscriptionTier: 'enterprise',
              status: 'ACTIVE',
              databaseName: 'postgres',
              storageNamespace: tenantId,
              issuer: 'psp_webhook',
              audience: 'curriculum_flow',
              role: 'webhook_service',
              issuedAt: Math.floor(Date.now() / 1000),
              expiresAt: Math.floor(Date.now() / 1000) + 120,
              tokenSignature: 'hmac-verified-webhook',
              permissions: [],
              userId: '00000000-0000-0000-0000-000000000000',
              email: `webhook@${provider}.psp`
            }
          });

        const result = await getService().ingestVerifiedWebhook(principal, {
          schoolId,
          provider,
          externalEventId: String(body.id || dataNode.id || dataNode.reference || ''),
          eventType: String(body.event || body.type || 'charge.success'),
          reference: String(dataNode.reference || dataNode.tx_ref || body.reference || ''),
          rawBody,
          headers: req.headers,
          payload: body
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/reconciliation',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursaryReconcileManage),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const result = await getService().runReconciliation(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          provider: String(body.provider || 'paystack') as SettlementProvider,
          periodStart: String(body.periodStart || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)),
          periodEnd: String(body.periodEnd || new Date().toISOString().slice(0, 10)),
          settledMinor: Number(body.settledMinor || 0),
          notes: typeof body.notes === 'string' ? body.notes : undefined
        });
        res.status(201).json({ success: true, reconciliation: result });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/refunds',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursaryRefundsManage),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const body = (req.body || {}) as Record<string, any>;
        const refund = await getService().issueRefund(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          transactionId: String(body.transactionId || ''),
          amountMinor: Number(body.amountMinor || 0),
          reason: String(body.reason || '')
        });
        res.status(201).json({ success: true, refund });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.get(
    '/bursary/webhooks/dead-letters',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursaryReconcileManage),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const schoolId = typeof req.query.schoolId === 'string' ? req.query.schoolId : undefined;
        const deadLetters = await getService().listDeadLetters(
          principal,
          resolveApplicationInstanceIdFromRequest(req),
          schoolId
        );
        res.json({ success: true, deadLetters });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  router.post(
    '/bursary/webhooks/dead-letters/:deadLetterId/retry',
    options.authorizationMiddleware.requirePermission(PERMISSIONS.bursaryReconcileManage),
    async (req: Request, res: Response) => {
      try {
        const principal = (req as any).trustedTenantContext as VerifiedTenantPrincipal;
        const result = await getService().retryDeadLetter(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          deadLetterId: req.params.deadLetterId
        });
        res.json({ success: true, ...result });
      } catch (err) {
        sendBursaryError(req, res, err);
      }
    }
  );

  return router;
}
