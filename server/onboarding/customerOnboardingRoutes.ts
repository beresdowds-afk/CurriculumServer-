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

export interface CreateCustomerOnboardingRouterOptions {
  getPool: () => DatabasePool | undefined;
  authorizationMiddleware: Pick<AuthorizationMiddleware, 'platformAdministrator'>;
  googleVerifier?: CustomerGoogleTokenVerifier | null;
  notifier?: CustomerOnboardingCmagNotifier | null;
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

  // --- Commercial Proposals & Customer Agreement Acceptance ---

  router.post('/customer/commercial/proposals', requireCentralCustomer, async (req: AuthenticatedCustomerRequest, res: Response) => {
    const pool = requirePool(res);
    if (!pool) return;
    try {
      const pb = options.resolvePublishedPriceBook
        ? await options.resolvePublishedPriceBook()
        : {
            versionCode: String(req.body?.priceBookVersionCode || ''),
            published: Boolean(req.body?.priceBookPublished)
          };
      const service = new CommercialEntitlementService(pool, { notifier: options.notifier ?? null });
      const proposal = await service.createCommercialProposal({
        onboardingApplicationId: String(req.body?.onboardingApplicationId || ''),
        customerId: req.centralCustomer!.customerId,
        iiapeProfileId: String(req.body?.iiapeProfileId || ''),
        iiapeProfileVersion: Number(req.body?.iiapeProfileVersion || 1),
        priceBookVersionCode: pb.versionCode,
        priceBookPublished: pb.published,
        currency: String(req.body?.currency || 'NGN'),
        billingPeriod: req.body?.billingPeriod || 'annual',
        setupAmountMinor: Number(req.body?.setupAmountMinor || 0),
        recurringAmountMinor: Number(req.body?.recurringAmountMinor || 0),
        taxAmountMinor: Number(req.body?.taxAmountMinor || 0),
        discountAmountMinor: Number(req.body?.discountAmountMinor || 0),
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
      const service = new CommercialEntitlementService(pool, { notifier: options.notifier ?? null });
      const accepted = await service.acceptCommercialAgreement(
        req.params.entitlementId,
        req.centralCustomer!.customerId,
        req.centralCustomer!.email
      );
      res.json({ success: true, data: accepted });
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
        const service = new CommercialEntitlementService(pool, { notifier: options.notifier ?? null });
        const updated = await service.authorizeZeroPaymentArrangement({
          entitlementId: req.params.entitlementId,
          authorizedByPlatformAdmin: principal.email || principal.userId || 'platform-admin',
          reason: String(req.body?.reason || '')
        });
        res.json({ success: true, data: updated });
      } catch (err) {
        sendOnboardingError(req, res, err);
      }
    }
  );

  return router;
}
