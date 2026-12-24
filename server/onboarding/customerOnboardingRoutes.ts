import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { DatabasePool } from '../db/postgres';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  CustomerAuthAndOnboardingService,
  CustomerOnboardingError,
  type CustomerGoogleTokenVerifier,
  type CustomerOnboardingCmagNotifier,
  type PublishedCatalogSnapshotForOnboarding
} from './customerAuthAndOnboardingService';
import { DurableIiapeService, IiapeServiceError } from '../iiape/durableIiapeService';
import {
  CommercialEntitlementError,
  CommercialEntitlementService
} from './commercialEntitlementService';
import type { CommercialPlatformEngine } from '../commercial/commercialPlatformEngine';
import type { BillingRemediationEngine } from '../billing/billingRemediationEngine';
import type { CanonicalSuiteId } from '../../packages/shared-types/src/commercialBillingArchitecture';

export interface CreateCustomerOnboardingRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'platformAdministrator'>;
  googleVerifier?: CustomerGoogleTokenVerifier | null;
  notifier?: CustomerOnboardingCmagNotifier | null;
  getCommercialEngine?: () => CommercialPlatformEngine;
  getBillingEngine?: () => BillingRemediationEngine;
  resolvePublishedPriceBook?: () => Promise<{ versionCode: string; published: boolean }>;
  resolveActiveCommercialCatalog?: () => Promise<PublishedCatalogSnapshotForOnboarding> | PublishedCatalogSnapshotForOnboarding;
  onProvisioningRequestSubmitted?: (event: {
    customerId: string;
    customerEmail: string;
    applicationId: string;
    requestReference: string;
    institutionName: string;
    commercialCatalogStatus: string;
    idempotentReplay: boolean;
  }) => void;
}

interface AuthenticatedCustomerRequest extends Request {
  centralCustomer?: {
    customerId: string;
    email: string;
  };
}

function extractBearerToken(req: Request): string {
  const header = String(req.headers.authorization || '').trim();
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function sendOnboardingError(req: Request, res: Response, err: unknown): void {
  if (
    err instanceof CustomerOnboardingError ||
    err instanceof IiapeServiceError ||
    err instanceof CommercialEntitlementError
  ) {
    res.status(err.httpStatus).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
      correlationId: req.correlationId
    });
    return;
  }
  res.status(500).json({
    success: false,
    code: 'CUSTOMER_ONBOARDING_INTERNAL_ERROR',
    error: err instanceof Error ? err.message : 'Customer onboarding service error.',
    correlationId: req.correlationId
  });
}

