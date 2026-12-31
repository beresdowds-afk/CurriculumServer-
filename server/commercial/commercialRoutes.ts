import { Router, type Request, type Response, type RequestHandler } from 'express';
import {
  getCommercialPlatformEngine,
  type CommercialPlatformEngine
} from './commercialPlatformEngine';
import {
  evaluateLivePaymentReadiness,
  isLivePaymentsEnabled,
  isSandboxPaymentsEnabled,
  ProviderIntegrationError
} from '../billingPaymentsProviders';
import {
  BillingRemediationError,
  getBillingRemediationEngine,
  type BillingRemediationEngine
} from '../billing/billingRemediationEngine';
import {
  getPaygServiceBillingEngine,
  type PaygServiceBillingEngine
} from '../billing/paygServiceBillingEngine';
import {
  isDurablePersistenceUnavailableError,
  sanitizeClientErrorMessage,
  sendDurablePersistenceUnavailable
} from '../security/httpErrorMapper';
import { DurableStateConflictError } from '../db/durableEngineStateRepository';
import { DatabaseFailure } from '../db/postgres';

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
  const platformPrincipal = req.platformPrincipal;
  if (platformPrincipal) {
    const role = String(platformPrincipal.actorRole || 'super_admin').toLowerCase();
    return {
      actorId: platformPrincipal.actorId || platformPrincipal.email,
      actorEmail: platformPrincipal.email,
      role,
      tenantId: 'platform-control-plane',
      isPlatformAdmin: true
    };
  }
  const trusted = req.trustedTenantContext;
  const ctx = req.tenantContext || req.user || {};
  const role = String(trusted?.role || ctx.role || 'unknown').toLowerCase();
  const isPlatformAdmin = [
    'super_admin',
    'platform_owner',
    'platform_admin',
    'finance_controller',
    'finance_approver'
  ].includes(role);
  const actorEmail = String(trusted?.email || ctx.email || 'authenticated@curriculumserver.ng');
  const subject = 'subject' in ctx ? ctx.subject : undefined;
  const actorId = String(trusted?.userId || ctx.userId || subject || actorEmail);
  const tenantId = trusted?.tenantId || (ctx.tenantId ? String(ctx.tenantId) : null);
  return { actorId, actorEmail, role, tenantId, isPlatformAdmin };
}

