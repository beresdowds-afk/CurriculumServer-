import express, { type Request, type Response, type Router } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabasePool } from '../db/postgres';
import type { SchoolSettlementProvider as SettlementProvider } from '../../packages/shared-types/src/schoolSettlementAccounts';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { resolveApplicationInstanceIdFromRequest } from '../features/featureLifecycleService';
import { BursaryEngineError, BursaryPspMultiSplitService } from './bursaryService';
import {
  createDefaultPspAdapters,
  PspGatewayError,
  type PspPaymentAdapter
} from './pspPaymentAdapters';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';

function sendBursaryError(req: Request, res: Response, err: unknown): void {
  if (err instanceof BursaryEngineError || err instanceof PspGatewayError) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(503).json({
    success: false,
    code: 'BURSARY_SERVICE_UNAVAILABLE',
    error: err instanceof Error ? err.message : 'Bursary PSP Multi-Split service unavailable.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

/**
 * CS-PROD-07: Enforces strict server-verified tenant and application-instance identity
 * on all authenticated bursary endpoints. Rejects any client-supplied header, query,
 * or payload attempt to spoof or override `tenantId` or `applicationInstanceId`.
 */
export function assertBursaryTenantIdentityIntegrity(
  req: Request,
  principal: VerifiedTenantPrincipal
): void {
  const headerTenant = typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'].trim() : '';
  const queryTenant = typeof req.query?.tenantId === 'string' ? req.query.tenantId.trim() : '';
  const bodyObj = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
    ? (req.body as Record<string, unknown>)
    : {};
  const bodyTenant = typeof bodyObj.tenantId === 'string' ? bodyObj.tenantId.trim() : '';

  for (const claimed of [headerTenant, queryTenant, bodyTenant]) {
    if (claimed && claimed !== principal.tenantId) {
      TamperEvidentAuditService.logPlatformAction({
        actor: principal.userId || principal.email || 'authenticated-user',
        actorRole: principal.role,
        tenantId: principal.tenantId,
        action: 'bursary.tenant_spoofing_blocked' as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
        target: req.path,
        result: 'BLOCKED',
        outcome: 'BLOCKED',
        details: JSON.stringify({ claimedTenantId: claimed }),
        ipAddress: req.ip || '127.0.0.1'
      });
      throw new BursaryEngineError(
        'TENANT_SPOOFING_REJECTED',
        'Supplied tenantId header, query, or body conflicts with the cryptographically verified tenant session.',
        403
      );
    }
  }

  if (principal.applicationInstanceId?.trim()) {
    const headerInst = typeof req.headers['x-application-instance-id'] === 'string'
      ? req.headers['x-application-instance-id'].trim()
      : '';
    const bodyInst = typeof bodyObj.applicationInstanceId === 'string'
      ? bodyObj.applicationInstanceId.trim()
      : '';
    for (const claimedInst of [headerInst, bodyInst]) {
      if (claimedInst && claimedInst !== principal.applicationInstanceId.trim()) {
        throw new BursaryEngineError(
          'CROSS_INSTANCE_ACCESS_FORBIDDEN',
          'Supplied applicationInstanceId conflicts with the verified session application instance.',
          403
        );
      }
    }
  }
}

export interface CreateBursaryRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'requirePermission'>;
  adapters?: Record<SettlementProvider, PspPaymentAdapter>;
}

export function createBursaryRouter(options: CreateBursaryRouterOptions): Router {
  const router = express.Router();
  const adapters = options.adapters ?? createDefaultPspAdapters();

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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
        const body = (req.body || {}) as Record<string, unknown>;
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
        const body = (req.body || {}) as Record<string, unknown>;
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
        const body = (req.body || {}) as Record<string, unknown>;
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
        const body = (req.body || {}) as Record<string, unknown>;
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
        const body = (req.body || {}) as Record<string, unknown>;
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

  /**
   * CS-PROD-07 Hardened PSP Webhook Endpoint:
   *  1. Cryptographically verifies provider HMAC signature over exact raw body FIRST.
   *  2. NEVER trusts `X-Tenant-ID`, `X-School-ID`, or unverified metadata to attribute a tenant.
   *  3. Resolves authoritative `(tenantId, schoolId)` strictly from PostgreSQL
   *     `school_finance.psp_transactions` by `(provider, reference)`.
   *  4. Rejects any header spoofing or metadata cross-tenant mismatch with 403.
   */
  router.post(
    '/bursary/webhooks/:provider',
    async (req: Request, res: Response) => {
      try {
        const provider = req.params.provider as SettlementProvider;
        if (provider !== 'paystack' && provider !== 'flutterwave' && provider !== 'opay') {
          throw new BursaryEngineError('VALIDATION_ERROR', `Unsupported PSP webhook provider '${req.params.provider}'.`, 400);
        }

        // Reject untrusted tenant attribution override headers on public webhook callbacks
        const untrustedTenantHeader = typeof req.headers['x-tenant-id'] === 'string'
          ? req.headers['x-tenant-id'].trim()
          : '';
        if (untrustedTenantHeader && !req.trustedTenantContext) {
          TamperEvidentAuditService.logPlatformAction({
            actor: `webhook@${provider}.psp`,
            actorRole: 'webhook_untrusted',
            tenantId: 'platform_control_plane',
            action: 'bursary.webhook.untrusted_tenant_header_rejected' as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
            target: `/bursary/webhooks/${provider}`,
            result: 'BLOCKED',
            outcome: 'BLOCKED',
            details: JSON.stringify({ suppliedHeaderTenantId: untrustedTenantHeader }),
            ipAddress: req.ip || '127.0.0.1'
          });
          throw new BursaryEngineError(
            'UNTRUSTED_TENANT_HEADER_REJECTED',
            'X-Tenant-ID header is never trusted for PSP webhook tenant attribution.',
            403
          );
        }

        const rawBody =
          Buffer.isBuffer(req.rawBody)
            ? (req.rawBody as Buffer).toString('utf8')
            : typeof req.body === 'string'
            ? req.body
            : JSON.stringify(req.body || {});

        // Step 1: Verify cryptographic webhook signature BEFORE any DB lookup or principal construction
        const adapter = adapters[provider];
        if (!adapter.verifyWebhookSignature(rawBody, req.headers)) {
          TamperEvidentAuditService.logPlatformAction({
            actor: `webhook@${provider}.psp`,
            actorRole: 'webhook_unverified',
            tenantId: 'platform_control_plane',
            action: 'bursary.webhook.signature_rejected' as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
            target: `/bursary/webhooks/${provider}`,
            result: 'BLOCKED',
            outcome: 'BLOCKED',
            details: JSON.stringify({ provider }),
            ipAddress: req.ip || '127.0.0.1'
          });
          throw new PspGatewayError('INVALID_SIGNATURE', `Invalid ${provider} webhook HMAC signature.`, 401);
        }

        const body = (typeof req.body === 'object' && req.body ? req.body : {}) as Record<string, unknown>;
        const dataNode = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
        const metadata = (dataNode.metadata && typeof dataNode.metadata === 'object' ? dataNode.metadata : {}) as Record<string, unknown>;
        const reference = String(dataNode.reference || dataNode.tx_ref || body.reference || '').trim();
        const externalEventId = String(body.id || dataNode.id || '').trim();

        if (!reference || !externalEventId) {
          throw new BursaryEngineError(
            'VALIDATION_ERROR',
            'Webhook payload must include a non-empty payment reference and external event ID.',
            400
          );
        }

        // Step 2: Resolve authoritative (tenantId, schoolId) strictly from persisted transaction record
        const service = getService();
        const authoritative = await service.resolveAuthoritativeWebhookTarget({
          provider,
          reference,
          claimedMetadataTenantId: typeof metadata.tenantId === 'string' ? metadata.tenantId : undefined,
          claimedMetadataSchoolId: typeof metadata.schoolId === 'string' ? metadata.schoolId : undefined
        });

        // If an authenticated context is also attached, enforce it matches the authoritative transaction tenant
        if (req.trustedTenantContext?.tenantId &&
            req.trustedTenantContext.tenantId !== authoritative.tenantId) {
          throw new BursaryEngineError(
            'CROSS_TENANT_PAYMENT_MISMATCH',
            'Authenticated session tenant does not match the authoritative payment transaction tenant.',
            403
          );
        }

        const principal: VerifiedTenantPrincipal = createVerifiedTenantPrincipal({
          valid: true,
          context: {
            tenantId: authoritative.tenantId,
            appId: 'bursary_psp_webhook',
            schoolName: '',
            subscriptionTier: 'enterprise',
            status: 'ACTIVE',
            databaseName: 'postgres',
            storageNamespace: authoritative.tenantId,
            issuer: 'psp_webhook_verified',
            audience: authoritative.tenantId,
            role: 'webhook_service',
            issuedAt: Math.floor(Date.now() / 1000),
            expiresAt: Math.floor(Date.now() / 1000) + 120,
            tokenSignature: 'hmac-verified-webhook',
            permissions: [],
            userId: '00000000-0000-0000-0000-000000000000',
            email: `webhook@${provider}.psp`
          }
        });

        const result = await service.ingestVerifiedWebhook(principal, {
          schoolId: authoritative.schoolId,
          provider,
          externalEventId,
          eventType: String(body.event || body.type || ''),
          reference,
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
        const body = (req.body || {}) as Record<string, unknown>;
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
        const body = (req.body || {}) as Record<string, unknown>;
        const refund = await getService().issueRefund(principal, {
          applicationInstanceId: resolveApplicationInstanceIdFromRequest(req),
          schoolId: String(body.schoolId || ''),
          transactionId: String(body.transactionId || ''),
          amountMinor: Number(body.amountMinor || 0),
          reason: String(body.reason || ''),
          idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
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
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        assertBursaryTenantIdentityIntegrity(req, principal);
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