export function createCustomerOnboardingRouter(
  options: CreateCustomerOnboardingRouterOptions
): Router {
  const router = express.Router();

  const requirePool = (res: Response): DatabasePool | null => {
    const pool = options.getPool();
    if (!pool) {
      res.status(503).json({
        success: false,
        code: 'DATABASE_UNAVAILABLE',
        error: 'PostgreSQL persistence is required for customer onboarding.'
      });
      return null;
    }
    return pool;
  };

  const buildOnboardingService = (pool: DatabasePool) =>
    new CustomerAuthAndOnboardingService(pool, {
      googleVerifier: options.googleVerifier ?? null,
      notifier: options.notifier ?? null
    });

  const buildEntitlementService = (pool: DatabasePool) =>
    new CommercialEntitlementService(pool, {
      notifier: options.notifier ?? null,
      priceBookAuthority: options.getCommercialEngine?.() ?? null,
      billingEngine: options.getBillingEngine?.() ?? null
    });

  const requireCentralCustomer = (
    req: AuthenticatedCustomerRequest,
    res: Response,
    next: NextFunction
  ): void => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const token = extractBearerToken(req);
      const service = buildOnboardingService(pool);
      req.centralCustomer = service.verifyCustomerToken(token);
      next();
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  };

  // --- Central IAM Customer Authentication (Distinct from super_admin & SIRAT) ---

  router.post('/customer/auth/register', async (req: Request, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildOnboardingService(pool);
      const session = await service.registerCustomerAccount({
        email: String(req.body?.email || ''),
        fullName: String(req.body?.fullName || ''),
        password: String(req.body?.password || ''),
        phone: typeof req.body?.phone === 'string' ? req.body.phone : null,
        organizationRole: typeof req.body?.organizationRole === 'string' ? req.body.organizationRole : undefined
      });
      res.status(201).json({ success: true, data: session });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/auth/login', async (req: Request, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildOnboardingService(pool);
      const session = await service.authenticateCustomerPassword({
        email: String(req.body?.email || ''),
        password: String(req.body?.password || '')
      });
      res.json({ success: true, data: session });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/auth/google', async (req: Request, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildOnboardingService(pool);
      const session = await service.authenticateCustomerGoogle({
        idToken: String(req.body?.idToken || '')
      });
      res.json({ success: true, data: session });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  // --- Durable Save & Resume Customer Onboarding Applications ---

  router.get('/customer/onboarding/applications', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildOnboardingService(pool);
      const apps = await service.listOnboardingApplicationsForCustomer(req.centralCustomer!.customerId);
      res.json({ success: true, data: apps });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/onboarding/applications', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildOnboardingService(pool);
      const app = await service.saveOnboardingApplication(req.centralCustomer!.customerId, {
        applicationId: typeof req.body?.applicationId === 'string' ? req.body.applicationId : undefined,
        institutionName: String(req.body?.institutionName || ''),
        institutionSlug: typeof req.body?.institutionSlug === 'string' ? req.body.institutionSlug : undefined,
        schoolType: typeof req.body?.schoolType === 'string' ? req.body.schoolType : undefined,
        country: typeof req.body?.country === 'string' ? req.body.country : undefined,
        stateProvince: typeof req.body?.stateProvince === 'string' ? req.body.stateProvince : null,
        city: typeof req.body?.city === 'string' ? req.body.city : null,
        officialEmail: String(req.body?.officialEmail || req.centralCustomer!.email),
        officialPhone: typeof req.body?.officialPhone === 'string' ? req.body.officialPhone : null,
        representativeName: String(req.body?.representativeName || ''),
        representativeEmail: String(req.body?.representativeEmail || req.centralCustomer!.email),
        representativeRole: typeof req.body?.representativeRole === 'string' ? req.body.representativeRole : undefined,
        applicationFamily: req.body?.applicationFamily === 'app_curriculum_server' ? 'app_curriculum_server' : 'app_curriculum_flow',
        selectedSuites: Array.isArray(req.body?.selectedSuites) ? req.body.selectedSuites : [],
        selectedFeatures: Array.isArray(req.body?.selectedFeatures) ? req.body.selectedFeatures : undefined,
        selectedChildCapabilities: Array.isArray(req.body?.selectedChildCapabilities) ? req.body.selectedChildCapabilities : [],
        architecturePreferences: req.body?.architecturePreferences && typeof req.body.architecturePreferences === 'object' ? req.body.architecturePreferences : {},
        currentStep: typeof req.body?.currentStep === 'number' ? req.body.currentStep : 1,
        draftPayload: req.body?.draftPayload && typeof req.body.draftPayload === 'object' ? req.body.draftPayload : {}
      });
      res.status(req.body?.applicationId ? 200 : 201).json({ success: true, data: app });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.get('/customer/onboarding/applications/:applicationId', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildOnboardingService(pool);
      const app = await service.getOnboardingApplicationForCustomer(
        req.centralCustomer!.customerId,
        req.params.applicationId
      );
      res.json({ success: true, data: app });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  const handleCustomerProvisioningSubmission = async (
    req: AuthenticatedCustomerRequest,
    res: Response,
    explicitApplicationId?: string
  ) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildOnboardingService(pool);
      const idempotencyKey = String(
        req.get('Idempotency-Key') || req.get('X-Idempotency-Key') || req.body?.idempotencyKey || ''
      ).trim();

      const activeCatalog: PublishedCatalogSnapshotForOnboarding = options.resolveActiveCommercialCatalog
        ? await options.resolveActiveCommercialCatalog()
        : {
            available: false,
            versionCode: null,
            priceBookVersionId: null,
            currency: 'NGN',
            publicPlans: []
          };

      const submission = await service.submitCustomerProvisioningRequest(
        req.centralCustomer!.customerId,
        req.centralCustomer!.email,
        {
          applicationId:
            explicitApplicationId ||
            (typeof req.body?.applicationId === 'string' ? req.body.applicationId : undefined),
          idempotencyKey,
          institutionName: String(req.body?.institutionName || ''),
          institutionSlug: typeof req.body?.institutionSlug === 'string' ? req.body.institutionSlug : undefined,
          schoolType: typeof req.body?.schoolType === 'string' ? req.body.schoolType : undefined,
          country: typeof req.body?.country === 'string' ? req.body.country : undefined,
          stateProvince: typeof req.body?.stateProvince === 'string' ? req.body.stateProvince : null,
          city: typeof req.body?.city === 'string' ? req.body.city : null,
          officialEmail: String(req.body?.officialEmail || req.centralCustomer!.email),
          officialPhone: typeof req.body?.officialPhone === 'string' ? req.body.officialPhone : null,
          representativeName: String(req.body?.representativeName || ''),
          representativeEmail: String(req.body?.representativeEmail || req.centralCustomer!.email),
          representativeRole: typeof req.body?.representativeRole === 'string' ? req.body.representativeRole : undefined,
          applicationFamily:
            req.body?.applicationFamily === 'app_curriculum_server' ? 'app_curriculum_server' : 'app_curriculum_flow',
          selectedSuites: Array.isArray(req.body?.selectedSuites) ? req.body.selectedSuites : [],
          selectedFeatures: Array.isArray(req.body?.selectedFeatures) ? req.body.selectedFeatures : undefined,
          selectedChildCapabilities: Array.isArray(req.body?.selectedChildCapabilities)
            ? req.body.selectedChildCapabilities
            : [],
          architecturePreferences:
            req.body?.architecturePreferences && typeof req.body.architecturePreferences === 'object'
              ? req.body.architecturePreferences
              : {},
          commercialSelection:
            req.body?.commercialSelection && typeof req.body.commercialSelection === 'object'
              ? req.body.commercialSelection
              : undefined,
          draftPayload:
            req.body?.draftPayload && typeof req.body.draftPayload === 'object' ? req.body.draftPayload : {}
        },
        activeCatalog
      );

      options.onProvisioningRequestSubmitted?.({
        customerId: req.centralCustomer!.customerId,
        customerEmail: req.centralCustomer!.email,
        applicationId: submission.application.id,
        requestReference: submission.requestReference,
        institutionName: submission.application.institutionName,
        commercialCatalogStatus: submission.commercialCatalogStatus,
        idempotentReplay: submission.idempotentReplay
      });

      res.status(submission.idempotentReplay ? 200 : 202).json({
        success: true,
        data: submission
      });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  };

  router.post('/customer/onboarding/applications/submit', requireCentralCustomer, (req: AuthenticatedCustomerRequest, res: Response) => {
    void handleCustomerProvisioningSubmission(req, res);
  });

  router.post('/customer/onboarding/applications/:applicationId/submit', requireCentralCustomer, (req: AuthenticatedCustomerRequest, res: Response) => {
    void handleCustomerProvisioningSubmission(req, res, req.params.applicationId);
  });

  // --- Durable IIAPE Evaluation & Versioning ---

  router.post('/customer/iiape/evaluate', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const iiape = new DurableIiapeService(pool);
      const result = await iiape.evaluateAndCreateProfile({
        onboardingApplicationId: typeof req.body?.onboardingApplicationId === 'string' ? req.body.onboardingApplicationId : null,
        customerId: req.centralCustomer!.customerId,
        customerName: String(req.body?.customerName || req.body?.institutionName || ''),
        instanceType: req.body?.instanceType || 'full_school_management',
        applicationFamily: req.body?.applicationFamily === 'app_curriculum_server' ? 'app_curriculum_server' : 'app_curriculum_flow',
        selectedSuites: Array.isArray(req.body?.selectedSuites) ? req.body.selectedSuites : [],
        selectedFeatures: Array.isArray(req.body?.selectedFeatures) ? req.body.selectedFeatures : undefined,
        selectedChildCapabilities: Array.isArray(req.body?.selectedChildCapabilities) ? req.body.selectedChildCapabilities : [],
        expectedStudents: Number(req.body?.expectedStudents || 500),
        expectedFaculty: Number(req.body?.expectedFaculty || 40),
        expectedConcurrentUsers: Number(req.body?.expectedConcurrentUsers || 80),
        dataVolumeGb: Number(req.body?.dataVolumeGb || 20),
        availabilitySla: req.body?.availabilitySla || '99.5',
        requiresDedicatedDatabase: Boolean(req.body?.requiresDedicatedDatabase),
        requiresCustomDomain: Boolean(req.body?.requiresCustomDomain),
        securityTier: req.body?.securityTier || 'standard',
        budgetPreference: req.body?.budgetPreference || 'balanced',
        requestedDeploymentTarget: req.body?.requestedDeploymentTarget,
        createProject: Boolean(req.body?.createProject),
        projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined,
        parentOrganizationId: typeof req.body?.parentOrganizationId === 'string' ? req.body.parentOrganizationId : undefined,
        parentFolderId: typeof req.body?.parentFolderId === 'string' ? req.body.parentFolderId : undefined,
        customerOwnedDatabaseRequested: Boolean(req.body?.customerOwnedDatabaseRequested),
        actorIdentity: req.centralCustomer!.email
      });
      res.status(201).json({ success: true, data: result });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/iiape/profiles/:profileId/request', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const iiape = new DurableIiapeService(pool);
      const profile = await iiape.markCustomerRequested(req.params.profileId, req.centralCustomer!.customerId);
      res.json({ success: true, data: profile });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/iiape/profiles/:profileId/revise', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const iiape = new DurableIiapeService(pool);
      const profile = await iiape.reviseProfile(req.params.profileId, {
        actorIdentity: req.centralCustomer!.email,
        changeReason: String(req.body?.changeReason || 'Customer requested architecture revision'),
        selectedSuites: Array.isArray(req.body?.selectedSuites) ? req.body.selectedSuites : undefined,
        selectedFeatures: Array.isArray(req.body?.selectedFeatures) ? req.body.selectedFeatures : undefined,
        selectedChildCapabilities: Array.isArray(req.body?.selectedChildCapabilities) ? req.body.selectedChildCapabilities : undefined,
        requestedDeploymentTarget: req.body?.requestedDeploymentTarget,
        requiresDedicatedDatabase: typeof req.body?.requiresDedicatedDatabase === 'boolean' ? req.body.requiresDedicatedDatabase : undefined
      });
      res.json({ success: true, data: profile });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  // --- Commercial Proposals, Agreement Acceptance, Payment Initialization & Verification ---

  router.post('/customer/commercial/proposals', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const commercialEngine = options.getCommercialEngine?.() ?? null;
      if (!commercialEngine && !options.resolvePublishedPriceBook) {
        res.status(503).json({
          success: false,
          code: 'PRICE_BOOK_AUTHORITY_UNAVAILABLE',
          error: 'Authoritative Price Book service is unavailable. Commercial proposals cannot be issued without published server-side pricing.'
        });
        return;
      }
      if (commercialEngine) {
        await commercialEngine.ensureHydrated();
      }
      const pb = options.resolvePublishedPriceBook
        ? await options.resolvePublishedPriceBook()
        : (() => {
            const published = commercialEngine!.getPublishedPriceBook();
            return {
              versionCode: published?.versionCode || '',
              published: Boolean(published && published.status === 'published')
            };
          })();

      const billingPeriodRaw = String(req.body?.billingPeriod || 'annual');
      if (!['monthly', 'annual', 'lease_to_own', 'zero_payment'].includes(billingPeriodRaw)) {
        res.status(400).json({
          success: false,
          code: 'VALIDATION_FAILED',
          error: `Unsupported billingPeriod '${billingPeriodRaw}'.`
        });
        return;
      }

      const service = buildEntitlementService(pool);
      const proposal = await service.createCommercialProposal({
        onboardingApplicationId: String(req.body?.onboardingApplicationId || ''),
        customerId: req.centralCustomer!.customerId,
        iiapeProfileId: String(req.body?.iiapeProfileId || ''),
        iiapeProfileVersion: Number(req.body?.iiapeProfileVersion || 1),
        priceBookVersionCode:
          typeof req.body?.priceBookVersionCode === 'string' && req.body.priceBookVersionCode.trim()
            ? req.body.priceBookVersionCode.trim()
            : pb.versionCode,
        expectedPriceBookVersionId:
          typeof req.body?.expectedPriceBookVersionId === 'string'
            ? req.body.expectedPriceBookVersionId.trim()
            : undefined,
        priceBookPublished: pb.published,
        planId: typeof req.body?.planId === 'string' ? req.body.planId.trim() : undefined,
        serviceId: typeof req.body?.serviceId === 'string' ? req.body.serviceId.trim() : undefined,
        selectedSuites: Array.isArray(req.body?.selectedSuites)
          ? (req.body.selectedSuites.map(String) as CanonicalSuiteId[])
          : undefined,
        studentCapacityTierCode:
          typeof req.body?.studentCapacityTierCode === 'string'
            ? req.body.studentCapacityTierCode.trim()
            : undefined,
        currency: String(req.body?.currency || 'NGN'),
        billingPeriod: billingPeriodRaw as 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment',
        // Pass client-supplied amounts strictly for server-side tampering detection when Price Book authority is active
        setupAmountMinor: req.body?.setupAmountMinor !== undefined ? Number(req.body.setupAmountMinor) : undefined,
        recurringAmountMinor:
          req.body?.recurringAmountMinor !== undefined ? Number(req.body.recurringAmountMinor) : undefined,
        taxAmountMinor: req.body?.taxAmountMinor !== undefined ? Number(req.body.taxAmountMinor) : undefined,
        discountAmountMinor:
          req.body?.discountAmountMinor !== undefined ? Number(req.body.discountAmountMinor) : undefined,
        totalDueMinor: req.body?.totalDueMinor !== undefined ? Number(req.body.totalDueMinor) : undefined,
        promoCode: typeof req.body?.promoCode === 'string' ? req.body.promoCode.trim() : undefined,
        quotationValidDays:
          req.body?.quotationValidDays !== undefined ? Number(req.body.quotationValidDays) : undefined,
        termsSummary: String(req.body?.termsSummary || 'Standard Curriculum Server Commercial Terms')
      });
      res.status(201).json({ success: true, data: proposal });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/commercial/entitlements/:entitlementId/accept', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const commercialEngine = options.getCommercialEngine?.() ?? null;
      if (commercialEngine) {
        await commercialEngine.ensureHydrated();
      }
      const service = buildEntitlementService(pool);
      const accepted = await service.acceptCommercialAgreement(
        req.params.entitlementId,
        req.centralCustomer!.customerId,
        req.centralCustomer!.email,
        {
          expectedSnapshotHash:
            typeof req.body?.expectedSnapshotHash === 'string' ? req.body.expectedSnapshotHash.trim() : undefined
        }
      );
      res.json({ success: true, data: accepted });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.get('/customer/commercial/entitlements/:entitlementId', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildEntitlementService(pool);
      const status = await service.getEntitlementStatusForCustomer(
        req.params.entitlementId,
        req.centralCustomer!.customerId
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, data: status });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.get('/customer/commercial/entitlements/:entitlementId/payment-status', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const service = buildEntitlementService(pool);
      const status = await service.getEntitlementStatusForCustomer(
        req.params.entitlementId,
        req.centralCustomer!.customerId
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        data: {
          entitlementId: status.entitlement.id,
          onboardingApplicationId: status.entitlement.onboardingApplicationId,
          agreementStatus: status.entitlement.agreementStatus,
          invoiceReference: status.entitlement.invoiceReference,
          paymentReference: status.entitlement.paymentReference,
          paymentProvider: status.entitlement.paymentProvider,
          settlementStatus: status.entitlement.settlementStatus,
          settlementVerifiedAt: status.entitlement.settlementVerifiedAt,
          entitlementStatus: status.entitlement.entitlementStatus,
          currency: status.entitlement.currency,
          totalDueMinor: status.entitlement.totalDueMinor,
          commercialSnapshotHash:
            typeof status.entitlement.proposal.commercialSnapshotHash === 'string'
              ? status.entitlement.proposal.commercialSnapshotHash
              : null,
          invoice: status.invoice,
          obligation: status.obligation,
          transactions: status.transactions,
          receipts: status.receipts,
          subscription: status.subscription
        }
      });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/commercial/entitlements/:entitlementId/payments/initialize', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const providerRaw = String(req.body?.provider || 'paystack').trim().toLowerCase();
      if (providerRaw !== 'paystack' && providerRaw !== 'flutterwave') {
        res.status(400).json({
          success: false,
          code: 'INVALID_PAYMENT_PROVIDER',
          error: `Unsupported payment provider '${providerRaw}'. Supported online providers: paystack, flutterwave.`
        });
        return;
      }
      const idempotencyKey = String(
        req.get('Idempotency-Key') || req.get('X-Idempotency-Key') || req.body?.idempotencyKey || ''
      ).trim();
      const callbackUrl = String(
        req.body?.callbackUrl ||
          process.env.BILLING_PAYMENTS_RETURN_URL ||
          'https://curriculumserver.com.ng/onboarding/payment-return'
      ).trim();
      const service = buildEntitlementService(pool);
      const initialized = await service.initializeEntitlementPayment({
        entitlementId: req.params.entitlementId,
        customerId: req.centralCustomer!.customerId,
        customerEmail: req.centralCustomer!.email,
        provider: providerRaw,
        idempotencyKey,
        callbackUrl,
        clientSuppliedAmountMinor:
          req.body?.amountMinor !== undefined ? Number(req.body.amountMinor) : undefined,
        clientSuppliedCurrency:
          typeof req.body?.currency === 'string' ? req.body.currency : undefined,
        rawClientPayload: req.body
      });
      res.status(initialized.reusedIdempotent ? 200 : 201).json({ success: true, data: initialized });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/commercial/entitlements/:entitlementId/payments/verify', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const providerRaw = String(req.body?.provider || 'paystack').trim().toLowerCase();
      if (providerRaw !== 'paystack' && providerRaw !== 'flutterwave' && providerRaw !== 'bank_transfer') {
        res.status(400).json({
          success: false,
          code: 'INVALID_PAYMENT_PROVIDER',
          error: `Unsupported payment provider '${providerRaw}'.`
        });
        return;
      }
      const service = buildEntitlementService(pool);
      const updated = await service.verifyPaymentAndActivateEntitlement({
        entitlementId: req.params.entitlementId,
        customerId: req.centralCustomer!.customerId,
        paymentReference: String(req.body?.paymentReference || req.body?.reference || ''),
        provider: providerRaw,
        expectedInvoiceReference:
          typeof req.body?.expectedInvoiceReference === 'string' ? req.body.expectedInvoiceReference : undefined,
        expectedOnboardingApplicationId:
          typeof req.body?.expectedOnboardingApplicationId === 'string'
            ? req.body.expectedOnboardingApplicationId
            : undefined,
        rawClientPayload: req.body
      });
      res.json({ success: true, data: updated });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  router.post('/customer/commercial/webhooks/:provider', async (req: Request, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const providerRaw = String(req.params.provider || '').trim().toLowerCase();
      if (providerRaw !== 'paystack' && providerRaw !== 'flutterwave') {
        res.status(400).json({
          success: false,
          code: 'INVALID_WEBHOOK_PROVIDER',
          error: `Unsupported commercial payment webhook provider '${providerRaw}'.`
        });
        return;
      }
      const rawBody =
        (req as Request & { rawBody?: Buffer }).rawBody ??
        (Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {})));
      const service = buildEntitlementService(pool);
      const outcome = await service.reconcileProviderWebhook({
        provider: providerRaw,
        rawBody,
        headers: req.headers
      });
      res.status(200).json({ success: true, data: outcome });
    } catch (err) {
      sendOnboardingError(req, res, err);
    }
  });

  // --- Platform Administrator Approval Gates (Strictly super_admin) ---

  router.post(
    '/platform/onboarding/applications/:applicationId/verification-outcome',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const service = buildOnboardingService(pool);
        const updated = await service.recordInstitutionalVerificationOutcome({
          applicationId: req.params.applicationId,
          verificationCaseId: String(req.body?.verificationCaseId || ''),
          institutionApproved: Boolean(req.body?.institutionApproved),
          representativeKycCompleted: Boolean(req.body?.representativeKycCompleted),
          actorIdentity: principal.email || principal.userId || 'platform-admin'
        });
        res.json({ success: true, data: updated });
      } catch (err) {
        sendOnboardingError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/iiape/profiles/:profileId/approve',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const iiape = new DurableIiapeService(pool);
        const approved = await iiape.approveProfile(
          req.params.profileId,
          principal.email || principal.userId || 'platform-admin'
        );
        res.json({ success: true, data: approved });
      } catch (err) {
        sendOnboardingError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/commercial/entitlements/:entitlementId/authorize-zero-payment',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const service = buildEntitlementService(pool);
        const updated = await service.authorizeZeroPaymentArrangement({
          entitlementId: req.params.entitlementId,
          authorizedByPlatformAdmin: principal.email || principal.userId || 'platform-admin',
          actorRole: principal.role,
          reason: String(req.body?.reason || ''),
          policyCode: typeof req.body?.policyCode === 'string' ? req.body.policyCode : undefined,
          policyAllowsZeroPayment:
            req.body?.policyAllowsZeroPayment !== undefined ? Boolean(req.body.policyAllowsZeroPayment) : undefined,
          expiresAt: typeof req.body?.expiresAt === 'string' ? req.body.expiresAt : null,
          expectedSnapshotHash:
            typeof req.body?.expectedSnapshotHash === 'string' ? req.body.expectedSnapshotHash : undefined
        });
        res.json({ success: true, data: updated });
      } catch (err) {
        sendOnboardingError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/commercial/entitlements/:entitlementId/governance',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const actionRaw = String(req.body?.action || '').trim().toLowerCase();
        if (actionRaw !== 'suspend' && actionRaw !== 'revoke' && actionRaw !== 'reinstate') {
          res.status(400).json({
            success: false,
            code: 'VALIDATION_FAILED',
            error: "Governance action must be 'suspend', 'revoke', or 'reinstate'."
          });
          return;
        }
        const service = buildEntitlementService(pool);
        const updated = await service.setEntitlementGovernanceStatus({
          entitlementId: req.params.entitlementId,
          action: actionRaw,
          actorIdentity: principal.email || principal.userId || 'platform-admin',
          actorRole: principal.role,
          reason: String(req.body?.reason || 'Platform administrator commercial governance action')
        });
        res.json({ success: true, data: updated });
      } catch (err) {
        sendOnboardingError(req, res, err);
      }
    }
  );

  router.post(
    '/platform/commercial/entitlements/:entitlementId/refund',
    options.authorizationMiddleware.platformAdministrator,
    async (req: Request, res: Response) => {
      const pool = requirePool(res);
      if (!pool) return;
      try {
        const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
        const idempotencyKey = String(
          req.get('Idempotency-Key') || req.get('X-Idempotency-Key') || req.body?.idempotencyKey || ''
        ).trim();
        const service = buildEntitlementService(pool);
        const refunded = await service.processEntitlementRefund({
          entitlementId: req.params.entitlementId,
          amountMinor: Number(req.body?.amountMinor),
          reason: String(req.body?.reason || ''),
          idempotencyKey,
          authorizedByPlatformAdmin: principal.email || principal.userId || 'platform-admin',
          actorRole: principal.role
        });
        res.status(refunded.reusedIdempotent ? 200 : 201).json({ success: true, data: refunded });
      } catch (err) {
        sendOnboardingError(req, res, err);
      }
    }
  );

  return router;
}