function handleCommercialError(res: Response, err: unknown): void {
  if (isDurablePersistenceUnavailableError(err)) {
    sendDurablePersistenceUnavailable(res, err);
    return;
  }
  if (err instanceof DurableStateConflictError) {
    res.status(409).json({
      success: false,
      code: err.code,
      error: err.message
    });
    return;
  }
  if (err instanceof DatabaseFailure) {
    const isUnavailable = [
      'unavailable',
      'timeout',
      'authentication',
      'configuration_missing',
      'configuration_malformed'
    ].includes(err.kind);
    res.status(isUnavailable ? 503 : 500).json({
      success: false,
      code: isUnavailable ? 'DATABASE_UNAVAILABLE' : 'DATABASE_OPERATION_FAILED',
      error: isUnavailable
        ? 'The commercial pricing database is temporarily unavailable. Please retry shortly.'
        : 'Commercial pricing persistence operation failed.'
    });
    return;
  }
  if (err instanceof BillingRemediationError) {
    res.status(err.httpStatus).json({ success: false, code: err.code, error: err.message });
    return;
  }
  if (err instanceof ProviderIntegrationError) {
    const status = err.code === 'PROVIDER_NOT_CONFIGURED' ? 503 : err.code === 'PROVIDER_UNAVAILABLE' ? 502 : 422;
    res.status(status).json({ success: false, code: err.code, error: err.message });
    return;
  }
  const rawMessage = err instanceof Error ? err.message : 'Commercial billing operation failed.';
  const message = sanitizeClientErrorMessage(rawMessage, 'Commercial billing operation failed.');
  if (message.startsWith('CROSS_TENANT_ACCESS_DENIED') || message.startsWith('FORBIDDEN_CROSS_TENANT')) {
    res.status(403).json({ success: false, code: 'CROSS_TENANT_ACCESS_DENIED', error: message });
    return;
  }
  if (message.startsWith('FORBIDDEN_APPROVER_ROLE')) {
    res.status(403).json({ success: false, code: 'FORBIDDEN_APPROVER_ROLE', error: message });
    return;
  }
  if (message.startsWith('FORBIDDEN_PUBLISHER_ROLE')) {
    res.status(403).json({ success: false, code: 'FORBIDDEN_PUBLISHER_ROLE', error: message });
    return;
  }
  if (message.startsWith('DUAL_APPROVAL_REQUIRED')) {
    res.status(409).json({ success: false, code: 'DUAL_APPROVAL_REQUIRED', error: message });
    return;
  }
  if (message.startsWith('INVALID_LIFECYCLE_TRANSITION')) {
    res.status(409).json({ success: false, code: 'INVALID_LIFECYCLE_TRANSITION', error: message });
    return;
  }
  if (message.startsWith('PRICE_BOOK_VERSION_LOCKED')) {
    res.status(409).json({ success: false, code: 'PRICE_BOOK_VERSION_LOCKED', error: message });
    return;
  }
  if (message.startsWith('PRICE_BOOK_VERSION_EXISTS')) {
    res.status(409).json({ success: false, code: 'PRICE_BOOK_VERSION_EXISTS', error: message });
    return;
  }
  if (message.startsWith('PRICE_BOOK_VERSION_CHANGED')) {
    res.status(409).json({
      success: false,
      code: 'PRICE_BOOK_VERSION_CHANGED',
      requiresReconfirmation: true,
      error: message
    });
    return;
  }
  if (message.startsWith('CLIENT_PRICE_TAMPERING_DETECTED')) {
    res.status(409).json({ success: false, code: 'CLIENT_PRICE_TAMPERING_DETECTED', error: message });
    return;
  }
  if (message.startsWith('BILLING_CYCLE_UNAVAILABLE')) {
    res.status(422).json({ success: false, code: 'BILLING_CYCLE_UNAVAILABLE', error: message });
    return;
  }
  if (message.startsWith('NO_PUBLISHED_PRICE_BOOK')) {
    res.status(503).json({ success: false, code: 'NO_PUBLISHED_PRICE_BOOK', error: message });
    return;
  }
  if (message.startsWith('REJECTION_REASON_REQUIRED') || message.startsWith('PRICE_BOOK_EMPTY')) {
    res.status(400).json({ success: false, code: 'COMMERCIAL_VALIDATION_ERROR', error: message });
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
  engineOverride?: CommercialPlatformEngine,
  billingOverride?: BillingRemediationEngine,
  paygOverride?: PaygServiceBillingEngine
): Router {
  const router = Router();
  const getEngine = () => engineOverride ?? getCommercialPlatformEngine();
  const getBilling = () => billingOverride ?? getBillingRemediationEngine();
  const getPayg = () => paygOverride ?? getPaygServiceBillingEngine();

  // ---------------------------------------------------------------------------
  // 1. PUBLIC COMMERCIAL CATALOGUE & DETERMINISTIC QUOTE ENGINE
  //    Strictly serves APPROVED & PUBLISHED commercial data only.
  //    Never exposes drafts, pending approvals, provider costs, or audit logs.
  // ---------------------------------------------------------------------------
  router.get('/commercial/catalog/active', async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated();
      const asOfDate = typeof req.query?.asOfDate === 'string' && req.query.asOfDate.trim()
        ? req.query.asOfDate.trim()
        : undefined;
      const catalog = engine.getPublicCommercialCatalog(asOfDate);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        data: {
          catalog,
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

  router.post('/commercial/checkout/validate-selection', async (req: Request, res: Response) => {
    try {
      const billingCycle = String(req.body?.billingCycle || 'yearly') as
        | 'monthly'
        | 'yearly'
        | 'three_terms'
        | 'lease_to_own';
      if (!['monthly', 'yearly', 'three_terms', 'lease_to_own'].includes(billingCycle)) {
        res.status(400).json({
          success: false,
          code: 'COMMERCIAL_VALIDATION_ERROR',
          error: `Unsupported billingCycle '${billingCycle}'.`
        });
        return;
      }
      const engine = getEngine();
      await engine.ensureHydrated();
      try {
        const resolved = engine.resolveAuthoritativePublicPlanSelection({
          planId: typeof req.body?.planId === 'string' ? req.body.planId : undefined,
          serviceId: typeof req.body?.serviceId === 'string' ? req.body.serviceId : undefined,
          billingCycle,
          expectedPriceBookVersionId:
            typeof req.body?.expectedPriceBookVersionId === 'string'
              ? req.body.expectedPriceBookVersionId
              : typeof req.body?.priceBookVersionId === 'string'
                ? req.body.priceBookVersionId
                : undefined,
          clientSuppliedAmountNgn:
            req.body?.clientSuppliedAmountNgn !== undefined
              ? Number(req.body.clientSuppliedAmountNgn)
              : undefined,
          asOfDate: typeof req.body?.asOfDate === 'string' ? req.body.asOfDate : undefined
        });
        res.json({ success: true, data: resolved });
      } catch (innerErr) {
        const msg = innerErr instanceof Error ? innerErr.message : '';
        if (msg.startsWith('PRICE_BOOK_VERSION_CHANGED')) {
          const latestCatalog = engine.getPublicCommercialCatalog();
          res.status(409).json({
            success: false,
            code: 'PRICE_BOOK_VERSION_CHANGED',
            requiresReconfirmation: true,
            currentPriceBookVersionId: latestCatalog.priceBookVersionId,
            currentVersionCode: latestCatalog.versionCode,
            error: msg
          });
          return;
        }
        throw innerErr;
      }
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/quotes/calculate', async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated();
      const quote = engine.calculateQuote(req.body || {});
      res.json({ success: true, data: quote });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. TENANT-SCOPED COMMERCIAL AGREEMENTS, WALLETS, USAGE & CAPACITY
  // ---------------------------------------------------------------------------
  router.get('/commercial/tenants/:tenantId/profile', guards.requireSchoolAuth, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated();
      const actor = resolveActor(req);
      const profile = engine.getTenantCommercialProfile(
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
      const engine = getEngine();
      if (
        req.body?.expectedPriceBookVersionId ||
        req.body?.planId ||
        req.body?.clientSuppliedAmountNgn !== undefined
      ) {
        engine.resolveAuthoritativePublicPlanSelection({
          planId: typeof req.body?.planId === 'string' ? req.body.planId : undefined,
          serviceId: typeof req.body?.serviceId === 'string' ? req.body.serviceId : undefined,
          billingCycle: 'lease_to_own',
          expectedPriceBookVersionId:
            typeof req.body?.expectedPriceBookVersionId === 'string'
              ? req.body.expectedPriceBookVersionId
              : undefined,
          clientSuppliedAmountNgn:
            req.body?.clientSuppliedAmountNgn !== undefined
              ? Number(req.body.clientSuppliedAmountNgn)
              : undefined
        });
      }
      const result = engine.createSoftwareAcquisition({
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
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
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
      const engine = getEngine();
      if (
        req.body?.expectedPriceBookVersionId ||
        req.body?.planId ||
        req.body?.clientSuppliedAmountNgn !== undefined
      ) {
        const rawFreq = String(req.body?.billingCycle || req.body?.billingFrequency || 'yearly');
        const billingCycle =
          rawFreq === 'annual' || rawFreq === 'yearly'
            ? 'yearly'
            : rawFreq === 'monthly' || rawFreq === 'monthly_instalment_within_term'
              ? 'monthly'
              : rawFreq === 'lease_to_own'
                ? 'lease_to_own'
                : 'three_terms';
        engine.resolveAuthoritativePublicPlanSelection({
          planId: typeof req.body?.planId === 'string' ? req.body.planId : undefined,
          serviceId: typeof req.body?.serviceId === 'string' ? req.body.serviceId : undefined,
          billingCycle,
          expectedPriceBookVersionId:
            typeof req.body?.expectedPriceBookVersionId === 'string'
              ? req.body.expectedPriceBookVersionId
              : undefined,
          clientSuppliedAmountNgn:
            req.body?.clientSuppliedAmountNgn !== undefined
              ? Number(req.body.clientSuppliedAmountNgn)
              : undefined
        });
      }
      const result = engine.createSubscription({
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
  // 3. PLATFORM ADMIN PRICE BOOK, LIFECYCLE GOVERNANCE, TAX POLICY & REPORTING
  // ---------------------------------------------------------------------------
  router.get('/admin/commercial/price-book', guards.requireSuperAdmin, async (_req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const publishedPriceBook = engine.getPublishedPriceBook();
      const workingDraftPriceBook = engine.getWorkingDraftPriceBook();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        data: {
          activePriceBook: workingDraftPriceBook || publishedPriceBook || engine.getActivePriceBook(),
          publishedPriceBook,
          workingDraftPriceBook,
          versions: engine.getPriceBookVersionSummaries(),
          allPriceBooks: engine.getAllPriceBooks(),
          auditLogs: engine.getAuditLogs(),
          storageMode: engine.getStorageMode(),
          stateVersion: engine.getStateVersion(),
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

  router.post('/admin/commercial/price-book/versions', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const created = await engine.executeDurableMutation(
        () =>
          engine.createDraftPriceBookVersion({
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'New draft price book version created'),
            versionCode: typeof req.body?.versionCode === 'string' ? req.body.versionCode : undefined,
            baseVersionId: typeof req.body?.baseVersionId === 'string' ? req.body.baseVersionId : undefined
          }),
        {
          actor: actor.actorEmail,
          resolveTargetVersionId: book => book.id
        }
      );
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/price-book/versions/:versionId/submit', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const submitted = await engine.executeDurableMutation(
        () =>
          engine.submitPriceBookVersion(req.params.versionId, {
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'Submitted draft price book for Finance approval')
          }),
        {
          actor: actor.actorEmail,
          resolveTargetVersionId: book => book.id
        }
      );
      res.json({ success: true, data: submitted });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/price-book/versions/:versionId/approve', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const approved = await engine.executeDurableMutation(
        () =>
          engine.approvePriceBookVersion(req.params.versionId, {
            id: actor.actorId,
            email: actor.actorEmail,
            role: actor.role,
            reason: String(req.body?.reason || 'Finance approval sign-off completed')
          }),
        {
          actor: actor.actorEmail,
          resolveTargetVersionId: book => book.id
        }
      );
      res.json({ success: true, data: approved });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/price-book/versions/:versionId/reject', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const rejected = await engine.executeDurableMutation(
        () =>
          engine.rejectPriceBookVersion(req.params.versionId, {
            id: actor.actorId,
            email: actor.actorEmail,
            role: actor.role,
            reason: String(req.body?.reason || '')
          }),
        {
          actor: actor.actorEmail,
          resolveTargetVersionId: book => book.id
        }
      );
      res.json({ success: true, data: rejected });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/price-book/versions/:versionId/publish', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      const expectedVersion =
        req.body?.expectedVersion !== undefined ? Number(req.body.expectedVersion) : undefined;
      await engine.ensureHydrated({ forceRefresh: !Number.isInteger(expectedVersion) });
      const actor = resolveActor(req);
      const result = await engine.publishPriceBookVersionDurable(
        req.params.versionId,
        {
          id: actor.actorId,
          email: actor.actorEmail,
          role: actor.role,
          reason: String(req.body?.reason || 'Published approved price book to public commercial catalog')
        },
        {
          actor: actor.actorEmail,
          ...(Number.isInteger(expectedVersion) ? { expectedVersion } : {})
        }
      );
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.put('/admin/commercial/price-book/items', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const updated = await engine.executeDurableMutation(
        () =>
          engine.upsertPriceBookItem(req.body?.item || req.body, {
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'Admin price book update')
          }),
        {
          actor: actor.actorEmail,
          resolveTargetVersionId: () => engine.getWorkingDraftPriceBook()?.id
        }
      );
      res.json({ success: true, data: updated });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.delete('/admin/commercial/price-book/items/:serviceId', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const archived = await engine.executeDurableMutation(
        () =>
          engine.archivePriceBookItem(req.params.serviceId, {
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'Admin archived price book item')
          }),
        {
          actor: actor.actorEmail,
          resolveTargetVersionId: () => engine.getWorkingDraftPriceBook()?.id
        }
      );
      res.json({ success: true, data: archived });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/price-book/items/:serviceId/approve', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const approved = await engine.executeDurableMutation(
        () =>
          engine.approvePriceBookItem(req.params.serviceId, {
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'Finance dual-approval sign-off'),
            publishImmediately: Boolean(req.body?.publishImmediately)
          }),
        {
          actor: actor.actorEmail,
          resolveTargetVersionId: () =>
            engine.getWorkingDraftPriceBook()?.id || engine.getPublishedPriceBook()?.id
        }
      );
      res.json({ success: true, data: approved });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.patch('/admin/commercial/price-book/schedule-policy', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const updated = await engine.executeDurableMutation(
        () =>
          engine.updateSchedulePolicy(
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
          ),
        {
          actor: actor.actorEmail,
          resolveTargetVersionId: book => book.id
        }
      );
      res.json({ success: true, data: updated });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.put('/admin/commercial/tax-rules', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const rule = await engine.executeDurableMutation(
        () =>
          engine.upsertTaxRule(req.body?.rule || req.body, {
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'Nigerian tax policy updated')
          }),
        { actor: actor.actorEmail }
      );
      res.json({ success: true, data: rule });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.put('/admin/commercial/promos', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const promo = await engine.executeDurableMutation(
        () =>
          engine.upsertPromoOffer(req.body?.promo || req.body, {
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'Promotional offer updated')
          }),
        { actor: actor.actorEmail }
      );
      res.json({ success: true, data: promo });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.delete('/admin/commercial/promos/:promoIdOrCode', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const removed = await engine.executeDurableMutation(
        () =>
          engine.deletePromoOffer(req.params.promoIdOrCode, {
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'Promotional offer removed')
          }),
        { actor: actor.actorEmail }
      );
      res.json({ success: true, data: removed });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.patch('/admin/commercial/student-overage-policy', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const policy = await engine.executeDurableMutation(
        () =>
          engine.updateStudentOveragePolicy(req.body?.policy || req.body, {
            id: actor.actorId,
            email: actor.actorEmail,
            reason: String(req.body?.reason || 'Student capacity overage policy updated')
          }),
        { actor: actor.actorEmail }
      );
      res.json({ success: true, data: policy });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/student-overages/:overageId/approve-exception', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const record = await engine.executeDurableMutation(
        () =>
          engine.approveStudentOverageException(req.params.overageId, {
            approvedBy: actor.actorEmail,
            reason: String(req.body?.reason || 'Administrative capacity exception approved')
          }),
        { actor: actor.actorEmail }
      );
      res.json({ success: true, data: record });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/wht-credits/:creditId/reconcile', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      const actor = resolveActor(req);
      const credit = await engine.executeDurableMutation(
        () =>
          engine.reconcileWhtCredit(req.params.creditId, {
            certificateNumber: String(req.body?.certificateNumber || ''),
            remittanceEvidenceRef: String(req.body?.remittanceEvidenceRef || ''),
            verifiedBy: actor.actorEmail
          }),
        { actor: actor.actorEmail }
      );
      res.json({ success: true, data: credit });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.get('/admin/commercial/audit-logs', guards.requireSuperAdmin, async (_req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      res.json({ success: true, data: engine.getAuditLogs() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.get('/admin/commercial/financial-reporting', guards.requireSuperAdmin, async (_req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      res.json({ success: true, data: engine.getFinancialReportingSummary() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.get('/admin/commercial/price-book/review-report', guards.requireSuperAdmin, async (_req: Request, res: Response) => {
    try {
      const engine = getEngine();
      await engine.ensureHydrated({ forceRefresh: true });
      res.json({ success: true, data: engine.generatePriceBookReviewReport() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 4. AUTHORITATIVE BILLING ENGINE ROUTES (ONE-TIME ACQUISITION, LEASE-TO-OWN,
  //    RECURRING SUBSCRIPTIONS, PAYMENT VERIFICATION, REFUNDS & READINESS GATE)
  // ---------------------------------------------------------------------------
  router.get('/commercial/billing/tenants/:tenantId/summary', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const summary = getBilling().getTenantBillingSummary(
        req.params.tenantId,
        actor.tenantId || req.params.tenantId,
        actor.isPlatformAdmin
      );
      res.json({ success: true, data: summary });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/acquisitions/one-time', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const created = getBilling().createOneTimeSoftwareAcquisition({
        tenantId,
        schoolId: String(req.body?.schoolId || tenantId),
        schoolName: String(req.body?.schoolName || tenantId),
        packageName: String(req.body?.packageName || 'Full Platform Outright Licence'),
        suitesPurchased: Array.isArray(req.body?.suitesPurchased) ? req.body.suitesPurchased.map(String) : ['administration'],
        basePriceMinor: Number(req.body?.basePriceMinor),
        discountMinor: req.body?.discountMinor !== undefined ? Number(req.body.discountMinor) : 0,
        vatRateBps: req.body?.vatRateBps !== undefined ? Number(req.body.vatRateBps) : 750,
        currency: req.body?.currency,
        dueDate: req.body?.dueDate,
        createdBy: actor.actorEmail
      });
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/acquisitions/lease-to-own', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const created = getBilling().createLeaseToOwnContract({
        tenantId,
        schoolId: String(req.body?.schoolId || tenantId),
        schoolName: String(req.body?.schoolName || tenantId),
        packageName: String(req.body?.packageName || 'Lease-to-Own Capital Acquisition'),
        suitesPurchased: Array.isArray(req.body?.suitesPurchased) ? req.body.suitesPurchased.map(String) : ['administration'],
        totalBuyoutPriceMinor: Number(req.body?.totalBuyoutPriceMinor),
        initialDepositMinor: req.body?.initialDepositMinor !== undefined ? Number(req.body.initialDepositMinor) : 0,
        amortizationPeriodMonths: Number(req.body?.amortizationPeriodMonths || 24),
        commencementDate: req.body?.commencementDate,
        earlyBuyoutDiscountBps: req.body?.earlyBuyoutDiscountBps !== undefined ? Number(req.body.earlyBuyoutDiscountBps) : 1000,
        gracePeriodDays: req.body?.gracePeriodDays !== undefined ? Number(req.body.gracePeriodDays) : 14,
        currency: req.body?.currency,
        createdBy: actor.actorEmail
      });
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/acquisitions/:contractId/schedule', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      const schedule = getBilling().generateLeaseToOwnSchedule(tenantId, req.params.contractId, actor.isPlatformAdmin);
      res.json({ success: true, data: schedule });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post(
    '/commercial/billing/acquisitions/:contractId/installments/:installmentNumber/obligation',
    guards.requireSchoolAuth,
    (req: Request, res: Response) => {
      try {
        const actor = resolveActor(req);
        const tenantId = String(req.body?.tenantId || actor.tenantId || '');
        const issued = getBilling().issueLeaseInstallmentObligation({
          tenantId,
          contractId: req.params.contractId,
          installmentNumber: Number(req.params.installmentNumber),
          requestedAmountMinor:
            req.body?.requestedAmountMinor !== undefined ? Number(req.body.requestedAmountMinor) : undefined,
          actorId: actor.actorId,
          isPlatformAdmin: actor.isPlatformAdmin
        });
        res.status(201).json({ success: true, data: issued });
      } catch (err) {
        handleCommercialError(res, err);
      }
    }
  );

  router.post('/commercial/billing/acquisitions/:contractId/early-settlement', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      const issued = getBilling().createEarlySettlementObligation({
        tenantId,
        contractId: req.params.contractId,
        actorId: actor.actorId,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      res.status(201).json({ success: true, data: issued });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/subscriptions', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const created = getBilling().createSubscription({
        tenantId,
        schoolId: String(req.body?.schoolId || tenantId),
        schoolName: String(req.body?.schoolName || tenantId),
        planName: String(req.body?.planName || 'Institutional Subscription'),
        suites: Array.isArray(req.body?.suites) ? req.body.suites.map(String) : ['administration'],
        interval: req.body?.interval || 'three_academic_terms',
        customIntervalDays: req.body?.customIntervalDays !== undefined ? Number(req.body.customIntervalDays) : undefined,
        recurringAmountMinor: Number(req.body?.recurringAmountMinor),
        vatRateBps: req.body?.vatRateBps !== undefined ? Number(req.body.vatRateBps) : 750,
        gracePeriodDays: req.body?.gracePeriodDays !== undefined ? Number(req.body.gracePeriodDays) : 14,
        autoRenew: req.body?.autoRenew !== undefined ? Boolean(req.body.autoRenew) : true,
        commencementDate: req.body?.commencementDate,
        currency: req.body?.currency,
        createdBy: actor.actorEmail
      });
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/subscriptions/:subscriptionId/plan-change', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      const updated = getBilling().changeSubscriptionPlanWithProration({
        tenantId,
        subscriptionId: req.params.subscriptionId,
        newPlanName: String(req.body?.newPlanName || ''),
        newSuites: Array.isArray(req.body?.newSuites) ? req.body.newSuites.map(String) : ['administration'],
        newRecurringAmountMinor: Number(req.body?.newRecurringAmountMinor),
        effectiveDate: String(req.body?.effectiveDate || new Date().toISOString().slice(0, 10)),
        actorId: actor.actorId,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      res.json({ success: true, data: updated });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/subscriptions/:subscriptionId/cancel', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      const cancelled = getBilling().cancelSubscription({
        tenantId,
        subscriptionId: req.params.subscriptionId,
        reason: String(req.body?.reason || 'Requested by authorized school administrator'),
        actorId: actor.actorId,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      res.json({ success: true, data: cancelled });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/continuous-services', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      if (!actor.isPlatformAdmin && actor.tenantId && tenantId !== actor.tenantId) {
        throw new Error('CROSS_TENANT_ACCESS_DENIED');
      }
      const created = getBilling().registerContinuousService({
        tenantId,
        schoolId: String(req.body?.schoolId || tenantId),
        serviceKind: req.body?.serviceKind,
        description: String(req.body?.description || ''),
        unitRateMinor: Number(req.body?.unitRateMinor),
        quantity: Number(req.body?.quantity || 1),
        currency: req.body?.currency,
        renewalDate: req.body?.renewalDate,
        actorId: actor.actorId
      });
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/payments/initialize', guards.requireSchoolAuth, async (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
      const callbackUrl =
        String(req.body?.callbackUrl || process.env.BILLING_PAYMENTS_RETURN_URL || 'https://app.curriculumflow.com.ng/billing/return');
      const initialized = await getBilling().initializePayment({
        tenantId,
        obligationId: String(req.body?.obligationId || ''),
        provider: req.body?.provider || 'paystack',
        customerEmail: String(req.body?.customerEmail || actor.actorEmail),
        idempotencyKey,
        callbackUrl,
        clientSuppliedAmountMinor:
          req.body?.amountMinor !== undefined ? Number(req.body.amountMinor) : undefined,
        clientSuppliedCurrency: req.body?.currency,
        actorId: actor.actorId,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      res.status(initialized.reusedIdempotent ? 200 : 201).json({ success: true, data: initialized });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/payments/checkout-return', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      const result = getBilling().handleClientCheckoutReturn({
        tenantId,
        reference: String(req.body?.reference || ''),
        claimedStatus: typeof req.body?.claimedStatus === 'string' ? req.body.claimedStatus : undefined,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/billing/payments/verify', guards.requireSchoolAuth, async (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = String(req.body?.tenantId || actor.tenantId || '');
      const result = await getBilling().verifyAndSettlePayment({
        tenantId,
        reference: String(req.body?.reference || ''),
        correlationId: String(req.headers['x-correlation-id'] || ''),
        isPlatformAdmin: actor.isPlatformAdmin
      });
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.get('/commercial/billing/receipts/:receiptNumber', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const receipt = getBilling().getReceipt(
        actor.tenantId || String(req.query.tenantId || ''),
        req.params.receiptNumber,
        actor.isPlatformAdmin
      );
      if (!receipt) {
        res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Verified receipt not found.' });
        return;
      }
      res.json({ success: true, data: receipt });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  // Privileged Platform Administration Billing Operations (Super Admin Only)
  router.get('/admin/commercial/billing/overview', guards.requireSuperAdmin, (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: getBilling().getPlatformAdminOverview() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.get('/admin/commercial/billing/readiness', guards.requireSuperAdmin, (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: evaluateLivePaymentReadiness() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/billing/recurring-cycle/run', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const asOfDate = String(req.body?.asOfDate || new Date().toISOString().slice(0, 10));
      const summary = getBilling().runRecurringBillingCycle(asOfDate);
      res.json({ success: true, data: summary });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/billing/lease-delinquencies/evaluate', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const asOfDate = String(req.body?.asOfDate || new Date().toISOString().slice(0, 10));
      const result = getBilling().evaluateLeaseDelinquencies(asOfDate);
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/billing/subscriptions/:subscriptionId/payment-failure', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const result = getBilling().recordSubscriptionPaymentFailure({
        tenantId: String(req.body?.tenantId || ''),
        subscriptionId: req.params.subscriptionId,
        obligationId: String(req.body?.obligationId || ''),
        failureCategory: req.body?.failureCategory || 'transient_provider_error',
        providerErrorCode: req.body?.providerErrorCode,
        occurredAt: req.body?.occurredAt,
        isPlatformAdmin: true
      });
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/billing/refunds', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
      const result = await getBilling().processRefund({
        tenantId: String(req.body?.tenantId || ''),
        reference: String(req.body?.reference || ''),
        amountMinor: Number(req.body?.amountMinor),
        reason: String(req.body?.reason || ''),
        idempotencyKey,
        authorizedBy: actor.actorEmail,
        isPlatformAdmin: true
      });
      res.status(result.reusedIdempotent ? 200 : 201).json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 8. PAY-AS-YOU-GO SERVICE BILLING (COMMUNICATION, DOMAINS, TRACKING, CONSOLIDATED)
  // ---------------------------------------------------------------------------

  // Customer-facing PAYG dashboard (strictly redacts internal wholesale provider costs)
  router.get('/commercial/payg/tenants/:tenantId/dashboard', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const requestedTenantId = req.params.tenantId;
      const requestingTenantId = actor.isPlatformAdmin ? requestedTenantId : (actor.tenantId || '');
      const dashboard = getPayg().getCustomerPaygDashboard(requestedTenantId, requestingTenantId, actor.isPlatformAdmin);
      res.json({ success: true, data: dashboard });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/payg/domains/register', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = actor.isPlatformAdmin ? String(req.body?.tenantId || '') : (actor.tenantId || '');
      const result = getPayg().requestDomainRegistration({
        tenantId,
        schoolId: String(req.body?.schoolId || tenantId),
        domainName: String(req.body?.domainName || ''),
        registrar: String(req.body?.registrar || 'cloudflare'),
        periodMonths: req.body?.periodMonths ? Number(req.body.periodMonths) : 12,
        currency: req.body?.currency,
        autoRenew: Boolean(req.body?.autoRenew),
        customerAutoChargeAuthorized: Boolean(req.body?.customerAutoChargeAuthorized),
        promotionalOrIncluded: actor.isPlatformAdmin ? Boolean(req.body?.promotionalOrIncluded) : false,
        promotionalContractRef: actor.isPlatformAdmin ? req.body?.promotionalContractRef : undefined,
        actorId: actor.actorId
      });
      res.status(201).json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/payg/domains/:domainId/auto-charge', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = actor.isPlatformAdmin ? String(req.body?.tenantId || '') : (actor.tenantId || '');
      const updated = getPayg().authorizeDomainAutoCharge({
        tenantId,
        domainId: req.params.domainId,
        autoRenew: Boolean(req.body?.autoRenew),
        customerAutoChargeAuthorized: Boolean(req.body?.customerAutoChargeAuthorized),
        actorId: actor.actorId,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      const { providerRenewalCostMinor: _redacted, ...customerSafe } = updated;
      res.json({ success: true, data: actor.isPlatformAdmin ? updated : customerSafe });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/payg/domains/:domainId/execute-registration', guards.requireSchoolAuth, async (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = actor.isPlatformAdmin ? String(req.body?.tenantId || '') : (actor.tenantId || '');
      const result = await getPayg().executeDomainRegistration({
        tenantId,
        domainId: req.params.domainId,
        actorId: actor.actorId,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/payg/domains/:domainId/execute-renewal', guards.requireSchoolAuth, async (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = actor.isPlatformAdmin ? String(req.body?.tenantId || '') : (actor.tenantId || '');
      const result = await getPayg().executeDomainRenewalAfterSettlement({
        tenantId,
        domainId: req.params.domainId,
        actorId: actor.actorId,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/payg/tracking/subscriptions', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = actor.isPlatformAdmin ? String(req.body?.tenantId || '') : (actor.tenantId || '');
      const sub = getPayg().createVehicleTrackingSubscription({
        tenantId,
        schoolId: String(req.body?.schoolId || tenantId),
        vehicleId: String(req.body?.vehicleId || ''),
        trackingDeviceId: String(req.body?.trackingDeviceId || ''),
        serviceModel: req.body?.serviceModel || 'per_vehicle_monthly',
        provider: req.body?.provider || 'traccar',
        providerAccountRef: req.body?.providerAccountRef,
        serviceStartDate: String(req.body?.serviceStartDate || new Date().toISOString().slice(0, 10)),
        billingFrequency: req.body?.billingFrequency || 'monthly',
        currency: req.body?.currency || 'NGN',
        actorId: actor.actorId
      });
      const { providerCostMinor: _redacted, ...customerSafe } = sub;
      res.status(201).json({ success: true, data: actor.isPlatformAdmin ? sub : customerSafe });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/commercial/payg/tracking/subscriptions/:subscriptionId/cancel', guards.requireSchoolAuth, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tenantId = actor.isPlatformAdmin ? String(req.body?.tenantId || '') : (actor.tenantId || '');
      const cancelled = getPayg().cancelVehicleTrackingSubscription({
        tenantId,
        trackingSubscriptionId: req.params.subscriptionId,
        reason: String(req.body?.reason || 'Cancelled by authorized school administrator'),
        actorId: actor.actorId,
        isPlatformAdmin: actor.isPlatformAdmin
      });
      const { providerCostMinor: _redacted, ...customerSafe } = cancelled;
      res.json({ success: true, data: actor.isPlatformAdmin ? cancelled : customerSafe });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  // Platform Admin PAYG Governance, Wholesale Cost Reconciliation, Tariffs & Jobs
  router.get('/admin/commercial/payg/overview', guards.requireSuperAdmin, (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: getPayg().getPlatformAdminPaygOverview() });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.put('/admin/commercial/payg/tariffs', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const tariff = getPayg().upsertServiceTariff({
        tariffCode: String(req.body?.tariffCode || ''),
        serviceCategory: req.body?.serviceCategory,
        subCategory: req.body?.subCategory,
        provider: String(req.body?.provider || ''),
        unit: String(req.body?.unit || ''),
        customerSellingPriceMinor: Number(req.body?.customerSellingPriceMinor),
        providerCostMinor: Number(req.body?.providerCostMinor),
        currency: String(req.body?.currency || 'NGN'),
        taxTreatment: req.body?.taxTreatment,
        vatRateBps: req.body?.vatRateBps !== undefined ? Number(req.body.vatRateBps) : undefined,
        includedAllowance: req.body?.includedAllowance !== undefined ? Number(req.body.includedAllowance) : undefined,
        overageRateMinor: req.body?.overageRateMinor !== undefined ? Number(req.body.overageRateMinor) : undefined,
        minimumChargeMinor: req.body?.minimumChargeMinor !== undefined ? Number(req.body.minimumChargeMinor) : undefined,
        tenantId: req.body?.tenantId,
        contractId: req.body?.contractId,
        effectiveStartDate: String(req.body?.effectiveStartDate || new Date().toISOString().slice(0, 10)),
        effectiveEndDate: req.body?.effectiveEndDate,
        createdBy: actor.actorEmail
      });
      res.status(201).json({ success: true, data: tariff });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/payg/consumption/sms', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const result = getPayg().ingestSmsUsageEvent({
        tenantId: String(req.body?.tenantId || ''),
        schoolId: String(req.body?.schoolId || req.body?.tenantId || ''),
        schoolInstanceId: req.body?.schoolInstanceId,
        provider: String(req.body?.provider || 'termii'),
        providerMessageRef: String(req.body?.providerMessageRef || ''),
        sourceRecordRef: String(req.body?.sourceRecordRef || ''),
        destinationCategory: req.body?.destinationCategory || 'local_ng',
        messageUnits: Number(req.body?.messageUnits || 1),
        deliveryStatus: req.body?.deliveryStatus || 'delivered',
        chargeOnFailedContracted: Boolean(req.body?.chargeOnFailedContracted),
        providerActualCostMinor: req.body?.providerActualCostMinor !== undefined ? Number(req.body.providerActualCostMinor) : undefined,
        currency: req.body?.currency,
        usageTimestamp: String(req.body?.usageTimestamp || new Date().toISOString()),
        providerStatementRef: req.body?.providerStatementRef,
        contractId: req.body?.contractId,
        actorId: actor.actorId
      });
      res.status(result.deduplicated ? 200 : 201).json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/payg/consumption/whatsapp', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const result = getPayg().ingestWhatsAppUsageEvent({
        tenantId: String(req.body?.tenantId || ''),
        schoolId: String(req.body?.schoolId || req.body?.tenantId || ''),
        schoolInstanceId: req.body?.schoolInstanceId,
        provider: String(req.body?.provider || 'meta_whatsapp'),
        providerMessageRef: String(req.body?.providerMessageRef || ''),
        sourceRecordRef: String(req.body?.sourceRecordRef || ''),
        billingCategory: req.body?.billingCategory || 'utility',
        providerBillingClassification: String(req.body?.providerBillingClassification || 'utility'),
        conversationsCount: req.body?.conversationsCount !== undefined ? Number(req.body.conversationsCount) : 1,
        deliveryStatus: req.body?.deliveryStatus || 'delivered',
        providerActualCostMinor: req.body?.providerActualCostMinor !== undefined ? Number(req.body.providerActualCostMinor) : undefined,
        currency: req.body?.currency,
        usageTimestamp: String(req.body?.usageTimestamp || new Date().toISOString()),
        providerStatementRef: req.body?.providerStatementRef,
        contractId: req.body?.contractId,
        actorId: actor.actorId
      });
      res.status(result.deduplicated ? 200 : 201).json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/payg/consumption/:eventId/reverse', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const result = getPayg().reverseConsumptionEvent({
        tenantId: String(req.body?.tenantId || ''),
        originalEventId: req.params.eventId,
        reason: String(req.body?.reason || ''),
        actorId: actor.actorEmail,
        isPlatformAdmin: true
      });
      res.status(201).json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/payg/invoices/consolidate', guards.requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const actor = resolveActor(req);
      const result = getPayg().generateConsolidatedPaygInvoice({
        tenantId: String(req.body?.tenantId || ''),
        schoolId: String(req.body?.schoolId || req.body?.tenantId || ''),
        billingPeriod: String(req.body?.billingPeriod || new Date().toISOString().slice(0, 7)),
        currency: String(req.body?.currency || 'NGN'),
        dueDate: req.body?.dueDate,
        creditAdjustmentMinor: req.body?.creditAdjustmentMinor !== undefined ? Number(req.body.creditAdjustmentMinor) : undefined,
        creditAdjustmentReason: req.body?.creditAdjustmentReason,
        exchangeRateSource: req.body?.exchangeRateSource,
        actorId: actor.actorEmail
      });
      res.status(result.reusedExisting ? 200 : 201).json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/payg/jobs/run', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const result = await getPayg().runScheduledJob({
        jobType: req.body?.jobType,
        asOfDate: String(req.body?.asOfDate || new Date().toISOString().slice(0, 10)),
        tenantId: req.body?.tenantId,
        billingPeriod: req.body?.billingPeriod
      });
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  router.post('/admin/commercial/payg/jobs/:jobId/recover', guards.requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const result = await getPayg().recoverFailedJob(req.params.jobId);
      res.json({ success: true, data: result });
    } catch (err) {
      handleCommercialError(res, err);
    }
  });

  return router;
}
