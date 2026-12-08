import { Router, type Request, type Response, type RequestHandler } from 'express';
import {
  getCommercialPlatformEngine,
  type CommercialPlatformEngine
} from './commercialPlatformEngine';
import {
  isLivePaymentsEnabled,
  isSandboxPaymentsEnabled
} from '../billingPaymentsProviders';

export interface CommercialRouteAuthGuards {
  requireSuperAdmin: RequestHandler;
  requireSchoolAuth: RequestHandler;
}

function resolveActor(req: Request): {
  actorId: string;
  actorEmail: string;
  role: string;
  tenantId: string | null;
  isPlatformAdmin: boolean;
} {
  const ctx = (req as any).tenantContext || (req as any).user || {};
  const role = String(ctx.role || 'unknown').toLowerCase();
  const isPlatformAdmin = ['super_admin', 'platform_owner', 'platform_admin', 'finance_controller'].includes(role);
  const actorEmail = String(ctx.email || 'authenticated@curriculumserver.ng');
  const actorId = String(ctx.userId || ctx.subject || actorEmail);
  const tenantId = ctx.tenantId ? String(ctx.tenantId) : null;
  return { actorId, actorEmail, role, tenantId, isPlatformAdmin };
}

function handleCommercialError(res: Response, err: unknown): void {
  const message = err instanceof Error ? err.message : 'Commercial billing operation failed.';
  if (message.startsWith('CROSS_TENANT_ACCESS_DENIED') || message.startsWith('FORBIDDEN_CROSS_TENANT')) {
    res.status(403).json({ success: false, code: 'CROSS_TENANT_ACCESS_DENIED', error: message });
    return;
  }
  if (message.startsWith('DUAL_APPROVAL_REQUIRED')) {
    res.status(409).json({ success: false, code: 'DUAL_APPROVAL_REQUIRED', error: message });
    return;
  }
  if (/not found/i.test(message)) {
    res.status(404).json({ success: false, code: 'NOT_FOUND', error: message });
    return;
  }
  res.status(400).json({ success: false, code: 'COMMERCIAL_VALIDATION_ERROR', error: message });
}

export function createCommercialRouter(
  guards: CommercialRouteAuthGuards,
  engineOverride?: CommercialPlatformEngine
): Router {
  const router = Router();
  const getEngine = () => engineOverride ?? getCommercialPlatformEngine();

  // ---------------------------------------------------------------------------
  // 1. PUBLIC COMMERCIAL CATALOGUE & DETERMINISTIC QUOTE ENGINE
  // ---------------------------------------------------------------------------
  router.get('/commercial/catalog/active', (_req: Request, res: Response) => {
    try {
      const pb = getEngine().getActivePriceBook();
      res.json({
        success: true,
        data: {
          priceBook: pb,
          paymentExecutionStatus: {
            livePaymentsEnabled: isLivePaymentsEnabled(),
            sandboxPaymentsEnabled: isSandboxPaymentsEnabled(),
            notice: isLivePaymentsEnabled()
              ? 'Live PSP execution enabled.'
              : 'Live PSP execution is disabled by fail-closed policy (BILLING_PAYMENTS_LIVE_ENABLED=false). Invoices are created without live card settlement.'
          }
        }
      });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/quotes/calculate', (req: Request, res: Response) => {
    try {
      const quote = getEngine().calculateQuote(req.body || {});
      res.json({ success: true, data: quote });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. TENANT-SCOPED COMMERCIAL AGREEMENTS, WALLETS, USAGE & CAPACITY
  // ---------------------------------------------------------------------------
  router.get('/commercial/tenants/:tenantId/profile', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const profile = getEngine().getTenantCommercialProfile(
        req.params.tenantId,
        actor.tenantId || req.params.tenantId,
        actor.isPlatformAdmin
      );
      res.json({ success: true, data: profile });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/acquisitions', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const result = getEngine().createSoftwareAcquisition({
        ...req.body,
        tenantId,
        createdBy: actor.actorEmail
      });
      res.status(201).json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/acquisitions/:acquisitionId/payments', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      const result = getEngine().recordAcquisitionPayment({
        tenantId,
        acquisitionId: req.params.acquisitionId,
        amountNgn: Number(req.body?.amountNgn || 0),
        paymentKind: req.body?.paymentKind || 'lease_instalment',
        invoiceId: String(req.body?.invoiceId || ''),
        paymentReference: String(req.body?.paymentReference || `PAY-${Date.now()}`),
        notes: req.body?.notes
      });
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/subscriptions', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const result = getEngine().createSubscription({
        ...req.body,
        tenantId,
        createdBy: actor.actorEmail
      });
      res.status(201).json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/invoices/standalone', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const invoice = getEngine().createStandaloneServiceInvoice({
        ...req.body,
        tenantId
      });
      res.status(201).json({ success: true, data: invoice });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/wht-credits', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const credit = getEngine().recordWhtCreditSettlement({
        ...req.body,
        tenantId
      });
      res.status(201).json({ success: true, data: credit });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/continuous-services', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const record = getEngine().registerContinuousService({
        ...req.body,
        tenantId
      });
      res.status(201).json({ success: true, data: record });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/wallets/topup', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const amountMinor =
        req.body?.amountMinor !== undefined
          ? Number(req.body.amountMinor)
          : Math.round(Number(req.body?.amountNgn || 0) * 100);
      const wallet = getEngine().topUpWallet({
        tenantId,
        walletScope: req.body?.walletScope || 'operational_services',
        amountMinor,
        idempotencyKey: String(req.body?.idempotencyKey || `topup:${tenantId}:${Date.now()}`),
        paymentReference: String(req.body?.paymentReference || req.body?.reference || `TOPUP-${Date.now()}`),
        description: req.body?.description
      });
      res.status(201).json({ success: true, data: wallet });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/usage/events', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const record = getEngine().recordUsageEvent({
        ...req.body,
        tenantId
      });
      res.status(201).json({ success: true, data: record });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/usage/statements/invoice', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const invoice = getEngine().generatePostpaidUsageInvoice({
        tenantId,
        schoolName: String(req.body?.schoolName || tenantId),
        periodLabel: String(req.body?.periodLabel || new Date().toISOString().slice(0, 7)),
        asOfDate: req.body?.asOfDate
      });
      res.status(201).json({ success: true, data: invoice });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/student-capacity/evaluate', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const result = getEngine().evaluateStudentCapacity({
        ...req.body,
        tenantId
      });
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. PLATFORM ADMIN PRICE BOOK, TAX POLICY, APPROVALS & 19-LINE REPORTING
  // ---------------------------------------------------------------------------
  router.get('/admin/commercial/price-book', guards.requireSuperAdmin, (_req: Request, res: Response) => {
    try {
      const engine = getEngine();
      res.json({
        success: true,
        data: {
          activePriceBook: engine.getActivePriceBook(),
          auditLogs: engine.getAuditLogs(),
          paymentExecutionStatus: {
            livePaymentsEnabled: isLivePaymentsEnabled(),
            sandboxPaymentsEnabled: isSandboxPaymentsEnabled()
          }
        }
      });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.put('/admin/commercial/price-book/items', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const updated = getEngine().upsertPriceBookItem(req.body?.item || req.body, {
        id: actor.actorId,
        email: actor.actorEmail,
        reason: String(req.body?.reason || 'Admin price book update')
      });
      res.json({ success: true, data: updated });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/price-book/items/:serviceId/approve', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const approved = getEngine().approvePriceBookItem(req.params.serviceId, {
        id: actor.actorId,
        email: actor.actorEmail,
        reason: String(req.body?.reason || 'Finance dual-approval sign-off'),
        publishImmediately: Boolean(req.body?.publishImmediately)
      });
      res.json({ success: true, data: approved });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.patch('/admin/commercial/price-book/schedule-policy', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const updated = getEngine().updateSchedulePolicy(
        {
          annualDiscountPercent: req.body?.annualDiscountPercent,
          monthlyInstalmentSurchargePercent: req.body?.monthlyInstalmentSurchargePercent,
          monthlyInstalmentsPerTerm: req.body?.monthlyInstalmentsPerTerm,
          termsPerAcademicYear: req.body?.termsPerAcademicYear,
          roundingPolicy: req.body?.roundingPolicy
        },
        {
          id: actor.actorId,
          email: actor.actorEmail,
          reason: String(req.body?.reason || 'Schedule policy updated')
        }
      );
      res.json({ success: true, data: updated });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.put('/admin/commercial/tax-rules', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const rule = getEngine().upsertTaxRule(req.body?.rule || req.body, {
        id: actor.actorId,
        email: actor.actorEmail,
        reason: String(req.body?.reason || 'Nigerian tax policy updated')
      });
      res.json({ success: true, data: rule });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.put('/admin/commercial/promos', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const promo = getEngine().upsertPromoOffer(req.body?.promo || req.body, {
        id: actor.actorId,
        email: actor.actorEmail,
        reason: String(req.body?.reason || 'Promotional offer updated')
      });
      res.json({ success: true, data: promo });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.patch('/admin/commercial/student-overage-policy', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const policy = getEngine().updateStudentOveragePolicy(req.body?.policy || req.body, {
        id: actor.actorId,
        email: actor.actorEmail,
        reason: String(req.body?.reason || 'Student capacity overage policy updated')
      });
      res.json({ success: true, data: policy });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/student-overages/:overageId/approve-exception', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const record = getEngine().approveStudentOverageException(req.params.overageId, {
        approvedBy: actor.actorEmail,
        reason: String(req.body?.reason || 'Administrative capacity exception approved')
      });
      res.json({ success: true, data: record });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/wht-credits/:creditId/reconcile', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const credit = getEngine().reconcileWhtCredit(req.params.creditId, {
        certificateNumber: String(req.body?.certificateNumber || ''),
        remittanceEvidenceRef: String(req.body?.remittanceEvidenceRef || ''),
        verifiedBy: actor.actorEmail
      });
      res.json({ success: true, data: credit });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.get('/admin/commercial/audit-logs', guards.requireSuperAdmin, (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: getEngine().getAuditLogs() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.get('/admin/commercial/financial-reporting', guards.requireSuperAdmin, (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: getEngine().getFinancialReportingSummary() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.get('/admin/commercial/price-book/review-report', guards.requireSuperAdmin, (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: getEngine().generatePriceBookReviewReport() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  return router;
}
