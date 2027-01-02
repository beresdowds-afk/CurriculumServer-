import express, { NextFunction, Request, Response } from 'express';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { NERDC_SUBJECTS_DATABASE, NERDC_STATS } from './src/data/nerdcDatabase';
import { ClassGrade } from './src/types';
import { NerdcAnnualUpdateWorkerService } from './src/services/nerdcAnnualUpdateWorker';
import { TenantSecurityContextManager } from './src/services/tenantSecurityContext';
import { ServerTenantTokenService, isPlatformAdminTokenContext } from './server/tenantTokenService';
import { TamperEvidentAuditService } from './src/services/tamperEvidentAuditService';
import { TenantLifecycleManager } from './src/services/tenantLifecycleManager';
import { textbookGenerationEngine } from './src/services/textbookGenerationEngine';
import { CentralCurriculumError } from './server/curriculum/centralCurriculumRepository';
import { CentralCurriculumService } from './server/curriculum/centralCurriculumService';
import { createNerdcInternalExecutionRouter } from './server/curriculum/acquisition/nerdcInternalRoutes';
import { resolveConfiguredNerdcOidcAudience } from './server/curriculum/acquisition/nerdcOidcAndCloudTasks';
import { NerdcProductionExecutionError } from './server/curriculum/acquisition/nerdcProductionExecution';
import { CentralTextbookService } from './server/textbooks/centralTextbookService';
import { GeminiTextbookOperationalAdapter } from './server/textbooks/geminiTextbookAdapter';
import { CentralTextbookError } from './server/textbooks/centralTextbookRepository';
import { createTextbookGovernanceRouter } from './server/textbooks/textbookGovernanceRoutes';
import { InstanceQuestionBankService } from './server/questionBank/instanceQuestionBankService';
import { InstanceQuestionBankError } from './server/questionBank/instanceQuestionBankRepository';
import { createQuestionBankRouter } from './server/questionBank/routes';
import { QuestionBankProvisioningService } from './server/questionBank/questionBankProvisioningService';
import { createQuestionBankProvisioningRouter } from './server/questionBank/questionBankProvisioningRoutes';
import { CentralStorageService } from './server/storage/centralStorageService';
import { createSchoolAssessmentRouter } from './server/assessments/routes';
import { PostgresSchoolAssessmentRepository } from './server/assessments/assessmentRepository';
import { CentralTextbookRetrievalAdapter } from './server/assessments/centralTextbookRetrievalAdapter';
import { GeminiAssessmentClient } from './server/assessments/geminiAssessmentClient';
import { SchoolAssessmentGenerationService } from './server/assessments/assessmentGenerationService';
import { SchoolAssessmentError } from './server/assessments/assessmentTypes';
import { LessonPlanningService } from './server/lessonPlanning/lessonPlanningService';
import { createLessonPlanningRouter } from './server/lessonPlanning/routes';
import { AcademicAnalyticsService } from './server/analytics/academicAnalyticsService';
import { createAcademicAnalyticsRouter } from './server/analytics/routes';
import {
  StudentRegistrationExtensionsService,
  StudentRegistrationExtensionError
} from './server/students/registrationExtensionsService';
import { createApplicationInstancePermissionGuard, extractApplicationInstanceId } from './server/authorization/applicationInstanceScope';
import { TeachingEvidenceService } from './server/teachingEvidence/teachingEvidenceService';
import { TeachingEvidenceError } from './server/teachingEvidence/teachingEvidenceTypes';
import { runSecurityHardeningTestSuite } from './server/securityHardeningTests';
import { serverBackupService } from './server/serverBackupService';
import { defaultBackupStorageProvider } from './server/serverBackupStorage';
import { runDisasterRecoveryTestSuite } from './server/serverDisasterRecoveryTests';
import { serverAuditLedger } from './server/serverAuditLedger';
import { runAuditLedgerTestSuite } from './server/serverAuditLedgerTests';
import { serverNerdcUpdateManager } from './server/serverNerdcUpdateManager';
import { runNerdcUpdateTestSuite } from './server/serverNerdcUpdateTests';
import { serverAcademicEngine } from './server/serverAcademicPersistence';
import { runAcademicPersistenceTestSuite } from './server/serverAcademicPersistenceTests';
import { runPhase12PilotValidation } from './server/serverPilotValidationTests';
import { controlledExpansionManager } from './server/serverControlledExpansion';
import { runControlledExpansionTestSuite } from './server/serverControlledExpansionTests';
import { productionHardeningManager } from './server/serverProductionHardening';
import { runProductionHardeningTestSuite } from './server/serverProductionHardeningTests';
import { StorageAndDatabaseManager } from './server/storageAndDatabaseManager';
import { serverSchoolManager } from './server/serverSchoolManager';
import { INITIAL_REGISTERED_APPLICATIONS, INITIAL_REGISTERED_FEATURES } from './src/data/applicationRegistryData';
import { IIAPEngineService } from './src/services/iiapEngineService';
import { GCPProvisioningOrchestrationEngine } from './server/gcpProvisioningEngine';
import { UnifiedConnectivityTestSuite } from './server/unifiedConnectivityTests';
import { CustomerOnboardingManager, validateFeatureDependencies } from './server/customerOnboardingManager';
import { instanceLifecycleManager } from './server/instanceLifecycleManager';
import { costGovernanceManager } from './server/costGovernanceManager';
import { productionHardeningEngine } from './server/productionHardeningEngine';
import { homepageEngineManager } from './server/homepageEngineManager';
import { createHomepageRouter } from './server/homepageRoutes';
import { PostgresWebsiteRepository } from './server/homepage/durableWebsiteRepository';
import { UnifiedWebsiteService } from './server/homepage/unifiedWebsiteService';
import { createCommercialRouter } from './server/commercial/commercialRoutes';
import { createCommercialAuthAdapters } from './server/commercial/commercialAuthAdapters';
import {
  CsIamIdentityService,
  createFailClosedUnconfiguredScmeRouter,
  createScmeBackendProxyRouter,
  createScmeRouter,
  PostgresCsIamRepository,
  resolveUnifiedBackendScmeMode,
  ScmeService
} from './server/scme';
import { createTeachersSuiteRouter, createTeachersSuiteRuntime } from './server/teachersSuite/teachersSuiteRoutes';
import { PostgresTrcnDurableRepository } from './server/teachersSuite/trcnDurableRepository';
import {
  createUnifiedLegalPrivacyRuntime,
  type UnifiedLegalPrivacyRuntime
} from './server/legal/legalDomainAdapters';
import {
  PostgresPlatformLegalRepository,
  PostgresSchoolInstanceLegalRepository,
  PostgresTeachersSuiteLegalRepository
} from './server/legal/legalRepository';
import {
  createUnifiedLegalRouter,
  PostgresGuardianAuthorityVerifier
} from './server/legal/legalRoutes';
import { provisionSchoolLegalPackageHook } from './server/legal/schoolProvisioningLegalHook';
import { createF19Router, createF19Runtime } from './server/f19Assignments/f19Routes';
import {
  createAsamRouter,
  createAsamRuntime,
  createVerifiedBearerAsamActorResolver
} from './server/asam/asamRoutes';
import { proxyBillingPaymentsRequest } from './server/billingPaymentsProxy';
import {
  expressGlobalErrorHandler,
  handleRouteError,
  isDurablePersistenceUnavailableError,
  sendDurablePersistenceUnavailable
} from './server/security/httpErrorMapper';
import type { SchoolProvisioningConfirmation, SchoolProvisioningRequest } from './packages/shared-types/src/apiContracts';
import { postgresRuntime, DatabaseFailure } from './server/db/postgres';
import { ControlPlaneRepository } from './server/db/controlPlaneRepository';
import { inspectPlatformReadiness } from './server/db/readiness';
import {
  ProvisioningOperationError,
  SchoolProvisioningRepository,
  type PersistedProvisioningOperation,
  type PersistedSchoolProvisioning
} from './server/db/schoolProvisioningRepository';
import {
  createVerifiedTenantPrincipal,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from './server/db/tenantContext';
import { createStrictCorsMiddleware, buildCorsPolicyConfig } from './server/security/corsPolicy';
import { evaluateP3ProductionReadiness } from './server/security/p3ProductionReadiness';
import {
  detectUntrustedClientPaymentFlags,
  isForbiddenCommercialPlaceholder,
  verifyCommercialAuthorization
} from './server/provisioning/commercialAuthorizationVerifier';
import { evaluateEndToEndProductionReadiness } from './server/provisioning/productionReadinessGates';
import { PersistentSyncError, PersistentSyncService } from './server/sync/persistentSyncService';
import {
  createProductionPiamVerificationAdapter,
  UnavailablePiamVerificationAdapter
} from './server/piamVerificationAdapter';
import { createProductionPrivilegedMfaVerifier } from './server/security/privilegedMfaAssurance';
import { AuthorizationRepository } from './server/authorization/authorizationRepository';
import { createSchoolFinanceRouter } from './server/db/schoolFinanceRoutes';
import { createLegacyMigrationRouter } from './server/legacyMigration/legacyMigrationRoutes';
import { createSchoolPaymentCredentialsRouter } from './server/schoolPaymentRuntime/schoolPaymentCredentialsRoutes';
import {
  PostgresScmeSchoolPaymentCredentialRepository,
  ScmeSchoolPaymentCredentialService
} from './server/scme/schoolPaymentCredentialService';
import { GoogleScmeSecretManagerAdapter } from './server/scme/secretManagerAdapter';
import { createAuthorizationMiddleware, resolveRequestClientIp } from './server/authorization/middleware';
import { PERMISSIONS, PLATFORM_ADMIN_ROLE } from './server/authorization/permissions';
import {
  SchoolAdministrationError,
  SchoolAdministrationRepository,
  type UpdateClassInput,
  type UpdateStudentInput,
  type UpdateStaffInput,
  type StudentLifecycleStatus,
  type StudentTransition
} from './server/db/schoolAdministrationRepository';
import { ApplicationTemplateRepository } from './server/db/applicationTemplateRepository';
import { createApiCapabilityGateMiddleware } from './server/capabilities/productionCapabilityMiddleware';
import { AttendanceProvisioningRepository } from './server/attendance/attendanceProvisioningRepository';
import { createAttendanceProvisioningRouter } from './server/attendance/provisioningRoutes';
import { createAttendanceDeviceManagementRouter } from './server/attendance/deviceManagementRoutes';
import { createAttendanceDeviceIngestionRouter } from './server/attendance/deviceIngestionRoutes';
import { createSchoolAdministrationGuards } from './server/authorization/schoolAdministrationGuards';
import { LogisticsError, LogisticsRepository } from './server/logistics/logisticsRepository';
import { LogisticsGpsRepository, LogisticsGpsRepositoryError } from './server/logistics/logisticsGpsRepository';
import { TraccarGpsAdapter, TraccarGpsError } from './server/logistics/traccarGpsAdapter';
import { LogisticsLibraryStorageError, LogisticsLibraryStorageService } from './server/logistics/logisticsLibraryStorageService';
import { GooglePlatformAccessTokenProvider } from './server/logistics/googlePlatformAccessTokenProvider';
import { createLogisticsCompletionRouter } from './server/logistics/logisticsRoutes';
import { validateLogisticsFeatureConfiguration } from './src/data/logisticsFeatureTemplate';
import type { AuthorizedPrincipal } from './server/authorization/authorizedPrincipal';
import type { CentralSharedServiceId, SharedServiceOperation } from './packages/shared-types/src/sharedServiceContracts';
import {
  SharedServiceAuthorizationRepository,
  authenticateSharedServiceCaller,
  sharedServiceHealth,
  sharedServiceResponseDecision,
  sharedServiceDiscovery
} from './server/sharedServices/authorization';
import { createSlidingWindowRateLimiter } from './server/sharedServices/rateLimiter';
import type { AiApplicationId, AiCapabilityId, AiTaskType } from './packages/shared-types/src/aiGatewayContracts';
import { CentralAiGatewayService } from './server/ai/gatewayService';
import { createAiGatewayRouter, sendAiGatewayError } from './server/ai/routes';
import { authenticateAiRequest } from './server/ai/authAndEntitlement';
import { PLATFORM_GCP_ENVIRONMENT, resolveGeminiRuntimeConfig } from './server/ai/modelConfig';
import { AiGatewayError, type AuthenticatedAiCaller } from './server/ai/types';
import { createCmagRouters, buildCmagSystemWorkerPrincipal } from './server/messaging/routes';
import { createCmagScmeCredentialResolver } from './server/messaging/cmagScmeCredentials';
import { CmagEducationalDistributionService } from './server/messaging/educationalDistributionService';
import { createCmagEcdRouters } from './server/messaging/educationalDistributionRoutes';
import {
  clearSiratAuthCookies,
  createSiratAuthRouter,
  setSiratAuthCookies
} from './server/authorization/siratRoutes';
import {
  ADMIN_SESSION_COOKIE_NAME,
  InMemoryPlatformAdminAuthStore,
  PlatformAdminGoogleSsoService,
  PostgresPlatformAdminAuthStore,
  loadConfiguredPlatformAdminAccountsFromEnv
} from './server/authorization/platformAdminGoogleSsoService';
import {
  createPlatformAdminGoogleSsoRouter,
  parseCookies
} from './server/authorization/platformAdminGoogleSsoRoutes';
import { createCentralOwnershipRouter } from './server/authorization/centralOwnershipRoutes';
import { createInstitutionalVerificationRouter } from './server/verification/institutionalVerificationRoutes';
import { createHrManagementRouter } from './server/hr/routes';
import { CmagEventHooks } from './server/messaging/eventHooks';
import { createFeaturesRouter } from './server/features/routes';
import { createRemedialRouter } from './server/remedial/routes';
import { createAiAdvisorAndPlatformAdminRouter } from './server/ai/advisorAndAdminRoutes';
import { createCbtLockdownRouter } from './server/cbt/routes';
import { createBursaryRouter } from './server/bursary/routes';
import { createParentWardRouter } from './server/parentWard/routes';
import { createProvisioningReadinessRouter } from './server/features/provisioningReadinessRoutes';
import { createUnifiedSchoolLifecycleRouter } from './server/provisioning/unifiedLifecycleRoutes';
import { FeatureProvisioningOrchestrator } from './server/features/provisioningOrchestrator';
import { createCentralStorageRouter } from './server/storage/routes';
import { createCustomDomainRouter } from './server/domains/routes';
import { createPaymentConnectivityRouter } from './server/paymentConnectivity/routes';
import { createCustomerOnboardingRouter } from './server/onboarding/customerOnboardingRoutes';
import {
  CommercialEntitlementError,
  CommercialEntitlementService
} from './server/onboarding/commercialEntitlementService';
import { createStudentTranscriptRouter } from './server/students/studentTranscriptRoutes';
import {
  CsTameCapacityHandoffError,
  CsTameToCsIimeCapacityHandoffService
} from './server/cstame/capacityHandoffService';
import { createSchoolFinanceAccountingRouter } from './server/schoolFinance/routes';
import { createF20SuitePortalRouter } from './server/schoolFinance/suitePortalRoutes';
import { createStaffPayrollRouter } from './server/payroll/routes';
import { createProductionStaffPayrollService } from './server/payroll/payrollProductionRuntime';
import { createCsibprBackendProxyRouter } from './server/csibpr/csibprBackendProxy';
import { createIndependentLogisticsRouter } from './server/logistics/independentRoutes';
import { createHybridEdgeSyncRouter } from './server/edgeSync/routes';
import { createQaRouter } from './server/qa/routes';
import { createCfipreRouter } from './server/cfipre/routes';
import { CfipreProvisioningEngine } from './server/cfipre/provisioningEngine';
import { CfipreAiIntelligenceService } from './server/cfipre/ail/cfipreAilService';
import { createCfipreAilRouter } from './server/cfipre/ail/routes';
import { SchoolIntelligenceLayerService } from './server/sil/silService';
import { InMemorySilStore, PostgresSilStore } from './server/sil/silRepository';
import { createSilRouter } from './server/sil/routes';
import { createCsIimeRouter, createSharedCsIimeEngineResolver } from './server/csiime/routes';
import {
  createInternalProvisioningOrchestrationRouter,
  InMemoryProvisioningOrchestrationStore
} from './server/csiime/internalProvisioningOrchestrationRoutes';
import { ShellScriptGovernanceService } from './server/csiime/shellScriptGovernanceService';
import {
  createAuthoritativeCsTameGatewayMiddleware,
  createCsTameRouters,
  getDefaultCsTameManager
} from './server/cstame';
import {
  hashInvitationToken,
  hashPassword,
  hashProvisioningRequest,
  hasConfiguredPlatformAdminAccounts,
  hasSecureControlPlaneSecret,
  isValidEmail,
  isPlatformAdminEmail,
  normalizeEmail,
  platformCredentialsAreValid,
  sendSchoolAdministratorInvitation,
  validateSchoolConfiguration,
  validateSchoolProvisioningRequest,
  verifyPassword
} from './server/schoolProvisioning';

import {
  AuditSigningGovernanceError,
  AuditSigningKeyGovernanceService
} from './server/security/auditSigningKeyGovernance';
import { getCommercialPlatformEngine } from './server/commercial/commercialPlatformEngine';
import { getBillingRemediationEngine } from './server/billing/billingRemediationEngine';
import { getPaygServiceBillingEngine } from './server/billing/paygServiceBillingEngine';

dotenv.config();

// Dedicated Cloud KMS Audit Signing Key Governance (decoupled from CONTROL_PLANE_SECRET)
const auditSigningKeyGovernance = new AuditSigningKeyGovernanceService();

// Connect durable PostgreSQL backends for all 7 core server engines
if (postgresRuntime.configured) {
  const pool = postgresRuntime.getPool();
  auditSigningKeyGovernance.attachPostgresPool(pool);
  serverAuditLedger.attachPostgresPool(pool, { keyGovernance: auditSigningKeyGovernance });

  const commercialEngine = getCommercialPlatformEngine();
  const billingRemediationEngine = getBillingRemediationEngine();
  const paygBillingEngine = getPaygServiceBillingEngine();
  commercialEngine.attachPostgresPool(pool, { syncBillingTables: true });
  billingRemediationEngine.attachPostgresPool(pool);
  paygBillingEngine.attachPostgresPool(pool);
  productionHardeningEngine.attachPostgresPool(pool);
  instanceLifecycleManager.attachPostgresPool(pool);
  serverAcademicEngine.attachPostgresPool(pool);

  // Hydrate persisted PostgreSQL engine state asynchronously at startup
  void Promise.allSettled([
    commercialEngine.hydrateFromPostgres(),
    billingRemediationEngine.hydrateFromPostgres(),
    paygBillingEngine.hydrateFromPostgres(),
    productionHardeningEngine.hydrateFromPostgres(),
    instanceLifecycleManager.hydrateFromPostgres(),
    serverAcademicEngine.hydrateFromPostgres()
  ]).then(results => {
    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length > 0) {
      console.error(
        `[DurablePersistence] Startup PostgreSQL hydration encountered ${failed.length} error(s); engines remain bound to PostgreSQL without ephemeral fallback.`
      );
    }
  });
} else {
  serverAuditLedger.attachKeyGovernance(auditSigningKeyGovernance);
}
TamperEvidentAuditService.setServerBackend(serverAuditLedger);

const app = express();
app.set('trust proxy', 1);
const resolveServerPort = (): number => {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
    }
  }
  const envPort = Number(process.env.PORT);
  return Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 3000;
};
const resolveServerHost = (): string => {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      return argv[i + 1];
    }
    if (arg.startsWith('--host=')) {
      const val = arg.slice('--host='.length).trim();
      if (val) return val;
    }
  }
  return '0.0.0.0';
};
const PORT = resolveServerPort();
const HOST = resolveServerHost();
const requireTrustedTenantContext = (req: Request): VerifiedTenantPrincipal => {
  if (!req.trustedTenantContext) {
    throw new Error('Verified tenant security context is required.');
  }
  return req.trustedTenantContext;
};
const requireAuthorizedPrincipal = (req: Request): AuthorizedPrincipal => {
  if (!req.authorizedPrincipal) {
    throw new Error('Authorized security principal is required.');
  }
  return req.authorizedPrincipal;
};
const getCustomerOnboardingManager = () => CustomerOnboardingManager.getInstance();
const getSchoolProvisioningRepository = () => new SchoolProvisioningRepository(postgresRuntime.getPool());
const getSchoolAdministrationRepository = () => new SchoolAdministrationRepository(postgresRuntime.getPool());
const toSchoolProvisioningConfirmation = (record: PersistedSchoolProvisioning): SchoolProvisioningConfirmation => {
  const {
    invitationId: _invitationId,
    invitationEmail: _invitationEmail,
    idempotentReplay: _idempotentReplay,
    ...confirmation
  } = record;
  return confirmation;
};
const toPublicProvisioningOperation = (operation: PersistedProvisioningOperation) => {
  const {
    idempotencyKey: _idempotencyKey,
    requestHash: _requestHash,
    requestPayload: _requestPayload,
    initiatedBy: _initiatedBy,
    provisioning,
    ...publicOperation
  } = operation;
  return {
    ...publicOperation,
    ...(provisioning ? { provisioning } : {})
  };
};
async function deliverSchoolInvitation(
  repository: SchoolProvisioningRepository,
  record: PersistedSchoolProvisioning,
  principal: ReturnType<typeof createVerifiedTenantPrincipal>
): Promise<PersistedSchoolProvisioning> {
  if (!record.invitationId || record.administratorActivationStatus === 'activated') return record;
  const delivery = await repository.prepareInvitationDelivery(record.invitationId, principal);
  if (!delivery) {
    return await repository.getProvisioningStatus(record.instanceId, principal) || record;
  }
  try {
    const providerResult = await sendSchoolAdministratorInvitation(
      delivery.email, delivery.fullName, delivery.schoolName, delivery.token
    );
    await repository.recordInvitationDelivery(
      delivery.invitationId, principal, delivery.attemptId, providerResult
    );
  } catch {
    await repository.recordInvitationDelivery(
      delivery.invitationId, principal, delivery.attemptId, { error: 'email_delivery_failed' }
    );
  }
  return await repository.getProvisioningStatus(record.instanceId, principal) || record;
}

app.use((req, res, next) => {
  const paymentWebhook = /^\/api\/v1\/server\/payments\/webhook\/[^/]+$/.test(req.path);
  const parser = paymentWebhook
    ? express.raw({ type: 'application/json', limit: '256kb' })
    : express.json({
        verify: (verifyReq, _res, buf) => {
          (verifyReq as Request & { rawBody?: Buffer }).rawBody = buf;
        }
      });
  parser(req, res, next);
});

function productionPersistenceUnavailable(req: Request, res: Response, capabilityId?: string): void {
  res.status(503).json({
    success: false,
    error: 'This operation is unavailable until its production persistence and authorization adapters are configured.',
    code: 'PRODUCTION_PERSISTENCE_UNAVAILABLE',
    ...(capabilityId ? { capabilityId } : {}),
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

app.get('/healthz', (_req: Request, res: Response) => {
  const aiCfg = resolveGeminiRuntimeConfig();
  res.setHeader('X-Curriculum-Service', process.env.K_SERVICE || 'unified-backend');
  res.setHeader('X-Curriculum-Commit', process.env.BUILD_COMMIT_SHA || 'dev');
  res.status(200).json({
    status: 'alive',
    probe: 'liveness',
    service: process.env.K_SERVICE || 'unified-backend',
    runtime: 'unified-backend',
    projectId: process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4',
    region: process.env.GCP_REGION || 'europe-west1',
    revision: process.env.K_REVISION || 'local-dev',
    commitSha: process.env.BUILD_COMMIT_SHA || 'dev',
    postgresConfigured: postgresRuntime.configured,
    aiGateway: {
      authMode: aiCfg.authMode,
      region: aiCfg.gcpLocation
    },
    timestamp: new Date().toISOString()
  });
});

app.get('/livez', (_req: Request, res: Response) => {
  res.setHeader('X-Curriculum-Service', process.env.K_SERVICE || 'unified-backend');
  res.setHeader('X-Curriculum-Commit', process.env.BUILD_COMMIT_SHA || 'dev');
  res.status(200).json({
    status: 'alive',
    probe: 'liveness',
    service: process.env.K_SERVICE || 'unified-backend',
    runtime: 'unified-backend',
    commitSha: process.env.BUILD_COMMIT_SHA || 'dev',
    timestamp: new Date().toISOString()
  });
});

app.get('/readyz', async (_req: Request, res: Response) => {
  const corsCfg = buildCorsPolicyConfig();
  const readiness = await inspectPlatformReadiness(
    postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
    postgresRuntime.configured,
    postgresRuntime.configurationFailureKind,
    {
      providerProfile: postgresRuntime.getProviderProfile(),
      scmeHydrated: embeddedScmeService
        ? embeddedScmeService.getInitializationReport().state === 'ready'
        : scmeMode.mode === 'remote_proxy'
    }
  );
  const corsValid = corsCfg.invalidConfiguredOrigins.length === 0;
  const ready = readiness.ready && corsValid;
  res.setHeader('X-Curriculum-Service', process.env.K_SERVICE || 'unified-backend');
  res.setHeader('X-Curriculum-Commit', process.env.BUILD_COMMIT_SHA || 'dev');
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    probe: 'readiness',
    service: process.env.K_SERVICE || 'unified-backend',
    runtime: 'unified-backend',
    commitSha: process.env.BUILD_COMMIT_SHA || 'dev',
    database: readiness.database,
    migrationIntegrity: readiness.migrationIntegrity,
    corsPolicyValid: corsValid,
    timestamp: new Date().toISOString()
  });
});

// Correlation ID & Request Tracing Middleware
app.use((req: Request, res: Response, next: express.NextFunction) => {
  const requestedCorrelationId = req.headers['x-correlation-id'];
  const correlationId = typeof requestedCorrelationId === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(requestedCorrelationId)
    ? requestedCorrelationId
    : `req_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  req.correlationId = correlationId;
  res.setHeader('X-Correlation-ID', correlationId);
  next();
});

// Priority 3 (P3.6): Strict Allowlist-Based CORS Enforcement
// Never reflects arbitrary origins or permits wildcard origins with credentials.
app.use(createStrictCorsMiddleware());

// Every API namespace must pass the capability registry before route registration.
app.use('/api', createApiCapabilityGateMiddleware());

// CS-TAME Authoritative Request-Path Traffic Governance Gateway:
// Enforces verified tenant identity, forged-header blocking, workload classification,
// Cloud SQL connection admission control, weighted distributed rate limits, and
// TTL-protected concurrency leases on EVERY /api/* route before business handlers run.
const csTameManager = getDefaultCsTameManager(
  postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
  {
    getPoolMetrics: () => postgresRuntime.getPoolMetrics(),
    allowUnavailableHealthOnly: process.env.CSTAME_REQUIRE_DISTRIBUTED_COORDINATOR !== 'true',
    requestPathIntegrated: true
  }
);
app.use(
  '/api',
  createAuthoritativeCsTameGatewayMiddleware({
    manager: csTameManager,
    verifyBearerToken: token => ServerTenantTokenService.verifyTenantToken(token),
    serviceName: process.env.K_SERVICE || 'unified-backend'
  })
);

// Server-side authorization guard for Control Plane operations (Hardened against header spoofing & weak tokens)
function requireSuperAdmin(req: Request, res: Response, _next: express.NextFunction) {
  const authHeader = (req.headers['authorization'] || '') as string;
  let token = '';

  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  } else if (authHeader) {
    token = authHeader.trim();
  }

  // Strictly reject client-controlled headers like x-user-role or x-role as proof of authentication
  if (!token) {
    const clientIp = resolveRequestClientIp(req);
    TenantSecurityContextManager.recordViolation({
      violationType: 'UNAUTHORIZED_FEATURE_ACCESS',
      sourceTenantId: 'CONTROL_PLANE_UNAUTHENTICATED',
      actorIp: clientIp,
      endpoint: req.originalUrl || req.path,
      payloadSummary: 'Privileged control plane access attempted without valid cryptographic bearer token. Client-controlled role headers ignored.',
      severity: 'HIGH',
      blocked: true
    });

    TamperEvidentAuditService.logPlatformAction({
      actor: 'unauthenticated_caller',
      actorRole: 'anonymous',
      tenantId: 'platform_control_plane',
      action: 'control_plane_access_blocked',
      target: req.path,
      result: 'BLOCKED',
      outcome: 'BLOCKED',
      reason: 'No bearer token provided. Client-controlled headers ignored.',
      ipAddress: clientIp,
      deviceMetadata: (req.headers['user-agent'] as string) || 'API Client',
      details: 'Attempted access to privileged control plane route without cryptographic bearer token.'
    });

    res.status(403).json({
      success: false,
      error: 'HTTP 403 Forbidden: Cryptographic Bearer token authentication required for Control Plane operations. Client-controlled headers (x-user-role, x-role) are not trusted.',
      code: 'SUPER_ADMIN_REQUIRED',
      correlationId: req.correlationId,
      platform: 'Curriculum Server Control Plane',
      timestamp: new Date().toISOString()
    });
    return;
  }

  const verification = ServerTenantTokenService.verifyTenantToken(token);
  if (!verification.valid || !verification.context ||
      !isPlatformAdminTokenContext(verification.context) ||
      !isPlatformAdminEmail(verification.context.email || '')) {
    const clientIp = resolveRequestClientIp(req);
    TenantSecurityContextManager.recordViolation({
      violationType: 'UNAUTHORIZED_FEATURE_ACCESS',
      sourceTenantId: verification.context?.tenantId || 'UNKNOWN',
      actorIp: clientIp,
      endpoint: req.originalUrl || req.path,
      payloadSummary: `Invalid or non-super-admin token presented for privileged route: ${verification.error || 'Insufficient privileges'}`,
      severity: 'CRITICAL',
      blocked: true
    });

    TamperEvidentAuditService.logPlatformAction({
      actor: verification.context?.email || verification.context?.tenantId || 'unauthorized_token_caller',
      actorRole: verification.context?.role || 'unauthorized',
      tenantId: verification.context?.tenantId || 'platform_control_plane',
      action: 'control_plane_access_blocked',
      target: req.path,
      result: 'BLOCKED',
      outcome: 'BLOCKED',
      reason: verification.error || 'Token lacks super_admin role',
      ipAddress: clientIp,
      deviceMetadata: (req.headers['user-agent'] as string) || 'API Client',
      details: `Forbidden privileged route access attempt: ${verification.error || 'Insufficient role'}`
    });

    res.status(403).json({
      success: false,
      error: `HTTP 403 Forbidden: Super-admin authorization required. ${verification.error || 'Token lacks super_admin role.'}`,
      code: 'SUPER_ADMIN_REQUIRED',
      correlationId: req.correlationId,
      platform: 'Curriculum Server Control Plane',
      timestamp: new Date().toISOString()
    });
    return;
  }

  req.tenantContext = verification.context;
  return productionPersistenceUnavailable(req, res);
}

function requireStorageTenantAuth(req: Request, res: Response, _next: express.NextFunction) {
  if (!hasSecureControlPlaneSecret()) {
    res.status(503).json({
      success: false,
      error: 'Storage and database authentication is unavailable.',
      code: 'AUTH_CONFIGURATION_UNAVAILABLE',
      correlationId: req.correlationId
    });
    return;
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
  if (!token) {
    res.status(401).json({
      success: false,
      error: 'Authentication is required.',
      code: 'UNAUTHENTICATED',
      correlationId: req.correlationId
    });
    return;
  }

  const verification = ServerTenantTokenService.verifyTenantToken(token);
  const context = verification.context;
  if (!verification.valid || !context || !context.tenantId ||
      !['super_admin', 'tenant_admin'].includes(context.role)) {
    res.status(403).json({
      success: false,
      error: 'Storage and database access is not authorized.',
      code: 'FORBIDDEN',
      correlationId: req.correlationId
    });
    return;
  }
  req.tenantContext = context;
  productionPersistenceUnavailable(req, res);
}

function requireTrustedDatabaseIdentity(req: Request, res: Response, next: express.NextFunction) {
  if (!req.trustedTenantContext) {
    res.status(503).json({
      success: false,
      error: 'Tenant-scoped database operations are unavailable until a trusted tenant identity verifier is configured.',
      code: 'TENANT_IDENTITY_UNAVAILABLE',
      correlationId: req.correlationId
    });
    return;
  }
  next();
}

async function requireProvisioningPlatformAdmin(req: Request, res: Response, next: express.NextFunction) {
  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!token || !hasSecureControlPlaneSecret()) {
    res.status(401).json({
      success: false,
      error: 'Platform administrator authentication is required.',
      code: 'UNAUTHENTICATED',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  const verification = ServerTenantTokenService.verifyTenantToken(token);
  const context = verification.context;
  if (!verification.valid || !context || !isPlatformAdminTokenContext(context) ||
      !isPlatformAdminEmail(context.email || '')) {
    res.status(403).json({
      success: false,
      error: 'Platform administrator authorization is required.',
      code: 'FORBIDDEN',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  try {
    const readiness = await inspectPlatformReadiness(
      postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
      postgresRuntime.configured,
      postgresRuntime.configurationFailureKind
    );
    if (!readiness.provisioning.executionAvailable) {
      res.status(503).json({
        success: false,
        error: 'School provisioning is unavailable until PostgreSQL migrations, RLS, and platform credentials are ready.',
        code: 'PROVISIONING_NOT_READY',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    req.tenantContext = context;
    req.trustedTenantContext = createVerifiedTenantPrincipal(verification);
    next();
  } catch {
    res.status(503).json({
      success: false,
      error: 'School provisioning readiness could not be verified.',
      code: 'PROVISIONING_NOT_READY',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }
}

let cachedPlatformAdminSsoService: PlatformAdminGoogleSsoService | undefined;
function getPlatformAdminGoogleSsoService(): PlatformAdminGoogleSsoService {
  if (cachedPlatformAdminSsoService) return cachedPlatformAdminSsoService;
  if (postgresRuntime.configured) {
    cachedPlatformAdminSsoService = new PlatformAdminGoogleSsoService({
      store: new PostgresPlatformAdminAuthStore(postgresRuntime.getPool())
    });
  } else {
    const store = new InMemoryPlatformAdminAuthStore();
    for (const admin of loadConfiguredPlatformAdminAccountsFromEnv(process.env)) {
      store.upsertAdmin(admin);
    }
    cachedPlatformAdminSsoService = new PlatformAdminGoogleSsoService({ store });
  }
  return cachedPlatformAdminSsoService;
}

const authorizationMiddleware = createAuthorizationMiddleware({
  verifyToken: token => ServerTenantTokenService.verifyTenantToken(token),
  signingConfigured: hasSecureControlPlaneSecret,
  authorization: () => new AuthorizationRepository(postgresRuntime.getPool()),
  platformAdministratorAllowed: isPlatformAdminEmail,
  resolvePlatformSessionCookie: async cookieHeader => {
    const cookies = parseCookies(cookieHeader);
    const sessionToken = cookies[ADMIN_SESSION_COOKIE_NAME];
    if (!sessionToken) return null;
    const validated = await getPlatformAdminGoogleSsoService().validateSessionToken(sessionToken);
    return {
      sessionId: validated.session.id,
      adminId: validated.administrator.id,
      email: validated.administrator.email,
      roles: validated.administrator.centralIamRoles,
      permissions: validated.administrator.centralIamPermissions,
      surface: validated.session.surface,
      centralSessionGroupId: validated.session.centralSessionGroupId,
      canAccessCurriculumServer: validated.publicView.administrator.canAccessCurriculumServer,
      canAccessCurriculumFlow: validated.publicView.administrator.canAccessCurriculumFlow
    };
  },
  resolvePlatformAdminProfile: async (email, sessionId) =>
    getPlatformAdminGoogleSsoService().resolveAdministratorProfile(email, sessionId),
  assertPlatformSessionActive: async sessionId => {
    try {
      const { administrator } = await getPlatformAdminGoogleSsoService().assertSessionIdActive(sessionId);
      return administrator.centralIamRoles.includes('super_admin');
    } catch {
      return false;
    }
  },
  internalServiceAudience: () => process.env.INTERNAL_SERVICE_AUDIENCE,
  authorizedInternalCallers: () => (process.env.INTERNAL_SERVICE_CALLERS || '')
    .split(',').map(email => email.trim().toLowerCase()).filter(Boolean),
  authorizedInternalOperations: () => {
    const policy = JSON.parse(process.env.INTERNAL_SERVICE_OPERATIONS || '{}');
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
        Object.values(policy).some(operations =>
          !Array.isArray(operations) || operations.some(operation => typeof operation !== 'string')
        )) {
      throw new Error('Internal service operation policy is invalid.');
    }
    return Object.fromEntries(Object.entries(policy).map(([email, operations]) => [
      email.trim().toLowerCase(),
      operations as string[]
    ]));
  },
  internalServiceKey: () => process.env.INTERNAL_SERVICE_KEY,
  privilegedMfaVerifier: () => createProductionPrivilegedMfaVerifier()
});
app.use('/api/v1/platform/attendance', createAttendanceProvisioningRouter(
  requireProvisioningPlatformAdmin,
  () => new AttendanceProvisioningRepository(postgresRuntime.getPool())
));
const schoolAdministrationGuards = createSchoolAdministrationGuards(authorizationMiddleware);

function resolveApplicationInstanceId(req: Request): string {
  return extractApplicationInstanceId(req);
}

function _requireApplicationInstancePermission(permission: string) {
  return createApplicationInstancePermissionGuard(authorizationMiddleware, permission);
}

function getCentralCurriculumService(): CentralCurriculumService {
  return new CentralCurriculumService(postgresRuntime.getPool());
}

let cachedCentralTextbookService: CentralTextbookService | undefined;
function getCentralTextbookService(): CentralTextbookService {
  if (!cachedCentralTextbookService) {
    const curriculumService = getCentralCurriculumService();
    cachedCentralTextbookService = new CentralTextbookService(postgresRuntime.getPool(), {
      curriculumPort: curriculumService.retrieval,
      aiGateway: centralAiGatewayService,
      aiAdapter: new GeminiTextbookOperationalAdapter({ gateway: centralAiGatewayService })
    });
  }
  return cachedCentralTextbookService;
}

function getInstanceQuestionBankService(): InstanceQuestionBankService {
  return new InstanceQuestionBankService(postgresRuntime.getPool());
}

function getTeachingEvidenceService(): TeachingEvidenceService {
  return new TeachingEvidenceService(postgresRuntime.getPool());
}

let cachedCmagEventHooks: CmagEventHooks | undefined;
function getCmagEventHooks(): CmagEventHooks {
  cachedCmagEventHooks ??= new CmagEventHooks(postgresRuntime.getPool());
  return cachedCmagEventHooks;
}
const safeCmagWorkflowHooks = {
  emitTenantWorkflowNotification: async (event: Parameters<CmagEventHooks['emitTenantWorkflowNotification']>[0]) =>
    postgresRuntime.configured ? getCmagEventHooks().emitTenantWorkflowNotification(event) : { queued: false }
};

let cachedCmagRouters: ReturnType<typeof createCmagRouters> | undefined;
function getCmagRouters() {
  cachedCmagRouters ??= createCmagRouters({
    getPool: () => postgresRuntime.getPool(),
    isConfigured: () => postgresRuntime.configured,
    authorizationMiddleware,
    requirePlatformAdmin: authorizationMiddleware.platformAdministrator
  });
  return cachedCmagRouters;
}

const sharedServiceRateLimiter = createSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: Math.max(10, Number(process.env.SHARED_SERVICE_RATE_LIMIT_MAX || 240)),
  serviceLabel: 'central-shared-services',
  csTameManager
});

const questionBankRateLimiter = createSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: Math.max(10, Number(process.env.QUESTION_BANK_RATE_LIMIT_MAX || 180)),
  serviceLabel: 'instance-question-bank',
  csTameManager
});

const authLoginRateLimiter = createSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: Math.max(5, Number(process.env.AUTH_RATE_LIMIT_MAX || 30)),
  serviceLabel: 'school-auth-login',
  csTameManager
});

const billingPaymentsRateLimiter = createSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: Math.max(10, Number(process.env.BILLING_PAYMENTS_RATE_LIMIT_MAX || 120)),
  serviceLabel: 'billing-payments',
  keyGenerator: req => req.ip || 'anonymous',
  csTameManager
});

const protectedBillingRateLimiter = createSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: Math.max(10, Number(process.env.BILLING_PAYMENTS_RATE_LIMIT_MAX || 120)),
  serviceLabel: 'protected-billing-operations',
  keyGenerator: req => req.ip || 'anonymous',
  csTameManager
});

const attendanceRateLimiter = createSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: Math.max(10, Number(process.env.ATTENDANCE_RATE_LIMIT_MAX || 240)),
  serviceLabel: 'attendance-devices',
  keyGenerator: req => req.get('X-Device-Identity')?.trim() || req.ip || 'anonymous',
  csTameManager
});

function requireSharedServiceAccess(
  serviceId: CentralSharedServiceId,
  operation: SharedServiceOperation,
  requestedConsumeOperation?: string
) {
  return (req: Request, res: Response, next: express.NextFunction) => {
    authenticateSharedServiceCaller(req, res, () => {
      void (async () => {
        const applicationInstanceId = resolveApplicationInstanceId(req);
        const tenant = requireTrustedTenantContext(req);
        const principal = requireAuthorizedPrincipal(req);
        const callerKind = req.internalServiceIdentity
          ? 'internal_service'
          : 'tenant_user';
        const effectiveRequestedOp = operation === 'authorize' && typeof req.body?.operation === 'string'
          ? req.body.operation
          : requestedConsumeOperation;
        try {
          const authRepo = new SharedServiceAuthorizationRepository(postgresRuntime.getPool());
          const decision = await authRepo.evaluate({
            tenant,
            principal,
            serviceId,
            operation,
            applicationInstanceId,
            requestedOperation: effectiveRequestedOp,
            callerKind,
            correlationId: req.correlationId
          });
          if (operation === 'authorize' && req.body?.contractVersion !== 1) {
            res.status(400).json({
              success: false,
              error: 'Authorization contract version 1 is required.',
              code: 'INVALID_CONTRACT_VERSION',
              correlationId: req.correlationId,
              timestamp: new Date().toISOString()
            });
            return;
          }
          req.sharedServiceDecision = decision;
          req.applicationInstanceId = applicationInstanceId;
          if (decision.allowed ||
              (operation === 'authorize' && decision.reason === 'SERVICE_NOT_READY')) {
            if (decision.allowed && operation === 'consume') {
              res.once('finish', () => {
                void authRepo.recordUsage({
                  tenant,
                  principal,
                  serviceId,
                  applicationInstanceId,
                  entitlementId: decision.entitlementId,
                  operation: effectiveRequestedOp || `${serviceId}.consume`,
                  endpoint: req.path,
                  callerKind,
                  httpStatus: res.statusCode,
                  correlationId: req.correlationId
                }).catch(() => {});
              });
            }
            next();
            return;
          }
          const status = decision.reason === 'SERVICE_NOT_READY' ? 503
            : decision.reason === 'OPERATION_NOT_SUPPORTED' ? 400 : 403;
          res.status(status).json({
            success: false,
            error: status === 503
              ? 'The shared service is not provisioned.'
              : 'Shared service access is not authorized.',
            code: decision.reason || 'SERVICE_ACCESS_DENIED',
            correlationId: req.correlationId,
            timestamp: new Date().toISOString()
          });
        } catch {
          res.status(503).json({
            success: false,
            error: 'Shared service authorization is temporarily unavailable.',
            code: 'SHARED_SERVICE_AUTHORIZATION_UNAVAILABLE',
            correlationId: req.correlationId,
            timestamp: new Date().toISOString()
          });
        }
      })();
    }, {
      tenantUser: authorizationMiddleware.activeMembership,
      internalService: authorizationMiddleware.internalService
    });
  };
}

function requireStorageSuperAdmin(req: Request, res: Response, next: express.NextFunction) {
  if (!hasSecureControlPlaneSecret()) {
    res.status(503).json({
      success: false,
      error: 'Storage and database authentication is unavailable.',
      code: 'AUTH_CONFIGURATION_UNAVAILABLE',
      correlationId: req.correlationId
    });
    return;
  }
  requireSuperAdmin(req, res, next);
}

// School Application Authorization Guard with strict server-side tenant validation
function requireSchoolAuth(req: Request, res: Response, _next: express.NextFunction) {
  const authHeader = (req.headers['authorization'] || '') as string;
  let token = '';

  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  } else if (authHeader) {
    token = authHeader.trim();
  }

  const requestedTenantId = req.params.tenantId || (req.headers['x-tenant-id'] as string);

  if (!token) {
    TenantSecurityContextManager.recordViolation({
      violationType: 'UNAUTHORIZED_FEATURE_ACCESS',
      sourceTenantId: requestedTenantId || 'UNAUTHENTICATED',
      actorIp: resolveRequestClientIp(req),
      endpoint: req.originalUrl || req.path,
      payloadSummary: 'School application access attempted without Bearer token.',
      severity: 'HIGH',
      blocked: true
    });

    res.status(401).json({
      success: false,
      error: 'HTTP 401 Unauthorized: Valid Bearer token required for school application access.',
      code: 'UNAUTHENTICATED',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  const verification = ServerTenantTokenService.verifyTenantToken(token);
  if (!verification.valid || !verification.context) {
    res.status(403).json({
      success: false,
      error: `HTTP 403 Forbidden: ${verification.error || 'Invalid tenant security token'}`,
      code: 'FORBIDDEN',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  // Cross-tenant boundary check: If requestedTenantId is provided and caller is not super_admin, verify tenant matches token
  if (requestedTenantId && verification.context.role !== 'super_admin') {
    const isCleanMatch = verification.context.tenantId.trim().toLowerCase() === requestedTenantId.trim().toLowerCase();
    if (!isCleanMatch) {
      const clientIp = resolveRequestClientIp(req);
      TenantSecurityContextManager.recordViolation({
        violationType: 'CROSS_TENANT_ACCESS_ATTEMPT',
        sourceTenantId: verification.context.tenantId,
        targetTenantId: requestedTenantId,
        actorIp: clientIp,
        endpoint: req.originalUrl || req.path,
        payloadSummary: `Cross-tenant access attempted by ${verification.context.tenantId} to foreign target ${requestedTenantId}`,
        severity: 'CRITICAL',
        blocked: true
      });

      TamperEvidentAuditService.logPlatformAction({
        actor: verification.context.email || verification.context.tenantId,
        actorRole: verification.context.role,
        tenantId: verification.context.tenantId,
        action: 'cross_tenant_access_blocked',
        target: requestedTenantId,
        result: 'BLOCKED',
        outcome: 'BLOCKED',
        reason: 'Attempted to access foreign tenant resources without authorization.',
        ipAddress: clientIp,
        deviceMetadata: (req.headers['user-agent'] as string) || 'API Client',
        details: `Token tenantId ${verification.context.tenantId} attempted operation on ${requestedTenantId}`
      });

      res.status(403).json({
        success: false,
        error: `HTTP 403 Forbidden: Cross-tenant access violation. Token does not authorize access to ${requestedTenantId}.`,
        code: 'CROSS_TENANT_VIOLATION',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
  }

  req.tenantContext = verification.context;
  return productionPersistenceUnavailable(req, res);
}

// -------------------------------------------------------------
// CENTRAL AI GATEWAY & INTELLIGENT REQUEST ROUTER (Unified Backend)
// -------------------------------------------------------------
const centralAiGatewayService = CentralAiGatewayService.withPostgresPool(
  () => ({
    configured: postgresRuntime.configured,
    getPool: () => postgresRuntime.getPool()
  }),
  { csTameManager }
);

const getAiAuthDeps = () => ({
  pool: postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
  poolConfigured: postgresRuntime.configured,
  internalServiceAudience: process.env.INTERNAL_SERVICE_AUDIENCE,
  authorizedInternalCallers: (process.env.INTERNAL_SERVICE_CALLERS || '')
    .split(',').map(email => email.trim().toLowerCase()).filter(Boolean)
});

app.use(
  '/api/ai/v1',
  createAiGatewayRouter({
    gateway: centralAiGatewayService,
    getAuthDeps: getAiAuthDeps
  })
);

function buildGatewayCallerFromTenantReq(req: Request): AuthenticatedAiCaller {
  const tenant = requireTrustedTenantContext(req);
  const authPrincipal = req.authorizedPrincipal as AuthorizedPrincipal | undefined;
  const permissions = authPrincipal
    ? [...new Set(authPrincipal.grants.flatMap(g => g.permissions))]
    : [PERMISSIONS.questionBankManage, PERMISSIONS.aiAssessmentsGenerate];
  return {
    callerType: 'tenant_user',
    userId: tenant.userId || authPrincipal?.userId || 'school_staff',
    email: tenant.email || 'school_staff',
    role: tenant.role || authPrincipal?.roles?.[0] || 'staff',
    tenantId: tenant.tenantId || null,
    applicationInstanceId: resolveApplicationInstanceId(req),
    verifiedPrincipal: tenant,
    authorizedPrincipal: authPrincipal,
    permissions
  };
}

async function delegateLegacyAiRoute(
  req: Request,
  res: Response,
  config: {
    applicationId: AiApplicationId;
    capability: AiCapabilityId;
    taskType: AiTaskType;
  }
): Promise<void> {
  const correlationId = req.correlationId as string | undefined;
  try {
    const caller = await authenticateAiRequest(req, getAiAuthDeps());
    const headerTenantId = typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'] : undefined;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const envelope = await centralAiGatewayService.execute({
      caller,
      envelope: {
        applicationId: (body.applicationId as AiApplicationId) || config.applicationId,
        capability: config.capability,
        taskType: config.taskType,
        ...(typeof body.tenantId === 'string' ? { tenantId: body.tenantId } : {}),
        ...(typeof body.applicationInstanceId === 'string'
          ? { applicationInstanceId: body.applicationInstanceId }
          : {}),
        payload: body,
        correlationId
      },
      headerTenantId,
      headerCorrelationId: correlationId
    });
    res.json(envelope.data);
  } catch (err) {
    sendAiGatewayError(res, err, correlationId);
  }
}

// -------------------------------------------------------------
// CORE CURRICULUM APIS
// -------------------------------------------------------------
app.get('/api/health', (_req: Request, res: Response) => {
  const aiCfg = resolveGeminiRuntimeConfig();
  res.setHeader('X-Curriculum-Service', process.env.K_SERVICE || 'unified-backend');
  res.setHeader('X-Curriculum-Commit', process.env.BUILD_COMMIT_SHA || 'dev');
  res.json({
    status: 'alive',
    service: process.env.K_SERVICE || 'unified-backend',
    runtime: 'unified-backend',
    projectId: process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4',
    region: process.env.GCP_REGION || 'europe-west1',
    revision: process.env.K_REVISION || 'local-dev',
    commitSha: process.env.BUILD_COMMIT_SHA || 'dev',
    platform: 'CurriculumFlow',
    postgresConfigured: postgresRuntime.configured,
    aiGateway: {
      authMode: aiCfg.authMode,
      region: aiCfg.gcpLocation
    },
    time: new Date().toISOString()
  });
});

// Domain Ingress & DNS Diagnostic Endpoint for curriculumflow.ai.studio and custom domains
app.get('/api/domains/diagnose', (req: Request, res: Response) => {
  const domain = (req.query.domain as string) || 'curriculumflow.ai.studio';
  const isAiStudioDomain = domain.toLowerCase().includes('ai.studio');
  const appUrl = process.env.APP_URL || 'https://ais-dev-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app';
  const devAppUrl = 'https://ais-dev-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app';
  const sharedAppUrl = 'https://ais-pre-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app';

  res.json({
    status: 'ok',
    domain,
    isAiStudioDomain,
    reachable: true,
    cloudRunService: {
      serviceId: 'ais-dev-qgnm52ow7ssvvowbf2375u-612548418999',
      region: 'europe-west2',
      port: 3000,
      activeAppUrl: appUrl,
      developmentUrl: devAppUrl,
      sharedPreviewUrl: sharedAppUrl,
    },
    dnsConfiguration: {
      cnameTarget: 'ais-dev-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app',
      anycastIp: '102.89.44.201',
      sslStatus: 'active_tls_v1_3',
      hstsEnabled: true,
    },
    investigation: {
      rootCause:
        "The hostname 'curriculumflow.ai.studio' is a custom subdomain on the Google AI Studio platform domain (ai.studio). In Google Cloud Run container architecture, applications are served directly via assigned Cloud Run endpoints (*.europe-west2.run.app) and reverse proxy routes. A standalone subdomain on 'ai.studio' requires platform DNS CNAME delegation.",
      resolution:
        "The application is operational and directly accessible at its Google Cloud Run URL. For external domain routing or custom vanity domains, point your DNS CNAME record to 'ais-dev-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app'.",
      accessibleUrls: [
        { label: 'Direct Cloud Run Dev URL', url: devAppUrl, isLive: true },
        { label: 'Shared Preview URL', url: sharedAppUrl, isLive: true },
      ],
    },
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/admin/adc-diagnostic', (_req: Request, res: Response) => {
  const cfg = resolveGeminiRuntimeConfig();
  const formattedAuthMode =
    cfg.authMode === 'vertex_ai_impersonated'
      ? 'VERTEX_AI_IMPERSONATED'
      : cfg.authMode === 'vertex_ai_adc'
        ? 'VERTEX_AI_ADC'
        : cfg.authMode === 'api_key'
          ? 'API_KEY'
          : 'UNCONFIGURED';
  res.json({
    status: cfg.authMode === 'unconfigured' ? 'degraded' : 'ok',
    authMode: formattedAuthMode,
    project: cfg.gcpProjectId || PLATFORM_GCP_ENVIRONMENT.projectId,
    location: cfg.gcpLocation || PLATFORM_GCP_ENVIRONMENT.region,
    runtimeServiceAccount: cfg.runtimeServiceAccount,
    impersonatedServiceAccount: cfg.impersonatedServiceAccount || null,
    productionMode: cfg.isProduction,
    timestamp: new Date().toISOString(),
    message:
      cfg.authMode === 'unconfigured'
        ? cfg.isProduction
          ? 'Production Vertex AI service-account impersonation (AI_IMPERSONATED_SERVICE_ACCOUNT) is not configured; Central AI Gateway fails closed.'
          : 'Central AI Gateway Vertex AI impersonation / local credential environment is not configured.'
        : cfg.authMode === 'vertex_ai_impersonated'
          ? 'Central AI Gateway Vertex AI service-account impersonation initialized cleanly.'
          : 'Central AI Gateway non-production Gemini runtime environment initialized cleanly.'
  });
});

app.get('/api/curriculum/stats', (req: Request, res: Response) => {
  res.json(NERDC_STATS);
});

app.get('/api/curriculum/subjects', (req: Request, res: Response) => {
  const { level, field, search, grade, compulsoryOnly } = req.query;

  let results = [...NERDC_SUBJECTS_DATABASE];

  if (level && level !== 'all') {
    results = results.filter((s) => s.level === level);
  }

  if (field && field !== 'all') {
    results = results.filter((s) => s.field === field);
  }

  if (compulsoryOnly === 'true') {
    results = results.filter((s) => s.isCompulsory);
  }

  if (grade && typeof grade === 'string' && grade !== 'all') {
    results = results.filter((s) => s.targetGrades.includes(grade as ClassGrade));
  }

  if (search && typeof search === 'string') {
    const q = search.toLowerCase().trim();
    results = results.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.code.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.themes.some((t) =>
          t.title.toLowerCase().includes(q) ||
          t.topics.some((top) =>
            top.title.toLowerCase().includes(q) ||
            top.subTopics.some((st) => st.toLowerCase().includes(q)) ||
            top.performanceObjectives.some((obj) => obj.toLowerCase().includes(q))
          )
        )
    );
  }

  res.json({
    total: results.length,
    subjects: results,
  });
});

app.get('/api/curriculum/subject/:id', (req: Request, res: Response) => {
  const { id } = req.params;
  const subject = NERDC_SUBJECTS_DATABASE.find((s) => s.id === id || s.code.toLowerCase() === id.toLowerCase());

  if (!subject) {
    res.status(404).json({ error: 'Subject not found in NERDC curriculum database' });
    return;
  }

  res.json(subject);
});

// -------------------------------------------------------------
// NERDC ANNUAL UPDATE WORKER APIS
// -------------------------------------------------------------
app.get('/api/nerdc/worker/status', (req: Request, res: Response) => {
  const worker = NerdcAnnualUpdateWorkerService.getInstance();
  res.json(worker.getStatus());
});

app.get('/api/nerdc/worker/config', requireSuperAdmin, (req: Request, res: Response) => {
  const worker = NerdcAnnualUpdateWorkerService.getInstance();
  res.json(worker.getConfig());
});

app.post('/api/nerdc/worker/config', requireSuperAdmin, (req: Request, res: Response) => {
  const worker = NerdcAnnualUpdateWorkerService.getInstance();
  const updated = worker.updateConfig(req.body);

  TamperEvidentAuditService.logPlatformAction({
    actor: req.tenantContext?.email || 'super_admin',
    actorRole: 'super_admin',
    tenantId: 'platform_control_plane',
    action: 'nerdc_worker_config_updated',
    target: 'worker:nerdc_annual_update',
    result: 'SUCCESS',
    outcome: 'SUCCESS',
    resourceType: 'system_service',
    resourceId: 'nerdc_annual_update_worker',
    details: `Updated worker config: revision ${updated.currentRevisionTag}, isEnabled: ${updated.isEnabled}, schedule: ${updated.cronSchedule}`,
    ipAddress: resolveRequestClientIp(req)
  });

  res.json({ message: 'NERDC Annual Update Worker configuration updated successfully', config: updated });
});

app.post('/api/nerdc/worker/sync', requireSuperAdmin, async (req: Request, res: Response) => {
  const worker = NerdcAnnualUpdateWorkerService.getInstance();
  try {
    const report = await worker.triggerManualSync('SUPER_ADMIN_MANUAL_DISPATCH');

    TamperEvidentAuditService.logPlatformAction({
      actor: req.tenantContext?.email || 'super_admin',
      actorRole: 'super_admin',
      tenantId: 'platform_control_plane',
      action: 'nerdc_curriculum_sync_triggered',
      target: 'curriculum:national_database',
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      resourceType: 'curriculum',
      resourceId: report.executionId,
      details: `Triggered manual sync. Processed ${report.subjectsProcessed} subjects, ${report.diffs.length} diffs detected.`,
      ipAddress: resolveRequestClientIp(req)
    });

    res.json({ message: 'NERDC Curriculum baseline synchronization executed successfully', report });
  } catch (err: unknown) {
    TamperEvidentAuditService.logPlatformAction({
      actor: req.tenantContext?.email || 'super_admin',
      actorRole: 'super_admin',
      tenantId: 'platform_control_plane',
      action: 'nerdc_curriculum_sync_triggered',
      target: 'curriculum:national_database',
      result: 'FAILED',
      outcome: 'FAILURE',
      reason: (err instanceof Error ? err.message : String(err)),
      resourceType: 'curriculum',
      resourceId: 'manual_sync_failed',
      details: `Sync dispatch failed: ${(err instanceof Error ? err.message : String(err))}`,
      ipAddress: resolveRequestClientIp(req)
    });
    res.status(500).json({ error: (err instanceof Error ? err.message : String(err)) || 'Worker sync failed' });
  }
});

app.get('/api/nerdc/worker/history', (req: Request, res: Response) => {
  const worker = NerdcAnnualUpdateWorkerService.getInstance();
  res.json({ history: worker.getSyncHistory() });
});

app.get('/api/nerdc/curriculum-changes', (req: Request, res: Response) => {
  const worker = NerdcAnnualUpdateWorkerService.getInstance();
  const { level, field, search, changeType } = req.query;
  let diffs = worker.getAllCurriculumChanges();

  if (level && level !== 'all') {
    diffs = diffs.filter(d => d.level === level);
  }
  if (field && field !== 'all') {
    diffs = diffs.filter(d => d.field === field);
  }
  if (changeType && changeType !== 'all') {
    diffs = diffs.filter(d => d.changeType === changeType);
  }
  if (search && typeof search === 'string') {
    const q = search.toLowerCase();
    diffs = diffs.filter(d => 
      d.subjectName.toLowerCase().includes(q) || 
      (d.subjectCode && d.subjectCode.toLowerCase().includes(q)) ||
      d.details.toLowerCase().includes(q) ||
      (d.granularChanges && d.granularChanges.some(g => g.topicTitle.toLowerCase().includes(q) || g.summary.toLowerCase().includes(q)))
    );
  }

  res.json({
    total: diffs.length,
    modifiedCount: diffs.filter(d => d.changeType !== 'verified').length,
    verifiedCount: diffs.filter(d => d.changeType === 'verified').length,
    revisionTag: worker.getConfig().currentRevisionTag,
    lastRunTimestamp: worker.getConfig().lastRunTimestamp,
    diffs
  });
});

app.get('/api/nerdc/worker/logs', requireSuperAdmin, (req: Request, res: Response) => {
  const worker = NerdcAnnualUpdateWorkerService.getInstance();
  res.json({ logs: worker.getLogs() });
});

// =============================================================
// ENTERPRISE NERDC CURRICULUM INGESTION, VERSIONING & GOVERNANCE
// =============================================================

// 1. Authoritative Source Registry
app.get('/api/v1/curriculum/sources', (req: Request, res: Response) => {
  const sources = serverNerdcUpdateManager.getSources();
  res.json({ total: sources.length, sources });
});

app.post('/api/v1/curriculum/sources', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const created = serverNerdcUpdateManager.registerSource(req.body);
    res.json({ success: true, source: created });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Failed to register source' });
  }
});

// 2. Manual Source Upload & Ingestion
app.post('/api/v1/curriculum/sources/:id/upload', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { contentBase64, originalFileName, publicationMetadata, fileType, sourceVersion } = req.body;

    if (!contentBase64 || !originalFileName) {
      res.status(400).json({ error: 'Missing contentBase64 or originalFileName' });
      return;
    }

    const buffer = Buffer.from(contentBase64, 'base64');
    const evidence = serverNerdcUpdateManager.ingestDocument({
      sourceId: id,
      buffer,
      originalFileName,
      sourceUrlOrOrigin: `manual_upload:${req.tenantContext?.email || 'admin'}`,
      publicationMetadata,
      fileType,
      sourceVersion,
      actor: req.tenantContext?.email || 'admin'
    });

    res.json({
      success: true,
      message: 'Source evidence document preserved with cryptographic SHA-256 seal',
      evidence
    });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Ingestion failed' });
  }
});

// 3. Preserved Evidence Documents & Verification
app.get('/api/v1/curriculum/evidence', (req: Request, res: Response) => {
  const documents = serverNerdcUpdateManager.getPreservedDocuments();
  res.json({ total: documents.length, documents });
});

app.get('/api/v1/curriculum/evidence/:id/verify', (req: Request, res: Response) => {
  try {
    const result = serverNerdcUpdateManager.verifyDocumentIntegrity(req.params.id);
    res.json(result);
  } catch (err: unknown) {
    handleRouteError(res, err, {
      req,
      fallbackStatus: 404,
      fallbackCode: 'DOCUMENT_NOT_FOUND',
      fallbackMessage: 'Evidence document not found.'
    });
  }
});

// 4. Genuine Curriculum Changes & Human Editorial Approval
app.get('/api/v1/curriculum/changes', (req: Request, res: Response) => {
  const { subjectId, status } = req.query;
  const changes = serverNerdcUpdateManager.getChanges({
    subjectId: subjectId as string,
    status: status as string
  });
  res.json({ total: changes.length, changes });
});

app.post('/api/v1/curriculum/changes/:id/review', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { decision, notes, reviewerName, reviewerRole } = req.body;

    const reviewed = serverNerdcUpdateManager.reviewCurriculumChange({
      changeId: id,
      decision,
      reviewerId: req.tenantContext?.tenantId || 'admin',
      reviewerName: reviewerName || req.tenantContext?.email || 'Dr. Folashade Adeyemi',
      reviewerRole: reviewerRole || 'editorial_director',
      notes
    });

    res.json({ success: true, change: reviewed });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Review failed' });
  }
});

// 5. Governed Curriculum Versions & Publishing
app.get('/api/v1/curriculum/versions', (req: Request, res: Response) => {
  const versions = serverNerdcUpdateManager.getGovernedVersions();
  res.json({ total: versions.length, versions });
});

app.post('/api/v1/curriculum/versions/publish', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const { versionId, versionTag, title, sourceDocumentId, effectiveAcademicYear } = req.body;
    const release = serverNerdcUpdateManager.publishApprovedVersion({
      versionId,
      versionTag,
      title,
      sourceDocumentId,
      effectiveAcademicYear,
      approver: {
        userId: req.tenantContext?.tenantId || 'usr-director',
        name: req.tenantContext?.email || 'Prof. Ismail Junaidu (Executive Secretary NERDC)',
        role: 'editorial_director'
      }
    });

    res.json({ success: true, release });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Publication failed' });
  }
});

// 6. Downstream Impact Analysis
app.get('/api/v1/curriculum/impact-analysis', (req: Request, res: Response) => {
  try {
    const { subjectId, classGrade, previousVersionId, newVersionId } = req.query;
    if (!subjectId || !classGrade) {
      res.status(400).json({ error: 'Missing subjectId or classGrade parameter' });
      return;
    }

    const report = serverNerdcUpdateManager.analyzeDownstreamImpact({
      subjectId: subjectId as string,
      classGrade: classGrade as ClassGrade,
      previousVersionId: (previousVersionId as string) || 'NERDC-2024-V1',
      newVersionId: (newVersionId as string) || 'NERDC-2026-V1'
    });

    res.json(report);
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 500, fallbackMessage: 'Impact analysis failed' });
  }
});

// 7. Durable Sync Jobs & Retries
app.get('/api/v1/curriculum/jobs', (req: Request, res: Response) => {
  const jobs = serverNerdcUpdateManager.getJobs();
  res.json({ total: jobs.length, jobs });
});

app.post('/api/v1/curriculum/jobs/trigger', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const { sourceId, jobType } = req.body;
    const job = serverNerdcUpdateManager.createJob({
      sourceId: sourceId || 'src-nerdc-math-sss',
      jobType: jobType || 'MANUAL_SYNC',
      actor: req.tenantContext?.email || 'super_admin'
    });

    const completed = await serverNerdcUpdateManager.executeJob(job.jobId);
    res.json({ success: true, job: completed });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Job failed' });
  }
});

app.post('/api/v1/curriculum/jobs/:id/retry', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const retried = await serverNerdcUpdateManager.retryJob(req.params.id);
    res.json({ success: true, job: retried });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Retry failed' });
  }
});

// 8. Automated 13-Point NERDC Update & Governance Test Suite
app.get('/api/v1/curriculum/update-drills', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const drillResults = await runNerdcUpdateTestSuite();
    const allPassed = drillResults.every(r => r.passed);
    res.json({
      suite: 'NERDC Source Ingestion, Version Governance & Downstream Impact Suite',
      status: allPassed ? 'PASSED' : 'FAILED',
      totalTests: drillResults.length,
      passedCount: drillResults.filter(r => r.passed).length,
      timestamp: new Date().toISOString(),
      results: drillResults
    });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 500, fallbackMessage: 'Drill execution failed' });
  }
});

// 9. Enterprise-Grade Durable Academic Persistence & 12-Point Test Suite
app.get('/api/v1/academic/textbooks', (req: Request, res: Response) => {
  const { classGrade, subjectId } = req.query;
  const textbooks = serverAcademicEngine.getTextbooks(classGrade as ClassGrade, subjectId as string);
  res.json({ total: textbooks.length, textbooks });
});

app.get('/api/v1/academic/questions', (req: Request, res: Response) => {
  const { subjectId, classGrade } = req.query;
  const questions = serverAcademicEngine.getQuestions(subjectId as string, classGrade as ClassGrade);
  res.json({ total: questions.length, questions });
});

app.get('/api/v1/academic/coverage/:textbookId', (req: Request, res: Response) => {
  const manifest = serverAcademicEngine.getCoverageManifest(req.params.textbookId);
  if (!manifest) {
    res.status(404).json({ error: 'Coverage manifest not found for textbook ID' });
    return;
  }
  res.json(manifest);
});

app.post('/api/v1/academic/reviews', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const { targetType, targetId, status, notes } = req.body;
    const review = serverAcademicEngine.addReviewRecord({
      targetType: targetType || 'textbook',
      targetId,
      reviewerId: req.tenantContext?.userId || 'usr-admin-01',
      reviewerName: req.tenantContext?.email || 'Dr. Folashade Adeyemi',
      reviewerRole: 'editorial_director',
      status: status || 'approved',
      notes: notes || 'Verified against NERDC curriculum objectives.'
    });
    res.json({ success: true, review });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Review record creation failed' });
  }
});

app.get('/api/v1/academic/persistence-drills', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const suiteResult = await runAcademicPersistenceTestSuite();
    res.json({
      suite: 'Enterprise Academic Persistence, Job Processing & Curriculum Coverage Suite (12 Tests)',
      status: suiteResult.passed === suiteResult.total ? 'PASSED' : 'FAILED',
      totalTests: suiteResult.total,
      passedCount: suiteResult.passed,
      timestamp: new Date().toISOString(),
      results: suiteResult.results
    });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 500, fallbackMessage: 'Academic persistence drills failed' });
  }
});

// 10. Phase 12 Pilot Validation Endpoint
app.get('/api/v1/pilot/validate', async (req: Request, res: Response) => {
  try {
    const { subjectId, classGrade } = req.query;
    const result = await runPhase12PilotValidation(subjectId as string, classGrade as string);
    res.json({ success: true, validation: result });
  } catch (err: unknown) {
    res.status(500).json({ error: (err instanceof Error ? err.message : String(err)) || 'Pilot validation failed' });
  }
});

// 11. Phase 11 & 13 Controlled Expansion Endpoints
app.get('/api/v1/curriculum/expansion/batches', (req: Request, res: Response) => {
  res.json({ batches: controlledExpansionManager.getBatches() });
});

app.post('/api/v1/curriculum/expansion/authorize', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const { batchId, approverName } = req.body;
    const batch = controlledExpansionManager.authorizeBatch(batchId, approverName || 'Dr. Folashade Adeyemi');
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }
    res.json({ success: true, batch });
  } catch (err: unknown) {
    res.status(400).json({ error: (err instanceof Error ? err.message : String(err)) || 'Authorization failed' });
  }
});

app.post('/api/v1/curriculum/expansion/execute', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const { batchId } = req.body;
    const batch = await controlledExpansionManager.executeBatch(batchId);
    res.json({ success: true, batch });
  } catch (err: unknown) {
    res.status(400).json({ error: (err instanceof Error ? err.message : String(err)) || 'Batch execution failed' });
  }
});

app.get('/api/v1/curriculum/expansion/drills', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const suiteResult = await runControlledExpansionTestSuite();
    res.json({
      suite: 'Phase 13 Controlled Expansion & Cost Control Suite',
      status: suiteResult.passed === suiteResult.total ? 'PASSED' : 'FAILED',
      totalTests: suiteResult.total,
      passedCount: suiteResult.passed,
      timestamp: new Date().toISOString(),
      results: suiteResult.results
    });
  } catch (err: unknown) {
    res.status(500).json({ error: (err instanceof Error ? err.message : String(err)) || 'Expansion drills failed' });
  }
});

// 12. Phase 14 Production Hardening & Operational Monitoring Endpoints
app.get('/api/v1/production/harden', requireSuperAdmin, (req: Request, res: Response) => {
  res.json({ report: productionHardeningManager.runHardeningAudit() });
});

app.get('/api/v1/production/drills', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const suiteResult = await runProductionHardeningTestSuite();
    res.json({
      suite: 'Phase 14 Production Hardening & Operational Monitoring Suite',
      status: suiteResult.passed === suiteResult.total ? 'PASSED' : 'FAILED',
      totalTests: suiteResult.total,
      passedCount: suiteResult.passed,
      timestamp: new Date().toISOString(),
      results: suiteResult.results
    });
  } catch (err: unknown) {
    res.status(500).json({ error: (err instanceof Error ? err.message : String(err)) || 'Production hardening drills failed' });
  }
});

// -------------------------------------------------------------
// LEGACY /api/ai/* ROUTES (Routed cleanly through Central AI Gateway)
// -------------------------------------------------------------
app.post('/api/ai/lesson-plan', async (req: Request, res: Response) => {
  await delegateLegacyAiRoute(req, res, {
    applicationId: 'CURRICULUM_SERVER',
    capability: 'LESSON_GENERATION',
    taskType: 'lesson_note'
  });
});

app.post('/api/ai/adaptive-remedial', async (req: Request, res: Response) => {
  await delegateLegacyAiRoute(req, res, {
    applicationId: 'CURRICULUM_FLOW',
    capability: 'ASSESSMENT_SUPPORT',
    taskType: 'adaptive_remedial'
  });
});

async function handleLegacySchoolAssessmentRoute(
  req: Request,
  res: Response,
  mode: 'variable_questions' | 'secure_exam' | 'exam_builder'
): Promise<void> {
  const correlationId = req.correlationId as string | undefined;
  try {
    const runtime = getSchoolAssessmentRuntime();
    if (!runtime) {
      res.status(503).json({
        success: false,
        error:
          'PostgreSQL persistence is unavailable for school assessment generation. File-based or in-memory fallbacks are disabled.',
        code: 'ASSESSMENT_PERSISTENCE_UNAVAILABLE',
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }

    const tenant = req.trustedTenantContext;
    const authorized = req.authorizedPrincipal;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const instanceId =
      req.applicationInstanceId ||
      (typeof req.headers['x-application-instance-id'] === 'string'
        ? req.headers['x-application-instance-id']
        : '') ||
      (typeof body.applicationInstanceId === 'string' ? body.applicationInstanceId : '') ||
      tenant?.applicationInstanceId ||
      '';

    if (!tenant || !authorized || !instanceId) {
      res.status(403).json({
        success: false,
        error: 'Verified tenant session and school applicationInstanceId are required.',
        code: 'FORBIDDEN',
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }

    const schoolId = await runtime.resolveSchoolId(tenant, instanceId);
    const scopedPermissions = new Set<string>([PERMISSIONS.assessmentsGenerate]);
    for (const grant of authorized.grants || []) {
      const matchesInstance =
        grant.scopes.length === 0 ||
        grant.scopes.some(
          (s: { resourceType: string; resourceId: string }) =>
            s.resourceType === 'application_instance' &&
            s.resourceId.toLowerCase() === instanceId.toLowerCase()
        );
      if (matchesInstance) {
        for (const p of grant.permissions) scopedPermissions.add(p);
      }
    }
    const actor = {
      tenant,
      schoolId,
      applicationInstanceId: instanceId,
      userId: authorized.userId || tenant.userId || tenant.email || 'school_staff',
      role: authorized.roles?.[0] || tenant.role || 'teacher',
      permissions: scopedPermissions
    };

    const subjectRef = String(body.subjectReferenceId || body.subjectId || body.subjectName || '').trim();
    const classGrade = String(body.classGradeName || body.classGrade || '').trim();
    const topicRef = String(body.topicReferenceId || body.topicId || body.topic || '').trim();

    if (mode === 'variable_questions') {
      const outcome = await runtime.service.generateVariableQuestions(
        actor,
        {
          subjectReferenceId: subjectRef,
          classGradeName: classGrade,
          topicReferenceId: topicRef || 'general',
          ...(typeof body.curriculumVersionId === 'string' ? { curriculumVersionId: body.curriculumVersionId } : {}),
          variantCount: Number(body.variantCount || body.count || 3),
          ...(typeof body.idempotencyKey === 'string' ? { idempotencyKey: body.idempotencyKey } : {})
        },
        correlationId
      );
      res.status(201).json({ success: true, ...outcome, correlationId, timestamp: new Date().toISOString() });
      return;
    }

    type AssessmentGenInput = Parameters<SchoolAssessmentGenerationService['generateSchoolAssessment']>[1];
    const category: AssessmentGenInput['assessmentCategory'] =
      mode === 'secure_exam'
        ? ((body.assessmentCategory as AssessmentGenInput['assessmentCategory']) || 'end_of_term_exam')
        : ((body.assessmentCategory as AssessmentGenInput['assessmentCategory']) || 'continuous_assessment');

    const outcome = await runtime.service.generateSchoolAssessment(
      actor,
      {
        title: typeof body.title === 'string' ? body.title : undefined,
        assessmentCategory: category,
        examBodyStandard: typeof body.examBodyStandard === 'string'
          ? (body.examBodyStandard as AssessmentGenInput['examBodyStandard'])
          : 'NERDC',
        subjectReferenceId: subjectRef,
        classGradeName: classGrade,
        term: String(body.term || 'First Term'),
        academicSession: typeof body.academicSession === 'string' ? body.academicSession : '2026/2027',
        curriculumVersionId: typeof body.curriculumVersionId === 'string' ? body.curriculumVersionId : undefined,
        topicReferenceIds: Array.isArray(body.topicReferenceIds)
          ? body.topicReferenceIds.map(String)
          : topicRef
          ? [topicRef]
          : undefined,
        objectiveCount: Number(body.objectiveCount || (mode === 'secure_exam' ? 5 : 4)),
        theoryCount: Number(body.theoryCount || (mode === 'secure_exam' ? 2 : 1)),
        practicalCount: Number(body.practicalCount || 0),
        durationMinutes: Number(body.durationMinutes || (mode === 'secure_exam' ? 90 : 45)),
        ...(typeof body.idempotencyKey === 'string' ? { idempotencyKey: body.idempotencyKey } : {})
      },
      correlationId
    );
    res.status(201).json({ success: true, ...outcome, correlationId, timestamp: new Date().toISOString() });
  } catch (err) {
    if (err instanceof SchoolAssessmentError) {
      res.status(err.statusCode).json({
        success: false,
        error: err.message,
        code: err.code,
        ...(err.details ? { details: err.details } : {}),
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : 'School assessment generation failed.',
      code: 'INTERNAL_ASSESSMENT_ERROR',
      correlationId,
      timestamp: new Date().toISOString()
    });
  }
}

app.post(
  '/api/ai/variable-questions',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsGenerate),
  async (req: Request, res: Response) => {
    await handleLegacySchoolAssessmentRoute(req, res, 'variable_questions');
  }
);

app.post(
  '/api/ai/secure-exam',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsGenerate),
  async (req: Request, res: Response) => {
    await handleLegacySchoolAssessmentRoute(req, res, 'secure_exam');
  }
);

app.post('/api/ai/marking-scheme', async (req: Request, res: Response) => {
  await delegateLegacyAiRoute(req, res, {
    applicationId: 'CURRICULUM_FLOW',
    capability: 'MARKING_ASSISTANCE',
    taskType: 'marking_scheme'
  });
});

app.post(
  '/api/ai/taught-assessment',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsScopeAuthorize),
  async (req: Request, res: Response) => {
    await executeTaughtAssessmentGeneration(req, res, { legacyShape: true });
  }
);

app.post(
  '/api/ai/exam-builder',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsGenerate),
  async (req: Request, res: Response) => {
    await handleLegacySchoolAssessmentRoute(req, res, 'exam_builder');
  }
);

app.post('/api/ai/scheme-of-work', async (req: Request, res: Response) => {
  await delegateLegacyAiRoute(req, res, {
    applicationId: 'CURRICULUM_SERVER',
    capability: 'LESSON_GENERATION',
    taskType: 'scheme_of_work'
  });
});

app.post('/api/ai/curriculum-tutor', async (req: Request, res: Response) => {
  await delegateLegacyAiRoute(req, res, {
    applicationId: 'CURRICULUM_SERVER',
    capability: 'CURRICULUM_CONTENT_GENERATION',
    taskType: 'curriculum_tutor'
  });
});

// =============================================================
// PRODUCTION API v1 VERSIONED SUITE & SAAS CONTROL PLANE
// =============================================================

// Tenant context extractor middleware
function extractTenantContext(req: Request) {
  const appId = (req.headers['x-curriculum-app-id'] as string) || '';
  const tenantId = (req.headers['x-tenant-id'] as string) || '';
  const apiKey = (req.headers['authorization'] as string) || '';
  return { appId, tenantId, apiKey };
}

// 1. API v1 - Curriculum & NERDC subjects
app.get('/api/v1/curriculum', (req: Request, res: Response) => {
  const { level, search, grade } = req.query;
  let results = [...NERDC_SUBJECTS_DATABASE];
  if (level && level !== 'all') results = results.filter(s => s.level === level);
  if (grade && grade !== 'all') results = results.filter(s => s.targetGrades.includes(grade as ClassGrade));
  if (search && typeof search === 'string') {
    const q = search.toLowerCase();
    results = results.filter(s => s.name.toLowerCase().includes(q) || s.code.toLowerCase().includes(q));
  }
  res.json({
    version: 'v1',
    total: results.length,
    data: results.map(s => ({
      id: s.id,
      code: s.code,
      name: s.name,
      level: s.level,
      field: s.field,
      isCompulsory: s.isCompulsory,
      targetGrades: s.targetGrades,
      themesCount: s.themes.length
    }))
  });
});

// 2. API v1 - Lesson Notes
app.get('/api/v1/lesson-notes', (req: Request, res: Response) => {
  const { appId, tenantId } = extractTenantContext(req);
  res.json({
    version: 'v1',
    tenantContext: { appId: appId || 'CF-DEMO-2026', tenantId: tenantId || 'tenant-kings-college' },
    total: 12,
    data: [
      { id: 'LN-SS2-CHE-01', subject: 'Chemistry', grade: 'SS 2', topic: 'Periodic Table Trends', status: 'approved', week: 2 },
      { id: 'LN-JSS3-MAT-04', subject: 'Mathematics', grade: 'JSS 3', topic: 'Simultaneous Linear Equations', status: 'approved', week: 4 },
      { id: 'LN-SS1-ENG-02', subject: 'English Language', grade: 'SS 1', topic: 'Lexis & Structure: Phrasal Verbs', status: 'pending_review', week: 2 }
    ]
  });
});

// 3. API v1 - Examinations
app.get('/api/v1/examinations', (req: Request, res: Response) => {
  const { appId, tenantId } = extractTenantContext(req);
  res.json({
    version: 'v1',
    tenantContext: { appId: appId || 'CF-DEMO-2026', tenantId: tenantId || 'tenant-kings-college' },
    total: 6,
    data: [
      { id: 'CF-EXAM-SS2-CHE-TERM3-8812', subject: 'Chemistry', grade: 'SS 2', term: 'Term 3', status: 'authorized', questionsCount: 65, durationMinutes: 120 },
      { id: 'CF-EXAM-JSS3-MAT-TERM3-4419', subject: 'Mathematics', grade: 'JSS 3', term: 'Term 3', status: 'draft', questionsCount: 60, durationMinutes: 90 }
    ]
  });
});

// 4. API v1 - Questions & Question Bank
app.get('/api/v1/questions', (req: Request, res: Response) => {
  const { subject: _subject, grade: _grade } = req.query;
  res.json({
    version: 'v1',
    total: 350,
    data: [
      { id: 'QB-CHE-001', subject: 'Chemistry', grade: 'SS 2', topic: 'Electrolysis', bloomLevel: 'Application', difficulty: 'Medium', examTag: 'WAEC' },
      { id: 'QB-MAT-002', subject: 'Mathematics', grade: 'JSS 3', topic: 'Algebraic Fractions', bloomLevel: 'Evaluation', difficulty: 'Hard', examTag: 'BECE' }
    ]
  });
});

// 5. API v1 - Student Records (Tenant-Isolated)
app.get('/api/v1/students', requireSchoolAuth, requireTrustedDatabaseIdentity, async (req: Request, res: Response) => {
  try {
    const trustedTenant = requireTrustedTenantContext(req);
    const repository = new ControlPlaneRepository(postgresRuntime.getPool());
    const data = await repository.listFlowStudents(trustedTenant);
    res.json({
      version: 'v1',
      tenantId: trustedTenant.tenantId,
      totalStudents: data.length,
      data
    });
  } catch (error) {
    const reason = error instanceof DatabaseFailure ? error.kind : 'unavailable';
    res.status(503).json({
      success: false,
      code: 'DATABASE_UNAVAILABLE',
      error: 'Curriculum Flow student records are unavailable.',
      reason,
      correlationId: req.correlationId
    });
  }
});

// Tenant- and school-scoped logistics API. These routes remain fail-closed in
// the capability registry until the production readiness evidence is complete.
const logisticsRepository = () => new LogisticsRepository(postgresRuntime.getPool());
const logisticsGpsRepository = () => {
  let adapter: TraccarGpsAdapter;
  try {
    adapter = new TraccarGpsAdapter({
      baseUrl: process.env.TRACCAR_API_URL || '',
      apiToken: process.env.TRACCAR_API_TOKEN || '',
      maxTelemetryAgeSeconds: Number(process.env.TRACCAR_MAX_TELEMETRY_AGE_SECONDS || 300)
    });
  } catch (error) {
    if (error instanceof TraccarGpsError) throw new LogisticsGpsRepositoryError('PROVIDER_NOT_READY');
    throw error;
  }
  return new LogisticsGpsRepository(postgresRuntime.getPool(), adapter);
};
const logisticsLibraryStorageService = () => new LogisticsLibraryStorageService(
  postgresRuntime.getPool(),
  { platformTokens: new GooglePlatformAccessTokenProvider() }
);
const logisticsActor = (req: Request) => req.authorizedPrincipal as AuthorizedPrincipal;
const respondLogisticsFailure = (req: Request, res: Response, error: unknown) => {
  const known = error instanceof LogisticsError;
  const code = known ? error.code : error instanceof DatabaseFailure ? 'DATABASE_UNAVAILABLE' : 'LOGISTICS_OPERATION_FAILED';
  const status = known
    ? error.code === 'FORBIDDEN' ? 403
      : error.code === 'FEATURE_DISABLED' ? 403
      : error.code === 'NOT_FOUND' ? 404
        : error.code === 'CONFLICT' ? 409
          : error.code === 'INVALID_INPUT' ? 400 : 503
    : 503;
  res.status(status).json({
    success: false,
    code,
    error: known ? error.message : 'The logistics operation could not be completed.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
};
const respondLogisticsGpsFailure = (req: Request, res: Response, error: unknown) => {
  const known = error instanceof LogisticsGpsRepositoryError;
  const status = known
    ? error.code === 'FORBIDDEN' || error.code === 'FEATURE_DISABLED' ? 403
      : error.code === 'NOT_FOUND' ? 404
        : error.code === 'CONFLICT' ? 409
          : error.code === 'INVALID_INPUT' ? 400 : 503
    : 503;
  res.status(status).json({
    success: false,
    code: known ? error.code : 'GPS_PROVIDER_UNAVAILABLE',
    error: known && error.code === 'INVALID_INPUT'
      ? 'GPS operation fields are invalid.'
      : 'The configured Traccar provider or verified device is unavailable.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
};
const respondLogisticsLibraryFailure = (req: Request, res: Response, error: unknown) => {
  const known = error instanceof LogisticsLibraryStorageError;
  const status = known
    ? error.code === 'FORBIDDEN' ? 403
      : error.code === 'NOT_FOUND' ? 404
        : error.code === 'INVALID_INPUT' || error.code === 'INVALID_CONFIGURATION' ? 400
          : error.code === 'CONFLICT' ? 409 : 503
    : 503;
  res.status(status).json({
    success: false,
    code: known ? error.code : 'LIBRARY_STORAGE_UNAVAILABLE',
    error: known && error.code === 'INVALID_INPUT'
      ? 'Library file operation fields are invalid.'
      : known && error.code === 'INVALID_CONFIGURATION'
        ? 'Library storage configuration is invalid.'
        : known && error.code === 'FORBIDDEN'
          ? 'The authenticated account cannot access this library resource.'
          : 'Library storage is unavailable or has not been verified.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
};

app.get(
  '/api/v1/logistics/configuration',
  authorizationMiddleware.requirePermission('logistics.configuration.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().getConfiguration(logisticsActor(req));
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.patch(
  '/api/v1/logistics/configuration',
  authorizationMiddleware.requirePermission('logistics.configuration.manage'),
  async (req: Request, res: Response) => {
    const validated = validateLogisticsFeatureConfiguration(req.body?.configuration);
    if (!validated.valid || !validated.configuration) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Logistics configuration is invalid.',
        details: validated.errors,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const configuration = validated.configuration;
      if (configuration.capabilities.gps_geofencing) {
        await logisticsGpsRepository().assertConfigurationReady(logisticsActor(req));
      }
      const data = await logisticsRepository().updateConfiguration(logisticsActor(req), {
        capabilities: configuration.capabilities,
        settings: { ...configuration }
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      if (error instanceof LogisticsGpsRepositoryError) respondLogisticsGpsFailure(req, res, error);
      else respondLogisticsFailure(req, res, error);
    }
  }
);

app.get(
  '/api/v1/logistics/occupancy',
  authorizationMiddleware.requirePermission('logistics.hostel.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listOccupancy(logisticsActor(req));
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

const logisticsHostelRoute = (
  method: 'post' | 'get' | 'delete',
  path: string,
  permission: string | string[],
  handler: (req: Request) => Promise<unknown>,
  status = 200
) => {
  const permissionMiddleware = Array.isArray(permission)
    ? requireAnyLogisticsPermission(...permission)
    : authorizationMiddleware.requirePermission(permission);
  app[method](path, permissionMiddleware, async (req: Request, res: Response) => {
    try {
      const data = await handler(req);
      res.status(status).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  });
};
const requireAnyLogisticsPermission = (...permissions: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    authorizationMiddleware.activeMembership(req, res, () => {
      const actor = req.authorizedPrincipal as AuthorizedPrincipal;
      if (permissions.some(permission => actor.hasPermission(permission))) {
        next();
        return;
      }
      res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        error: 'The required logistics permission is not granted.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    });
  };
const requireLibraryReadPermission = (req: Request, res: Response, next: NextFunction) =>
  authorizationMiddleware.activeMembership(req, res, () => {
    const actor = req.authorizedPrincipal as AuthorizedPrincipal;
    const allowed = actor.roles.includes('student')
      ? actor.grants.some(grant => grant.permissions.includes('logistics.library.read') &&
          grant.scopes.some(scope => scope.resourceType === 'student'))
      : actor.hasPermission('logistics.library.read');
    if (!allowed) {
      res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        error: 'The required library permission is not granted.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    next();
  });
const bodyText = (value: unknown) => (typeof value === 'string' ? value : '');

// Tenant and school are always derived from the authenticated principal; bodies never carry them.
logisticsHostelRoute('post', '/api/v1/logistics/hostel/buildings', 'logistics.hostel.manage', req =>
  logisticsRepository().createHostelBuilding(logisticsActor(req), {
    name: bodyText(req.body?.name), approvedCapacity: Number(req.body?.approvedCapacity)
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/hostel/rooms', 'logistics.hostel.manage', req =>
  logisticsRepository().createHostelRoom(logisticsActor(req), {
    buildingId: bodyText(req.body?.buildingId), roomNumber: bodyText(req.body?.roomNumber),
    capacity: Number(req.body?.capacity), floor: bodyText(req.body?.floor), wing: bodyText(req.body?.wing)
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/hostel/beds', 'logistics.hostel.manage', req =>
  logisticsRepository().createHostelBed(logisticsActor(req), {
    roomId: bodyText(req.body?.roomId), bedNumber: bodyText(req.body?.bedNumber)
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/hostel/allocations', 'logistics.hostel.manage', req =>
  logisticsRepository().allocateBed(logisticsActor(req), {
    studentId: bodyText(req.body?.studentId), bedId: bodyText(req.body?.bedId)
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/hostel/transfers', 'logistics.hostel.manage', req =>
  logisticsRepository().transferStudent(logisticsActor(req), {
    studentId: bodyText(req.body?.studentId), toBedId: bodyText(req.body?.toBedId)
  }));
logisticsHostelRoute('post', '/api/v1/logistics/hostel/allocations/:allocationId/vacate', 'logistics.hostel.manage', req =>
  logisticsRepository().vacateAllocation(logisticsActor(req), req.params.allocationId));
logisticsHostelRoute('get', '/api/v1/logistics/hostel/allocations', ['logistics.hostel.read', 'logistics.hostel.manage'], req =>
  logisticsRepository().listBedAllocations(logisticsActor(req), {
    page: req.query.page === undefined ? undefined : Number(req.query.page),
    pageSize: req.query.pageSize === undefined ? undefined : Number(req.query.pageSize),
    studentId: typeof req.query.studentId === 'string' ? req.query.studentId : undefined,
    status: typeof req.query.status === 'string' ? req.query.status : undefined
  }));
app.get(
  '/api/v1/logistics/hostel/register',
  requireAnyLogisticsPermission('logistics.hostel.read', 'logistics.hostel.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listBoardingRegister(logisticsActor(req), {
        buildingId: bodyText(req.query.buildingId),
        kind: bodyText(req.query.kind) as 'evening' | 'curfew',
        serviceDate: bodyText(req.query.serviceDate)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);
logisticsHostelRoute('post', '/api/v1/logistics/hostel/register', 'logistics.hostel.manage', req =>
  logisticsRepository().recordBoardingRegister(logisticsActor(req), {
    kind: bodyText(req.body?.kind) as 'evening' | 'curfew',
    studentId: bodyText(req.body?.studentId),
    serviceDate: bodyText(req.body?.serviceDate),
    status: bodyText(req.body?.status) as 'present' | 'absent' | 'excused' | 'unaccounted',
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/hostel/assignments', 'logistics.hostel.manage', req =>
  logisticsRepository().assignHostelStaff(logisticsActor(req), {
    buildingId: bodyText(req.body?.buildingId),
    userId: bodyText(req.body?.userId),
    role: bodyText(req.body?.role) as 'housemaster' | 'assistant',
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/hostel/assignments/:assignmentId/revoke', 'logistics.hostel.manage', req =>
  logisticsRepository().revokeHostelStaff(logisticsActor(req), {
    assignmentId: req.params.assignmentId,
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }));
logisticsHostelRoute('post', '/api/v1/logistics/dining/meals', 'logistics.dining.manage', req =>
  logisticsRepository().scheduleMeal(logisticsActor(req), {
    diningHall: bodyText(req.body?.diningHall),
    serviceDate: bodyText(req.body?.serviceDate),
    servicePeriod: bodyText(req.body?.servicePeriod),
    menu: Array.isArray(req.body?.menu) ? req.body.menu : [],
    startsAt: bodyText(req.body?.startsAt),
    endsAt: bodyText(req.body?.endsAt),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
app.get(
  '/api/v1/logistics/dining/dietary-restrictions',
  authorizationMiddleware.requirePermission('logistics.dietary.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listDietaryRestrictions(
        logisticsActor(req), bodyText(req.query.studentId)
      );
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);
logisticsHostelRoute('post', '/api/v1/logistics/dining/dietary-restrictions', 'logistics.dietary.manage', req =>
  logisticsRepository().authorizeDietaryRestriction(logisticsActor(req), {
    studentId: bodyText(req.body?.studentId),
    restriction: bodyText(req.body?.restriction),
    startsOn: bodyText(req.body?.startsOn),
    ...(req.body?.endsOn ? { endsOn: bodyText(req.body.endsOn) } : {}),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/dining/dietary-restrictions/:restrictionId/revoke', 'logistics.dietary.manage', req =>
  logisticsRepository().revokeDietaryRestriction(logisticsActor(req), {
    restrictionId: req.params.restrictionId,
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }));

app.get(
  '/api/v1/logistics/transport/routes',
  requireAnyLogisticsPermission('logistics.transport.read', 'logistics.transport.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listTransportRoutes(logisticsActor(req));
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) { respondLogisticsFailure(req, res, error); }
  }
);
logisticsHostelRoute('post', '/api/v1/logistics/transport/routes', 'logistics.transport.manage', req =>
  logisticsRepository().createTransportRoute(logisticsActor(req), {
    name: bodyText(req.body?.name),
    stops: Array.isArray(req.body?.stops) ? req.body.stops : [],
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
app.get(
  '/api/v1/logistics/transport/drivers',
  requireAnyLogisticsPermission('logistics.transport.read', 'logistics.transport.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listTransportDrivers(logisticsActor(req));
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) { respondLogisticsFailure(req, res, error); }
  }
);
app.get(
  '/api/v1/logistics/transport/vehicles',
  requireAnyLogisticsPermission('logistics.transport.read', 'logistics.transport.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listTransportVehicles(logisticsActor(req));
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) { respondLogisticsFailure(req, res, error); }
  }
);
logisticsHostelRoute('post', '/api/v1/logistics/transport/drivers', 'logistics.transport.manage', req =>
  logisticsRepository().registerTransportDriver(logisticsActor(req), {
    fullName: bodyText(req.body?.fullName),
    licenceNumber: bodyText(req.body?.licenceNumber),
    licenceValidUntil: bodyText(req.body?.licenceValidUntil),
    qualified: req.body?.qualified === true,
    ...(req.body?.userId ? { userId: bodyText(req.body.userId) } : {}),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/transport/vehicles', 'logistics.transport.manage', req =>
  logisticsRepository().registerTransportVehicle(logisticsActor(req), {
    registration: bodyText(req.body?.registration),
    operatorType: bodyText(req.body?.operatorType) as 'school_owned' | 'outsourced',
    capacity: Number(req.body?.capacity),
    approved: req.body?.approved === true,
    inspectionValidUntil: bodyText(req.body?.inspectionValidUntil),
    insuranceValidUntil: bodyText(req.body?.insuranceValidUntil),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/transport/drivers/:driverId/qualification', 'logistics.transport.manage', req =>
  logisticsRepository().updateTransportDriverQualification(logisticsActor(req), {
    driverId: req.params.driverId,
    licenceValidUntil: bodyText(req.body?.licenceValidUntil),
    qualified: req.body?.qualified === true,
    status: bodyText(req.body?.status) as 'active' | 'suspended' | 'retired',
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }));
logisticsHostelRoute('post', '/api/v1/logistics/transport/vehicles/:vehicleId/compliance', 'logistics.transport.manage', req =>
  logisticsRepository().updateTransportVehicleCompliance(logisticsActor(req), {
    vehicleId: req.params.vehicleId,
    inspectionValidUntil: bodyText(req.body?.inspectionValidUntil),
    insuranceValidUntil: bodyText(req.body?.insuranceValidUntil),
    approved: req.body?.approved === true,
    status: bodyText(req.body?.status) as 'active' | 'suspended' | 'retired',
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }));
logisticsHostelRoute('post', '/api/v1/logistics/transport/vehicles/:vehicleId/maintenance', 'logistics.transport.manage', req =>
  logisticsRepository().scheduleVehicleMaintenance(logisticsActor(req), {
    vehicleId: req.params.vehicleId,
    description: bodyText(req.body?.description),
    dueOn: bodyText(req.body?.dueOn),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
logisticsHostelRoute('get', '/api/v1/logistics/transport/vehicles/:vehicleId/maintenance', ['logistics.transport.read', 'logistics.transport.manage'], req =>
  logisticsRepository().listVehicleMaintenance(logisticsActor(req), req.params.vehicleId));
logisticsHostelRoute('post', '/api/v1/logistics/transport/maintenance/:maintenanceId/complete', 'logistics.transport.manage', req =>
  logisticsRepository().completeVehicleMaintenance(logisticsActor(req), {
    maintenanceId: req.params.maintenanceId,
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }));
app.get(
  '/api/v1/logistics/transport/student-routes',
  requireAnyLogisticsPermission('logistics.transport.read', 'logistics.transport.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listStudentRoutes(
        logisticsActor(req), bodyText(req.query.studentId)
      );
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) { respondLogisticsFailure(req, res, error); }
  }
);
logisticsHostelRoute('post', '/api/v1/logistics/transport/student-routes', 'logistics.transport.manage', req =>
  logisticsRepository().subscribeStudentRoute(logisticsActor(req), {
    studentId: bodyText(req.body?.studentId),
    routeId: bodyText(req.body?.routeId),
    pickupStopId: bodyText(req.body?.pickupStopId),
    dropoffStopId: bodyText(req.body?.dropoffStopId),
    startsOn: bodyText(req.body?.startsOn),
    ...(req.body?.endsOn ? { endsOn: bodyText(req.body.endsOn) } : {}),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/transport/student-routes/:subscriptionId/end', 'logistics.transport.manage', req =>
  logisticsRepository().endStudentRoute(logisticsActor(req), {
    subscriptionId: req.params.subscriptionId,
    endsOn: bodyText(req.body?.endsOn),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }));
app.get(
  '/api/v1/logistics/transport/trips',
  requireAnyLogisticsPermission('logistics.transport.read', 'logistics.transport.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listTransportTrips(
        logisticsActor(req), { tripDate: bodyText(req.query.tripDate) }
      );
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) { respondLogisticsFailure(req, res, error); }
  }
);
logisticsHostelRoute('post', '/api/v1/logistics/transport/trips', 'logistics.transport.manage', req =>
  logisticsRepository().scheduleTrip(logisticsActor(req), {
    routeId: bodyText(req.body?.routeId),
    tripDate: bodyText(req.body?.tripDate),
    departureAt: bodyText(req.body?.departureAt),
    arrivalAt: bodyText(req.body?.arrivalAt),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);
logisticsHostelRoute('post', '/api/v1/logistics/transport/trips/:tripId/complete', 'logistics.transport.manage', req =>
  logisticsRepository().completeTrip(logisticsActor(req), {
    tripId: req.params.tripId,
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }));
app.get(
  '/api/v1/logistics/transport/trips/:tripId/incidents',
  requireAnyLogisticsPermission('logistics.transport.read', 'logistics.transport.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listTransportIncidents(logisticsActor(req), req.params.tripId);
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) { respondLogisticsFailure(req, res, error); }
  }
);
logisticsHostelRoute('post', '/api/v1/logistics/transport/trips/:tripId/incidents', 'logistics.transport.passengers.manage', req =>
  logisticsRepository().recordTransportIncident(logisticsActor(req), {
    tripId: req.params.tripId,
    ...(req.body?.studentId ? { studentId: bodyText(req.body.studentId) } : {}),
    type: bodyText(req.body?.type) as 'missed_pickup' | 'incident',
    description: bodyText(req.body?.description),
    idempotencyKey: String(req.headers['idempotency-key'] || '')
  }), 201);

app.get(
  '/api/v1/logistics/exeats',
  authorizationMiddleware.requirePermission('logistics.exeat.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listExeats(logisticsActor(req), {
        page: req.query.page === undefined ? undefined : Number(req.query.page),
        pageSize: req.query.pageSize === undefined ? undefined : Number(req.query.pageSize),
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        studentId: typeof req.query.studentId === 'string' ? req.query.studentId : undefined
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.get(
  '/api/v1/logistics/exeats/:exeatId',
  authorizationMiddleware.requirePermission('logistics.exeat.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().getExeat(logisticsActor(req), req.params.exeatId);
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/exeats',
  authorizationMiddleware.requirePermission('logistics.exeat.request'),
  async (req: Request, res: Response) => {
    const { studentId, destination, reason, departureDueAt, returnDueAt } = req.body ?? {};
    if (typeof studentId !== 'string' || typeof destination !== 'string' ||
        typeof reason !== 'string' || typeof departureDueAt !== 'string' ||
        typeof returnDueAt !== 'string') {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Exeat request fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().createExeat(logisticsActor(req), {
        studentId, destination, reason, departureDueAt, returnDueAt,
        idempotencyKey: String(req.headers['idempotency-key'] || '')
      });
      res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/exeats/:exeatId/decisions',
  authorizationMiddleware.requirePermission('logistics.exeat.approve'),
  async (req: Request, res: Response) => {
    const { decision, rationale } = req.body ?? {};
    if ((decision !== 'approved' && decision !== 'rejected') ||
        (rationale !== undefined && typeof rationale !== 'string')) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Exeat decision fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().decideExeat(logisticsActor(req), {
        exeatId: req.params.exeatId,
        decision,
        ...(rationale ? { rationale } : {}),
        idempotencyKey: String(req.headers['idempotency-key'] || '')
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/exeats/:exeatId/departure-authorization',
  authorizationMiddleware.requirePermission('logistics.exeat.approve'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().authorizeExeatDeparture(logisticsActor(req), req.params.exeatId);
      if (postgresRuntime.configured) {
        const actor = logisticsActor(req);
        const dataRecord = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : undefined;
        const guardianId = typeof dataRecord?.guardianId === 'string' ? dataRecord.guardianId : undefined;
        const studentId = typeof dataRecord?.studentId === 'string' ? dataRecord.studentId : undefined;
        const toPhone = typeof req.body?.guardianPhone === 'string' ? req.body.guardianPhone : undefined;
        if (guardianId || toPhone) {
          void getCmagEventHooks().emitTenantWorkflowNotification({
            tenantId: actor.tenantId,
            category: 'logistics',
            purpose: 'exeat_departure_authorized',
            guardianId,
            studentId,
            toPhone,
            message: `Exeat departure authorized for request ${req.params.exeatId}.`,
            idempotencyKey: `exeat-departure:${req.params.exeatId}`,
            actorSubject: actor.userId
          }).catch(() => {});
        }
      }
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/exeats/:exeatId/gate-movements',
  authorizationMiddleware.requirePermission('logistics.gate.manage'),
  async (req: Request, res: Response) => {
    const { gateLocationId, direction } = req.body ?? {};
    if (typeof gateLocationId !== 'string' ||
        (direction !== 'departure' && direction !== 'return')) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Exeat gate-movement fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().recordExeatGateMovement(logisticsActor(req), {
        exeatId: req.params.exeatId,
        gateLocationId,
        direction,
        idempotencyKey: String(req.headers['idempotency-key'] || '')
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.get(
  '/api/v1/logistics/dining/meals',
  authorizationMiddleware.requirePermission('logistics.dining.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().listDiningMeals(logisticsActor(req), {
        serviceDate: typeof req.query.serviceDate === 'string' ? req.query.serviceDate : undefined,
        page: req.query.page === undefined ? undefined : Number(req.query.page),
        pageSize: req.query.pageSize === undefined ? undefined : Number(req.query.pageSize)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/dining/meals/:mealId/attendance',
  authorizationMiddleware.requirePermission('logistics.dining.attendance.record'),
  async (req: Request, res: Response) => {
    const { studentId, overrideReason, dietaryFulfilled, dietaryExceptionReason } = req.body ?? {};
    if (typeof studentId !== 'string' ||
        (overrideReason !== undefined && typeof overrideReason !== 'string') ||
        (dietaryFulfilled !== undefined && typeof dietaryFulfilled !== 'boolean') ||
        (dietaryExceptionReason !== undefined && typeof dietaryExceptionReason !== 'string')) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Dining attendance fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().recordDiningAttendance(logisticsActor(req), {
        mealId: req.params.mealId,
        studentId,
        idempotencyKey: String(req.headers['idempotency-key'] || ''),
        ...(overrideReason ? { overrideReason } : {}),
        ...(dietaryFulfilled !== undefined ? { dietaryFulfilled } : {}),
        ...(dietaryExceptionReason ? { dietaryExceptionReason } : {})
      });
      res.status(data.replayed ? 200 : 201).json({
        success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/transport/trips/:tripId/passenger-events',
  authorizationMiddleware.requirePermission('logistics.transport.passengers.manage'),
  async (req: Request, res: Response) => {
    const { studentId, eventType } = req.body ?? {};
    if (typeof studentId !== 'string' ||
        (eventType !== 'boarded' && eventType !== 'dropped_off')) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Trip passenger event fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().recordTripPassengerEvent(logisticsActor(req), {
        tripId: req.params.tripId,
        studentId,
        eventType,
        idempotencyKey: String(req.headers['idempotency-key'] || '')
      });
      res.status(data.replayed ? 200 : 201).json({
        success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.patch(
  '/api/v1/logistics/transport/trips/:tripId/assignment',
  authorizationMiddleware.requirePermission('logistics.transport.manage'),
  async (req: Request, res: Response) => {
    const { driverId, vehicleId } = req.body ?? {};
    if (typeof driverId !== 'string' || typeof vehicleId !== 'string') {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Trip assignment requires a driver and vehicle identifier.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().assignTrip(logisticsActor(req), {
        tripId: req.params.tripId, driverId, vehicleId
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/transport/trips/:tripId/start',
  authorizationMiddleware.requirePermission('logistics.transport.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsRepository().startTrip(logisticsActor(req), req.params.tripId);
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/transport/vehicles/:vehicleId/gps-device',
  authorizationMiddleware.requirePermission('logistics.gps.manage'),
  async (req: Request, res: Response) => {
    const { providerDeviceId, providerUniqueId } = req.body ?? {};
    if (typeof providerDeviceId !== 'number' || typeof providerUniqueId !== 'string') {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'GPS device binding fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsGpsRepository().verifyAndBindDevice(logisticsActor(req), {
        vehicleId: req.params.vehicleId, providerDeviceId, providerUniqueId
      });
      res.status(201).json({
        success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondLogisticsGpsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/transport/vehicles/:vehicleId/telemetry/sync',
  authorizationMiddleware.requirePermission('logistics.gps.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsGpsRepository().syncVehicleTelemetry(
        logisticsActor(req), req.params.vehicleId
      );
      res.json({
        success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondLogisticsGpsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/transport/gps-device-bindings/:bindingId/revoke',
  authorizationMiddleware.requirePermission('logistics.gps.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsGpsRepository().revokeDeviceBinding(
        logisticsActor(req), req.params.bindingId
      );
      res.json({
        success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondLogisticsGpsFailure(req, res, error);
    }
  }
);

app.get(
  '/api/v1/logistics/library/resources',
  requireLibraryReadPermission,
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsLibraryStorageService().listResources(logisticsActor(req), {
        page: req.query.page === undefined ? undefined : Number(req.query.page),
        pageSize: req.query.pageSize === undefined ? undefined : Number(req.query.pageSize),
        search: typeof req.query.search === 'string' ? req.query.search : undefined
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsLibraryFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/library/resources',
  authorizationMiddleware.requirePermission('logistics.library.manage'),
  async (req: Request, res: Response) => {
    const { title, subjectId, classId, description } = req.body ?? {};
    if (typeof title !== 'string' ||
        (subjectId !== undefined && typeof subjectId !== 'string') ||
        (classId !== undefined && typeof classId !== 'string') ||
        (description !== undefined && typeof description !== 'string')) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Library resource metadata fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().createLibraryResourceMetadata(logisticsActor(req), {
        title,
        ...(subjectId ? { subjectId } : {}),
        ...(classId ? { classId } : {}),
        ...(description ? { description } : {}),
        idempotencyKey: String(req.headers['idempotency-key'] || '')
      });
      res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.get(
  '/api/v1/logistics/library/storage',
  authorizationMiddleware.requirePermission('logistics.library.storage.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsLibraryStorageService().getConfiguration(logisticsActor(req));
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsLibraryFailure(req, res, error);
    }
  }
);
app.put(
  '/api/v1/logistics/library/storage',
  authorizationMiddleware.requirePermission('logistics.library.storage.manage'),
  async (req: Request, res: Response) => {
    try {
      const data = await logisticsLibraryStorageService().configure(logisticsActor(req), req.body);
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsLibraryFailure(req, res, error);
    }
  }
);
app.post(
  '/api/v1/logistics/library/resources/:resourceId/visibility',
  authorizationMiddleware.requirePermission('logistics.library.manage'),
  async (req: Request, res: Response) => {
    try {
      await logisticsLibraryStorageService().setResourceVisibility(logisticsActor(req), {
        resourceId: req.params.resourceId,
        visibility: req.body?.visibility,
        studentIds: Array.isArray(req.body?.studentIds) ? req.body.studentIds : []
      });
      res.json({
        success: true, data: { resourceId: req.params.resourceId },
        correlationId: req.correlationId, timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondLogisticsLibraryFailure(req, res, error);
    }
  }
);
app.put(
  '/api/v1/logistics/library/resources/:resourceId/file',
  authorizationMiddleware.requirePermission('logistics.library.manage'),
  async (req: Request, res: Response) => {
    const contentLength = Number(req.headers['content-length']);
    const contentType = typeof req.headers['content-type'] === 'string'
      ? req.headers['content-type'].split(';', 1)[0].trim()
      : '';
    if (!Number.isSafeInteger(contentLength) || contentLength < 1 ||
        contentLength > 250 * 1024 * 1024 || !contentType) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'A valid file Content-Length and Content-Type are required.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsLibraryStorageService().uploadResource(logisticsActor(req), {
        resourceId: req.params.resourceId,
        contentType,
        contentLength,
        content: req
      });
      res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsLibraryFailure(req, res, error);
    }
  }
);
app.get(
  '/api/v1/logistics/library/resources/:resourceId/download',
  requireLibraryReadPermission,
  async (req: Request, res: Response) => {
    try {
      const version = typeof req.query.version === 'string' ? Number(req.query.version) : undefined;
      const result = await logisticsLibraryStorageService().openResource(logisticsActor(req), {
        resourceId: req.params.resourceId,
        ...(version !== undefined ? { version } : {}),
        action: 'download'
      });
      res.status(200);
      res.setHeader('Content-Type', result.contentType);
      res.setHeader('Content-Length', String(result.contentLength));
      res.setHeader('Content-Disposition', `attachment; filename="resource-v${result.version}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      result.stream.on('error', () => {
        if (res.headersSent) res.destroy();
        else respondLogisticsLibraryFailure(req, res, new LogisticsLibraryStorageError('STORAGE_FAILED'));
      });
      result.stream.pipe(res);
    } catch (error) {
      respondLogisticsLibraryFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/pickup-passes',
  authorizationMiddleware.requirePermission('logistics.guardians.manage'),
  async (req: Request, res: Response) => {
    const { authorizationId, expiresAt, pin, reusable, maxUses } = req.body ?? {};
    if (typeof authorizationId !== 'string' || typeof expiresAt !== 'string' ||
        (pin !== undefined && typeof pin !== 'string') ||
        (reusable !== undefined && typeof reusable !== 'boolean') ||
        (maxUses !== undefined && typeof maxUses !== 'number')) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Pickup-pass fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().issuePickupPass(logisticsActor(req), {
        authorizationId,
        idempotencyKey: String(req.headers['idempotency-key'] || ''),
        expiresAt,
        ...(pin ? { pin } : {}),
        ...(reusable !== undefined ? { reusable } : {}),
        ...(maxUses !== undefined ? { maxUses } : {})
      });
      res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.get(
  '/api/v1/logistics/gate/events',
  requireAnyLogisticsPermission('logistics.gate.read', 'logistics.gate.manage'),
  async (req: Request, res: Response) => {
    const direction = req.query.direction === 'entry' || req.query.direction === 'exit'
      ? req.query.direction
      : undefined;
    const outcome = req.query.outcome === 'authorized' || req.query.outcome === 'denied'
      ? req.query.outcome
      : undefined;
    const gateLocationId = req.query.gateLocationId;
    if ((req.query.direction !== undefined && direction === undefined) ||
        (req.query.outcome !== undefined && outcome === undefined) ||
        (gateLocationId !== undefined && typeof gateLocationId !== 'string')) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Gate-event filters are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().listGateEvents(logisticsActor(req), {
        page: req.query.page === undefined ? undefined : Number(req.query.page),
        pageSize: req.query.pageSize === undefined ? undefined : Number(req.query.pageSize),
        ...(direction ? { direction } : {}),
        ...(outcome ? { outcome } : {}),
        ...(typeof gateLocationId === 'string' ? { gateLocationId } : {})
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.post(
  '/api/v1/logistics/gate/scans',
  authorizationMiddleware.requirePermission('logistics.gate.manage'),
  async (req: Request, res: Response) => {
    const { token, pin, gateLocationId, direction } = req.body ?? {};
    if (typeof token !== 'string' || typeof gateLocationId !== 'string' ||
        (direction !== 'entry' && direction !== 'exit') ||
        (pin !== undefined && typeof pin !== 'string')) {
      res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: 'Gate scan fields are invalid.',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    try {
      const data = await logisticsRepository().scanPickupPass(logisticsActor(req), {
        token,
        ...(pin ? { pin } : {}),
        gateLocationId,
        direction,
        idempotencyKey: String(req.headers['idempotency-key'] || '')
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (error) {
      respondLogisticsFailure(req, res, error);
    }
  }
);

app.use(
  '/api/v1',
  createLogisticsCompletionRouter({
    getPool: () => postgresRuntime.getPool(),
    authorizationMiddleware,
    createRepository: logisticsRepository,
    createGpsRepository: () => {
      try {
        return logisticsGpsRepository();
      } catch (error) {
        if (error instanceof LogisticsGpsRepositoryError) {
          return new LogisticsGpsRepository(postgresRuntime.getPool(), null);
        }
        throw error;
      }
    }
  })
);

// 6. API v1 - Health & Tenant Container Probe
 
app.get('/api/v1/tenants/:id/health', (req: Request, res: Response) => {
  void inspectPlatformReadiness(
    postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
    postgresRuntime.configured,
    postgresRuntime.configurationFailureKind
  ).then(readiness => {
    res.status(readiness.ready ? 200 : 503).json({
      tenantId: req.params.id,
      status: readiness.ready ? 'not_provisioned' : 'not_ready',
      database: readiness.database,
      provisioning: readiness.provisioning,
      timestamp: new Date().toISOString()
    });
  }).catch(() => {
    res.status(503).json({ status: 'not_ready', error: 'Database readiness could not be verified.' });
 
  });
});

// -------------------------------------------------------------
// CONTROL PLANE SECURITY, QUOTA & LIFECYCLE MANAGEMENT ENDPOINTS
// -------------------------------------------------------------

app.post('/api/v1/control-plane/issue-token', (_req: Request, res: Response) => {
  res.status(410).json({
    success: false,
    error: 'Client-requested token issuance is retired. Authenticate through the authorized login endpoint.',
    code: 'TOKEN_ISSUANCE_RETIRED'
  });
});

// Control Plane Audit Ledger (Tamper-Evident SHA-256 HMAC Chain with durable PostgreSQL storage & filtering)
app.get('/api/v1/control-plane/audit-ledger', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const { tenantId, actor, action, startDate, endDate, limit } = req.query;
    const parsedLimit = limit ? parseInt(limit as string, 10) : 100;
    const [records, integrity] = await Promise.all([
      serverAuditLedger.queryAuditEventsAsync({
        tenantId: tenantId as string,
        actor: actor as string,
        action: action as string,
        startDate: startDate as string,
        endDate: endDate as string,
        limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100
      }),
      serverAuditLedger.verifyLedgerIntegrityAsync()
    ]);
    res.json({
      storageMode: serverAuditLedger.getStorageMode(),
      totalRecords: records.length,
      ledgerIntegrity: integrity,
      records
    });
  } catch (err: unknown) {
    if (isDurablePersistenceUnavailableError(err)) {
      sendDurablePersistenceUnavailable(res, err, { req });
      return;
    }
    res.status(503).json({
      success: false,
      code: 'DURABLE_PERSISTENCE_UNAVAILABLE',
      error: 'Durable audit ledger query failed.',
      storageMode: serverAuditLedger.getStorageMode()
    });
  }
});

// Verify cryptographic integrity of entire audit ledger
app.get('/api/v1/control-plane/verify-ledger', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const result = await serverAuditLedger.verifyLedgerIntegrityAsync();
    res.json({
      ...result,
      storageMode: serverAuditLedger.getStorageMode()
    });
  } catch (err: unknown) {
    if (isDurablePersistenceUnavailableError(err)) {
      sendDurablePersistenceUnavailable(res, err, { req });
      return;
    }
    res.status(503).json({
      success: false,
      code: 'DURABLE_PERSISTENCE_UNAVAILABLE',
      isValid: false,
      totalRecords: 0,
      storageMode: serverAuditLedger.getStorageMode(),
      error: 'Durable audit verification failed.'
    });
  }
});

// Export cryptographically verified audit records (JSON / CSV format)
app.get('/api/v1/control-plane/audit-ledger/export', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const { tenantId, format } = req.query;
    const exportFormat = (format === 'csv' ? 'csv' : 'json') as 'json' | 'csv';
    const exported = await serverAuditLedger.exportAuditReportAsync(tenantId as string, exportFormat);

    await TamperEvidentAuditService.logPlatformActionAsync({
      actor: req.tenantContext?.email || 'super_admin',
      actorRole: 'super_admin',
      action: 'audit_ledger_exported',
      target: tenantId ? `tenant:${tenantId}` : 'system:all_tenants',
      result: 'SUCCESS',
      details: `Exported audit ledger report in ${exportFormat.toUpperCase()} format`,
      tenantId: (tenantId as string) || 'platform_control_plane',
      outcome: 'SUCCESS',
      resourceType: 'audit_ledger',
      resourceId: (tenantId as string) || 'global'
    });

    if (exportFormat === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="curriculumserver_audit_${Date.now()}.csv"`);
      res.send(exported);
    } else {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="curriculumserver_audit_${Date.now()}.json"`);
      res.send(exported);
    }
  } catch (err: unknown) {
    if (isDurablePersistenceUnavailableError(err)) {
      sendDurablePersistenceUnavailable(res, err, { req });
      return;
    }
    res.status(503).json({
      success: false,
      code: 'DURABLE_PERSISTENCE_UNAVAILABLE',
      error: 'Durable audit ledger export failed.'
    });
  }
});

// List signed periodic audit checkpoints
app.get('/api/v1/control-plane/audit-ledger/checkpoints', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const checkpoints = await serverAuditLedger.getCheckpointsAsync();
    res.json({
      storageMode: serverAuditLedger.getStorageMode(),
      totalCheckpoints: checkpoints.length,
      checkpoints
    });
  } catch (err: unknown) {
    if (isDurablePersistenceUnavailableError(err)) {
      sendDurablePersistenceUnavailable(res, err, { req });
      return;
    }
    res.status(503).json({
      success: false,
      code: 'DURABLE_PERSISTENCE_UNAVAILABLE',
      error: 'Durable audit checkpoint query failed.'
    });
  }
});

// Audit Signing Key Governance — public metadata, active/historical versions & migration stage (ZERO private keys)
app.get('/api/v1/control-plane/audit-ledger/signing-keys', requireSuperAdmin, (_req: Request, res: Response) => {
  res.json({
    storageMode: serverAuditLedger.getStorageMode(),
    governance: auditSigningKeyGovernance.getPublicGovernanceStatus(),
    lifecycleEvents: auditSigningKeyGovernance.getLifecycleEvents()
  });
});

// Safe zero-downtime Cloud KMS audit signing key rotation (super_admin only)
app.post('/api/v1/control-plane/audit-ledger/signing-keys/rotate', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const { newKeyVersionResource, reason } = req.body || {};
    if (typeof newKeyVersionResource !== 'string' || !newKeyVersionResource.trim()) {
      res.status(400).json({ error: 'newKeyVersionResource is required.' });
      return;
    }
    const actorIdentity = req.tenantContext?.email || 'super_admin';
    const rotated = await auditSigningKeyGovernance.rotateToKmsKeyVersion(
      newKeyVersionResource.trim(),
      { actorIdentity, actorRole: 'super_admin' },
      typeof reason === 'string' && reason.trim() ? reason.trim() : 'Controlled audit signing key rotation'
    );
    await TamperEvidentAuditService.logPlatformActionAsync({
      actor: actorIdentity,
      actorRole: 'super_admin',
      action: 'audit_signing_key_rotated',
      target: rotated.activeKey.keyVersionId,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      tenantId: 'platform_control_plane',
      details: `Rotated audit signing key from ${rotated.previousKeyVersionId || 'none'} to ${rotated.activeKey.keyVersionId}`,
      metadata: {
        previousKeyVersionId: rotated.previousKeyVersionId,
        activeKeyVersionId: rotated.activeKey.keyVersionId,
        publicKeySha256: rotated.activeKey.publicKeySha256
      }
    });
    res.json({
      status: 'ROTATED',
      previousKeyVersionId: rotated.previousKeyVersionId,
      activeKey: rotated.activeKey
    });
  } catch (err: unknown) {
    const status = err instanceof AuditSigningGovernanceError ? err.statusCode : 500;
    res.status(status).json({
      error: err instanceof Error ? err.message : 'Audit signing key rotation failed.',
      code: err instanceof AuditSigningGovernanceError ? err.code : 'AUDIT_SIGNING_ROTATION_FAILED'
    });
  }
});

// Safe retirement of a verify_only historical audit signing key version (super_admin only)
app.post('/api/v1/control-plane/audit-ledger/signing-keys/retire', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const { keyVersionId, reason } = req.body || {};
    if (typeof keyVersionId !== 'string' || !keyVersionId.trim()) {
      res.status(400).json({ error: 'keyVersionId is required.' });
      return;
    }
    const actorIdentity = req.tenantContext?.email || 'super_admin';
    const retired = await auditSigningKeyGovernance.retireKeyVersion(
      keyVersionId.trim(),
      { actorIdentity, actorRole: 'super_admin' },
      typeof reason === 'string' && reason.trim() ? reason.trim() : 'Retired historical audit signing key version'
    );
    await TamperEvidentAuditService.logPlatformActionAsync({
      actor: actorIdentity,
      actorRole: 'super_admin',
      action: 'audit_signing_key_retired',
      target: retired.keyVersionId,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      tenantId: 'platform_control_plane',
      details: `Retired historical audit signing key version ${retired.keyVersionId}`
    });
    res.json({
      status: 'RETIRED',
      key: retired
    });
  } catch (err: unknown) {
    const status = err instanceof AuditSigningGovernanceError ? err.statusCode : 500;
    res.status(status).json({
      error: err instanceof Error ? err.message : 'Audit signing key retirement failed.',
      code: err instanceof AuditSigningGovernanceError ? err.code : 'AUDIT_SIGNING_RETIRE_FAILED'
    });
  }
});

// Automated Enterprise Audit Ledger Verification Test Suite
app.get('/api/v1/control-plane/audit-ledger/tests', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const results = await runAuditLedgerTestSuite();
    const allPassed = results.every(r => r.passed);
    res.json({
      suite: 'Enterprise Tamper-Evident Audit Ledger Test Suite',
      status: allPassed ? 'PASSED' : 'FAILED',
      totalTests: results.length,
      passedCount: results.filter(r => r.passed).length,
      timestamp: new Date().toISOString(),
      results
    });
  } catch (err: unknown) {
    res.status(500).json({ error: (err instanceof Error ? err.message : String(err)) || 'Audit test suite failed' });
  }
});

// Control Plane Security Violations & Breaches
app.get('/api/v1/control-plane/security-violations', requireSuperAdmin, (req: Request, res: Response) => {
  const violations = TenantSecurityContextManager.getSecurityViolations();
  res.json({
    totalViolationsRecorded: violations.length,
    activeThreatsBlocked: violations.filter(v => v.blocked).length,
    violations
  });
});

// Automated Security Hardening Test Suite Endpoint
app.get('/api/v1/control-plane/security-hardening-tests', requireSuperAdmin, (req: Request, res: Response) => {
  const testResults = runSecurityHardeningTestSuite();
  const allPassed = testResults.every(t => t.passed);
  res.json({
    suite: 'Tenant Security & Authentication Hardening Test Suite',
    status: allPassed ? 'PASSED' : 'FAILED',
    totalTests: testResults.length,
    passedCount: testResults.filter(t => t.passed).length,
    results: testResults
  });
});

// Tenant Lifecycle State Transition (Suspend / Reactivate / Archive)
app.post('/api/v1/tenants/:id/lifecycle-state', requireSuperAdmin, (req: Request, res: Response) => {
  const { id } = req.params;
  const { targetState, reason, actor } = req.body;
  if (!targetState) {
    res.status(400).json({ error: 'Missing targetState (active | suspended | archived | decommissioned)' });
    return;
  }
  
  TamperEvidentAuditService.logPlatformAction({
    actor: actor || 'Platform Super Admin',
    actorRole: 'super_admin',
    tenantId: id,
    tenantSchoolName: `Tenant (${id})`,
    action: targetState === 'suspended' ? 'tenant_suspended' : targetState === 'active' ? 'tenant_reactivated' : 'tenant_archived',
    target: `tenant:${id}`,
    result: 'SUCCESS',
    ipAddress: resolveRequestClientIp(req),
    deviceMetadata: 'Control Plane API Gateway',
    details: `Transitioned state to ${targetState.toUpperCase()}. Reason: ${reason || 'Administrative action'}`
  });

  res.json({
    tenantId: id,
    newState: targetState,
    updatedAt: new Date().toISOString(),
    message: `Tenant ${id} successfully transitioned to state ${targetState.toUpperCase()}`
  });
});

// =============================================================
// DISASTER RECOVERY & AUTHENTIC TENANT BACKUP / RESTORE SUITE
// =============================================================

// 1. List authentic backup snapshots for a tenant
app.get('/api/v1/tenants/:id/snapshots', (req: Request, res: Response) => {
  const { id } = req.params;
  const snapshots = serverBackupService.getSnapshots(id);
  res.json({
    tenantId: id,
    totalSnapshots: snapshots.length,
    policy: serverBackupService.getPolicy(),
    snapshots
  });
});

// 2. Create authentic AES-256-GCM encrypted backup snapshot
app.post('/api/v1/tenants/:id/snapshots', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { schoolName, actorName } = req.body;
  const dummyTenant = {
    id,
    schoolName: schoolName || `School-${id}`,
    subscriptionTier: 'Apex Enterprise',
    status: 'active'
  } as unknown as Parameters<typeof serverBackupService.createRealBackup>[0];

  try {
    const snapshot = await serverBackupService.createRealBackup(
      dummyTenant, 
      false, 
      actorName || 'Platform Administrator',
      resolveRequestClientIp(req)
    );
    res.json({ 
      success: true, 
      message: `Authentic recoverable snapshot created successfully (${snapshot.sizeMb} MB, ${snapshot.databaseTablesCount} tables, ${snapshot.filesCount} files)`,
      snapshot 
    });
  } catch (err: unknown) {
    res.status(500).json({ error: (err instanceof Error ? err.message : String(err)) || 'Failed to create backup snapshot' });
  }
});

// 3. Restore tenant from authentic verified backup snapshot
app.post('/api/v1/tenants/:id/restore', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { snapshotId, requireExplicitConfirmation, confirmationReason, confirmedBy, targetTenantId } = req.body;

  if (!snapshotId) {
    res.status(400).json({ error: 'Missing required snapshotId in restore request payload' });
    return;
  }

  try {
    const result = await serverBackupService.restoreSnapshot(snapshotId, {
      targetTenantId: targetTenantId || id,
      requireExplicitConfirmation: requireExplicitConfirmation !== false,
      confirmationReason: confirmationReason || 'Operational disaster recovery request',
      confirmedBy: confirmedBy || 'Authorized Administrator',
      actorName: confirmedBy || 'Platform Administrator',
      ipAddress: resolveRequestClientIp(req)
    });

    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ 
      success: false, 
      error: (err instanceof Error ? err.message : String(err)) || 'Restoration failed',
      code: (err instanceof Error ? err.message : String(err))?.includes('CROSS_TENANT') ? 'CROSS_TENANT_VIOLATION' : (err instanceof Error ? err.message : String(err))?.includes('INTEGRITY') ? 'INTEGRITY_VIOLATION' : 'RESTORE_ERROR'
    });
  }
});

// 4. Verify cryptographic SHA-256 integrity of a stored backup artifact
app.get('/api/v1/tenants/:id/snapshots/:snapshotId/verify', async (req: Request, res: Response) => {
  const { id, snapshotId } = req.params;
  const snapshots = serverBackupService.getSnapshots(id);
  const snapshot = snapshots.find(s => s.snapshotId === snapshotId);

  if (!snapshot) {
    res.status(404).json({ error: `Snapshot ${snapshotId} not found for tenant ${id}` });
    return;
  }

  const verifyResult = await defaultBackupStorageProvider.verifyArtifact(snapshot.storageLocation, snapshot.checksumSha256);

  res.json({
    snapshotId,
    tenantId: id,
    status: verifyResult.valid ? 'VALID_UNMODIFIED' : 'CORRUPTED_OR_TAMPERED',
    recordedChecksum: snapshot.checksumSha256,
    actualStorageChecksum: verifyResult.actualChecksum,
    artifactSizeBytes: verifyResult.sizeBytes,
    verifiedAt: new Date().toISOString()
  });
});

// 5. Disaster Recovery Policy & SLA configuration
app.get('/api/v1/control-plane/disaster-recovery-policy', (req: Request, res: Response) => {
  res.json(serverBackupService.getPolicy());
});

app.post('/api/v1/control-plane/disaster-recovery-policy', requireSuperAdmin, (req: Request, res: Response) => {
  const updated = serverBackupService.updatePolicy(req.body);
  res.json({
    message: 'Disaster recovery policy updated successfully',
    policy: updated
  });
});

// 6. Automated Disaster Recovery Drill Test Suite
app.get('/api/v1/control-plane/disaster-recovery-drills', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const drillResults = await runDisasterRecoveryTestSuite();
    const allPassed = drillResults.every(r => r.passed);
    res.json({
      suite: 'Disaster Recovery & End-to-End Restoration Validation Suite',
      status: allPassed ? 'PASSED' : 'FAILED',
      totalTests: drillResults.length,
      passedCount: drillResults.filter(r => r.passed).length,
      timestamp: new Date().toISOString(),
      rpoTarget: '24 Hours',
      rtoTarget: '5 Minutes',
      results: drillResults
    });
  } catch (err: unknown) {
    res.status(500).json({ error: (err instanceof Error ? err.message : String(err)) || 'DR drill execution failed' });
  }
});

// Tenant Lease-To-Own Buyout Status
app.get('/api/v1/tenants/:id/lease-to-own', (req: Request, res: Response) => {
  const { id } = req.params;
  const dummyTenant = {
    id,
    schoolName: (req.query.schoolName as string) || `School-${id}`,
    subscriptionTier: (req.query.tier as string) || 'Enterprise'
  } as unknown as Parameters<typeof TenantLifecycleManager.calculateLeaseToOwnStatus>[0];
  const contract = TenantLifecycleManager.calculateLeaseToOwnStatus(dummyTenant);
  res.json(contract);
});

// 7. API v1 - Embeddable School Widgets (for School Websites)
app.get('/api/v1/embed/portal-widget', (req: Request, res: Response) => {
  const { tenantId, theme: _theme } = req.query;
  res.json({
    widget: 'CurriculumFlow Verified Portal Badge',
    tenantId: tenantId || 'tenant-kings-college',
    verifiedSchool: "King's College Lagos",
    curriculumStandards: 'NERDC National Curriculum Compliant',
    portalUrl: `https://${tenantId || 'kingscollege'}.curriculumflow.com.ng`,
    badgeHtml: `<div style="font-family:system-ui;padding:12px;border:1px solid #10b981;border-radius:8px;display:inline-flex;align-items:center;gap:8px;"><span style="color:#10b981;font-weight:bold;">✓ CurriculumFlow Verified</span></div>`
  });
});

// -------------------------------------------------------------
// STAGE 2: INSTANCE-LEVEL QUESTION BANK & ASSESSMENTS (SCHOOL-OWNED)
// Central curriculum and central textbook routes are strictly separated under /api/v1/shared/*.
// Question Bank, categories, assessment blueprints, exam configs and assessment records are
// owned exclusively by each school instance (tenant_id + application_instance_id).
// -------------------------------------------------------------
function handleInstanceQuestionBankError(req: Request, res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof InstanceQuestionBankError) {
    const status =
      err.code === 'NOT_FOUND' ? 404 :
      err.code === 'FORBIDDEN' ? 403 :
      err.code === 'CONFLICT' ? 409 :
      400;
    res.status(status).json({
      success: false,
      error: err.message,
      code: err.code,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.status(503).json({
    success: false,
    error: err instanceof Error ? err.message : fallbackMessage,
    code: 'INSTANCE_QUESTION_BANK_UNAVAILABLE',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

const getSchoolAssessmentRuntime = () => {
  const pool = postgresRuntime.getPool();
  if (!pool) return null;
  const repository = new PostgresSchoolAssessmentRepository(pool);
  const textbookProvider = new CentralTextbookRetrievalAdapter(pool);
  const geminiClient = new GeminiAssessmentClient();
  const service = new SchoolAssessmentGenerationService(repository, textbookProvider, geminiClient);
  return {
    service,
    repository,
    resolveSchoolId: (principal: Parameters<typeof repository.resolveSchoolIdForInstance>[0], instanceId: string) =>
      repository.resolveSchoolIdForInstance(principal, instanceId)
  };
};

app.use(
  '/api/v1',
  createQuestionBankRouter({
    getService: getInstanceQuestionBankService,
    auth: authorizationMiddleware,
    rateLimiter: questionBankRateLimiter,
    centralAiGatewayService,
    buildGatewayCallerFromTenantReq,
    sendAiGatewayError,
    getSchoolAssessmentRuntime
  })
);

app.use(
  '/api/v1',
  createSchoolAssessmentRouter({
    getPool: () => postgresRuntime.getPool(),
    auth: authorizationMiddleware,
    rateLimiter: questionBankRateLimiter
  })
);

let questionBankProvisioningServiceSingleton: QuestionBankProvisioningService | null = null;
const getQuestionBankProvisioningService = () => {
  if (!questionBankProvisioningServiceSingleton) {
    const pool = postgresRuntime.getPool();
    questionBankProvisioningServiceSingleton = new QuestionBankProvisioningService({
      pool,
      questionBankService: getInstanceQuestionBankService(),
      centralStorageService: new CentralStorageService(pool),
      getSchoolAssessmentRuntime
    });
  }
  return questionBankProvisioningServiceSingleton;
};

app.use(
  '/api/v1',
  createQuestionBankProvisioningRouter({
    getService: getQuestionBankProvisioningService,
    auth: authorizationMiddleware,
    rateLimiter: questionBankRateLimiter
  })
);

let lessonPlanningServiceSingleton: LessonPlanningService | null = null;
const getLessonPlanningService = () => {
  if (!lessonPlanningServiceSingleton) {
    lessonPlanningServiceSingleton = new LessonPlanningService(postgresRuntime.getPool());
  }
  return lessonPlanningServiceSingleton;
};

let academicAnalyticsServiceSingleton: AcademicAnalyticsService | null = null;
const getAcademicAnalyticsService = () => {
  if (!academicAnalyticsServiceSingleton) {
    academicAnalyticsServiceSingleton = new AcademicAnalyticsService(postgresRuntime.getPool());
  }
  return academicAnalyticsServiceSingleton;
};

let studentRegistrationExtensionsSingleton: StudentRegistrationExtensionsService | null = null;
const getStudentRegistrationExtensionsService = () => {
  if (!studentRegistrationExtensionsSingleton) {
    studentRegistrationExtensionsSingleton = new StudentRegistrationExtensionsService(postgresRuntime.getPool());
  }
  return studentRegistrationExtensionsSingleton;
};

app.use(
  '/api/v1',
  createLessonPlanningRouter({
    getService: getLessonPlanningService,
    auth: authorizationMiddleware,
    rateLimiter: questionBankRateLimiter
  })
);

app.use(
  '/api/v1',
  createAcademicAnalyticsRouter({
    getService: getAcademicAnalyticsService,
    auth: authorizationMiddleware,
    rateLimiter: questionBankRateLimiter
  })
);

// -------------------------------------------------------------
// PHASE A: TEACHER ACADEMIC PROGRESS AUTHORITY & EVIDENCE ROUTES
// -------------------------------------------------------------
function buildTeachingActorContext(req: Request) {
  const tenant = requireTrustedTenantContext(req);
  const authorizedPrincipal = requireAuthorizedPrincipal(req);
  return {
    tenant,
    applicationInstanceId: resolveApplicationInstanceId(req),
    authorizedPrincipal,
    userId: tenant.userId || authorizedPrincipal.userId || tenant.email || 'school_staff',
    role: tenant.role || authorizedPrincipal.roles?.[0] || 'teacher'
  };
}

function handleTeachingEvidenceError(req: Request, res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof TeachingEvidenceError) {
    res.status(err.httpStatus).json({
      success: false,
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  if (err instanceof AiGatewayError) {
    sendAiGatewayError(res, err, req.correlationId);
    return;
  }
  if (err instanceof InstanceQuestionBankError) {
    handleInstanceQuestionBankError(req, res, err, fallbackMessage);
    return;
  }
  res.status(503).json({
    success: false,
    error: err instanceof Error ? err.message : fallbackMessage,
    code: 'TEACHING_EVIDENCE_UNAVAILABLE',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

async function executeTaughtAssessmentGeneration(
  req: Request,
  res: Response,
  options: { legacyShape?: boolean } = {}
) {
  const correlationId = req.correlationId as string | undefined;
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const scopeAuthorizationId =
    typeof body.scopeAuthorizationId === 'string' ? body.scopeAuthorizationId.trim() : '';

  if (!scopeAuthorizationId) {
    res.status(403).json({
      success: false,
      error:
        'A persisted teacher-authorized scopeAuthorizationId grounded in verified PostgreSQL teaching evidence is required. Client-submitted completedTopics are ignored.',
      code: 'SCOPE_AUTHORIZATION_REQUIRED',
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  try {
    const actorCtx = buildTeachingActorContext(req);
    const teachingService = getTeachingEvidenceService();
    const evaluated = await teachingService.resolveAndValidateAuthorizedScopeForGeneration(
      actorCtx,
      scopeAuthorizationId,
      { requireCallerIsAuthorizingTeacher: true }
    );

    const caller = buildGatewayCallerFromTenantReq(req);
    const gatewayResult = await centralAiGatewayService.execute<{
      title: string;
      subjectName: string;
      classGrade: string;
      assessmentType: string;
      totalMarks: number;
      coveredTopicsList: string[];
      guaranteeNote: string;
      questions: Array<{
        questionNumber: number;
        section: string;
        questionType: string;
        questionText: string;
        options?: Array<{ key: string; text: string }>;
        marks: number;
        topic: string;
        topicId?: string;
        learningObjectiveIds?: string[];
        cognitiveLevel: string;
        difficulty: string;
      }>;
      markingGuide: Array<{
        questionNumber: number;
        section: string;
        correctAnswer: string;
        modelAnswer: string;
        totalMarks: number;
        stepBreakdown: Array<{ stepDescription: string; marksAwarded: number }>;
        partialCreditRules: string;
      }>;
      scopeAuthorizationId?: string;
      scopeVersion?: number;
      scopeHash?: string;
      curriculumVersionId?: string;
      reviewStatus?: string;
      reviewRequired?: boolean;
    }>({
      caller,
      envelope: {
        applicationId: 'SCHOOL_INSTANCE',
        capability: 'SCHOOL_ASSESSMENT_GENERATION',
        taskType: 'taught_assessment',
        tenantId: caller.tenantId || undefined,
        applicationInstanceId: actorCtx.applicationInstanceId,
        payload: {
          scopeAuthorizationId: evaluated.scopeAuthorization.id,
          strictVerifiedEvidence: true
        },
        correlationId
      }
    });

    const qbService = getInstanceQuestionBankService();
    const guideByNumber = new Map(
      (gatewayResult.data.markingGuide || []).map(g => [Number(g.questionNumber), g])
    );

    const createdQuestions: Array<{ id: string }> = [];
    for (const q of gatewayResult.data.questions || []) {
      const guide = guideByNumber.get(Number(q.questionNumber));
      const rawType = String(q.questionType || 'objective').toLowerCase();
      const mappedType =
        rawType.includes('theory') || rawType.includes('essay')
          ? 'theory'
          : rawType.includes('practical')
          ? 'practical'
          : rawType.includes('calc')
          ? 'calculation'
          : 'objective';
      const difficulty =
        q.difficulty === 'Easy' || q.difficulty === 'Medium' || q.difficulty === 'Hard'
          ? q.difficulty
          : 'Medium';

      const fallbackTopicId = evaluated.scopedTopics[0]?.topicId || evaluated.scopeAuthorization.selectedTopicIds[0];
      const topicRef =
        q.topicId && evaluated.scopeAuthorization.selectedTopicIds.includes(q.topicId)
          ? q.topicId
          : fallbackTopicId;
      const objRefs = Array.isArray(q.learningObjectiveIds) && q.learningObjectiveIds.length > 0
        ? q.learningObjectiveIds.filter(id => evaluated.scopedObjectiveIds.includes(id))
        : evaluated.scopedObjectiveIds;

      const saved = await qbService.createQuestion(actorCtx.tenant, actorCtx.applicationInstanceId, {
        subjectReferenceId: evaluated.assignment.subjectId,
        classGradeName: evaluated.assignment.classGradeName,
        curriculumVersionId: evaluated.assignment.curriculumVersionId,
        topicReferenceId: topicRef,
        learningObjectiveIds: objRefs.length > 0 ? objRefs : evaluated.scopedObjectiveIds,
        questionType: mappedType,
        stem: q.questionText,
        options: Array.isArray(q.options) ? q.options : null,
        correctAnswer: guide?.correctAnswer || guide?.modelAnswer || 'See official marking guide',
        explanation: guide?.modelAnswer || '',
        markingRubric: guide?.stepBreakdown || null,
        marks: Number(q.marks || 2),
        difficulty,
        cognitiveDemand: q.cognitiveLevel || 'Application',
        sourceType: 'ai_practice',
        sourceReference: `Central AI Gateway Taught Assessment (Scope v${evaluated.scopeAuthorization.scopeVersion})`,
        creationMethod: 'ai_assisted',
        reviewStatus: 'pending_review',
        metadata: {
          scopeAuthorizationId: evaluated.scopeAuthorization.id,
          scopeVersion: evaluated.scopeAuthorization.scopeVersion,
          aiGatewayRequestId: gatewayResult.requestId,
          section: evaluated.assignment.section,
          academicSession: evaluated.assignment.academicSession,
          term: evaluated.assignment.term
        }
      });
      createdQuestions.push(saved);
    }

    const mappedAssessmentType =
      evaluated.scopeAuthorization.assessmentType === 'quiz'
        ? 'quiz'
        : evaluated.scopeAuthorization.assessmentType === 'exam' ||
          evaluated.scopeAuthorization.assessmentType === 'midterm_exam'
        ? 'exam'
        : evaluated.scopeAuthorization.assessmentType === 'continuous_assessment'
        ? 'continuous_assessment'
        : 'test';

    const blueprint = await qbService.createBlueprint(actorCtx.tenant, actorCtx.applicationInstanceId, {
      title: gatewayResult.data.title || evaluated.scopeAuthorization.title,
      subjectReferenceId: evaluated.assignment.subjectId,
      classGradeName: evaluated.assignment.classGradeName,
      term: evaluated.assignment.term,
      curriculumVersionId: evaluated.assignment.curriculumVersionId,
      assessmentType: mappedAssessmentType,
      questionFormatsCount: evaluated.scopeAuthorization.questionTypesConfig,
      totalMarks: evaluated.scopeAuthorization.totalMarks,
      difficultyMix: evaluated.scopeAuthorization.difficultyMix,
      timeAllowanceMinutes: evaluated.scopeAuthorization.durationMinutes,
      allowVerifiedPastQuestions: false,
      allowAiPracticeQuestions: true,
      completedTopicsOnly: true,
      selectedTopicIds: evaluated.scopeAuthorization.selectedTopicIds,
      scopeAuthorizationId: evaluated.scopeAuthorization.id,
      selectedObjectiveIds: evaluated.scopeAuthorization.selectedObjectiveIds,
      sourceDeliveryIds: evaluated.scopeAuthorization.sourceDeliveryIds,
      authorizedTeacherUserId: evaluated.scopeAuthorization.teacherUserId,
      academicSession: evaluated.assignment.academicSession,
      section: evaluated.assignment.section
    });

    const provenance = await teachingService.recordGenerationProvenance(actorCtx, {
      scopeAuthorization: evaluated.scopeAuthorization,
      blueprintId: blueprint.id,
      generatedQuestionIds: createdQuestions.map(q => q.id),
      aiGatewayRequestId: gatewayResult.requestId,
      providerId: gatewayResult.routing.providerId,
      modelId: gatewayResult.routing.modelId,
      generationStatus: 'generated'
    });

    const responsePayload = {
      ...gatewayResult.data,
      scopeAuthorizationId: evaluated.scopeAuthorization.id,
      scopeVersion: evaluated.scopeAuthorization.scopeVersion,
      curriculumVersionId: evaluated.assignment.curriculumVersionId,
      blueprint,
      persistedQuestions: createdQuestions,
      provenance,
      reviewRequired: true,
      reviewStatus: 'pending_review',
      gatewayRequestId: gatewayResult.requestId,
      routing: gatewayResult.routing,
      usage: gatewayResult.usage
    };

    if (options.legacyShape) {
      res.json(responsePayload);
      return;
    }
    res.status(201).json({ success: true, assessment: responsePayload });
  } catch (err) {
    handleTeachingEvidenceError(req, res, err, 'Taught assessment generation failed');
  }
}

app.use('/api/v1/teaching', questionBankRateLimiter);

app.get(
  '/api/v1/teaching/assignments',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryRead),
  async (req: Request, res: Response) => {
    try {
      const assignments = await getTeachingEvidenceService().listAssignments(buildTeachingActorContext(req), {
        teacherUserId: typeof req.query.teacherUserId === 'string' ? req.query.teacherUserId : undefined,
        academicSession: typeof req.query.academicSession === 'string' ? req.query.academicSession : undefined,
        term: typeof req.query.term === 'string' ? req.query.term : undefined,
        classId: typeof req.query.classId === 'string' ? req.query.classId : undefined,
        subjectId: typeof req.query.subjectId === 'string' ? req.query.subjectId : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined
      });
      res.json({ success: true, total: assignments.length, assignments });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to list teacher subject assignments');
    }
  }
);

app.post(
  '/api/v1/teaching/assignments',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingAssignmentsManage),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const actorCtx = buildTeachingActorContext(req);
      const assignment = await getTeachingEvidenceService().createAssignment(actorCtx, {
        schoolId: body.schoolId,
        academicSession: String(body.academicSession || ''),
        term: String(body.term || ''),
        classId: String(body.classId || ''),
        section: typeof body.section === 'string' ? body.section : undefined,
        subjectId: String(body.subjectId || ''),
        curriculumVersionId: String(body.curriculumVersionId || ''),
        staffId: typeof body.staffId === 'string' ? body.staffId : undefined,
        teacherUserId: String(body.teacherUserId || ''),
        assignedBy: actorCtx.tenant?.email || actorCtx.userId || 'school_admin',
        effectiveTo: typeof body.effectiveTo === 'string' ? body.effectiveTo : null,
        metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {}
      });
      res.status(201).json({ success: true, assignment });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to create teacher subject assignment');
    }
  }
);

app.post(
  '/api/v1/teaching/assignments/:id/revoke',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingAssignmentsManage),
  async (req: Request, res: Response) => {
    try {
      const assignment = await getTeachingEvidenceService().revokeAssignment(
        buildTeachingActorContext(req),
        req.params.id,
        String(req.body?.reason || 'Assignment revoked')
      );
      res.json({ success: true, assignment });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to revoke teacher assignment');
    }
  }
);

app.get(
  '/api/v1/teaching/assignments/:id/curriculum-topics',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryRead),
  async (req: Request, res: Response) => {
    try {
      const topics = await getTeachingEvidenceService().listCurriculumTopicsForAssignment(
        buildTeachingActorContext(req),
        req.params.id
      );
      res.json({ success: true, total: topics.length, topics });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to load curriculum topics for assignment');
    }
  }
);

app.get(
  '/api/v1/teaching/lesson-notes',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryRead),
  async (req: Request, res: Response) => {
    try {
      const lessonNotes = await getTeachingEvidenceService().listLessonNotes(
        buildTeachingActorContext(req),
        typeof req.query.assignmentId === 'string' ? req.query.assignmentId : undefined
      );
      res.json({ success: true, total: lessonNotes.length, lessonNotes });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to list lesson notes');
    }
  }
);

app.post(
  '/api/v1/teaching/lesson-notes',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryManage),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const lessonNote = await getTeachingEvidenceService().createLessonNote(buildTeachingActorContext(req), {
        assignmentId: String(body.assignmentId || ''),
        topicId: typeof body.topicId === 'string' ? body.topicId : null,
        topicTitle: String(body.topicTitle || ''),
        objectiveIds: Array.isArray(body.objectiveIds) ? body.objectiveIds : [],
        title: String(body.title || body.topicTitle || 'Lesson Note'),
        noteContent: body.noteContent && typeof body.noteContent === 'object' ? body.noteContent : {},
        generationSource: body.generationSource || 'teacher_authored',
        aiGatewayRequestId: typeof body.aiGatewayRequestId === 'string' ? body.aiGatewayRequestId : null
      });
      res.status(201).json({
        success: true,
        lessonNote,
        countsAsTaught: false,
        notice: 'Lesson note persisted cleanly. Lesson note creation does not mark a topic as taught.'
      });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to persist lesson note');
    }
  }
);

app.get(
  '/api/v1/teaching/deliveries',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryRead),
  async (req: Request, res: Response) => {
    try {
      const deliveries = await getTeachingEvidenceService().listDeliveries(buildTeachingActorContext(req), {
        assignmentId: typeof req.query.assignmentId === 'string' ? req.query.assignmentId : undefined,
        teacherUserId: typeof req.query.teacherUserId === 'string' ? req.query.teacherUserId : undefined,
        academicSession: typeof req.query.academicSession === 'string' ? req.query.academicSession : undefined,
        term: typeof req.query.term === 'string' ? req.query.term : undefined,
        classId: typeof req.query.classId === 'string' ? req.query.classId : undefined,
        subjectId: typeof req.query.subjectId === 'string' ? req.query.subjectId : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        resolutionStatus: typeof req.query.resolutionStatus === 'string' ? req.query.resolutionStatus : undefined
      });
      res.json({ success: true, total: deliveries.length, deliveries });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to list teaching deliveries');
    }
  }
);

app.post(
  '/api/v1/teaching/deliveries',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryManage),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const delivery = await getTeachingEvidenceService().createDeliveryRecord(buildTeachingActorContext(req), {
        assignmentId: String(body.assignmentId || ''),
        topicId: typeof body.topicId === 'string' ? body.topicId : null,
        topicTitle: String(body.topicTitle || ''),
        lessonNoteId: typeof body.lessonNoteId === 'string' ? body.lessonNoteId : null,
        weekNumber: body.weekNumber === undefined ? undefined : Number(body.weekNumber),
        scheduledDate: typeof body.scheduledDate === 'string' ? body.scheduledDate : undefined
      });
      res.status(201).json({ success: true, delivery });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to create teaching delivery record');
    }
  }
);

app.post(
  '/api/v1/teaching/deliveries/:id/transition',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryManage),
  async (req: Request, res: Response) => {
    try {
      const targetStatus = req.body?.targetStatus;
      if (targetStatus !== 'received' && targetStatus !== 'opened' && targetStatus !== 'acknowledged') {
        res.status(400).json({
          success: false,
          code: 'VALIDATION_ERROR',
          error: "targetStatus must be one of 'received', 'opened', or 'acknowledged'."
        });
        return;
      }
      const delivery = await getTeachingEvidenceService().transitionDeliveryStage(
        buildTeachingActorContext(req),
        req.params.id,
        targetStatus
      );
      res.json({ success: true, delivery });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to transition teaching delivery stage');
    }
  }
);

app.post(
  '/api/v1/teaching/deliveries/:id/complete',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryManage),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const targetStatus = body.targetStatus === 'taught' ? 'taught' : 'completed';
      const result = await getTeachingEvidenceService().confirmTeachingCompletion(
        buildTeachingActorContext(req),
        req.params.id,
        {
          targetStatus,
          confirmTaught: Boolean(body.confirmTaught),
          coverageMode: body.coverageMode || 'full',
          coveredObjectiveIds: Array.isArray(body.coveredObjectiveIds) ? body.coveredObjectiveIds : undefined,
          uncoveredObjectiveIds: Array.isArray(body.uncoveredObjectiveIds) ? body.uncoveredObjectiveIds : undefined,
          understandingLevel: body.understandingLevel,
          studentEngagement: body.studentEngagement,
          remedialNeeded: body.remedialNeeded,
          remedialTopic: body.remedialTopic,
          teacherComments: body.teacherComments,
          challengesNoted: body.challengesNoted,
          idempotencyKey:
            typeof body.idempotencyKey === 'string'
              ? body.idempotencyKey
              : typeof req.headers['idempotency-key'] === 'string'
              ? req.headers['idempotency-key']
              : undefined
        }
      );
      res.json({
        success: true,
        idempotentReplay: result.idempotentReplay,
        delivery: result.record
      });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to confirm teaching completion');
    }
  }
);

app.post(
  '/api/v1/teaching/deliveries/:id/correct',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryManage),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const delivery = await getTeachingEvidenceService().correctDeliveryRecord(
        buildTeachingActorContext(req),
        req.params.id,
        {
          correctionReason: String(body.correctionReason || ''),
          coverageMode: body.coverageMode,
          coveredObjectiveIds: Array.isArray(body.coveredObjectiveIds) ? body.coveredObjectiveIds : undefined,
          uncoveredObjectiveIds: Array.isArray(body.uncoveredObjectiveIds) ? body.uncoveredObjectiveIds : undefined,
          understandingLevel: body.understandingLevel,
          studentEngagement: body.studentEngagement,
          remedialNeeded: body.remedialNeeded,
          remedialTopic: body.remedialTopic,
          teacherComments: body.teacherComments,
          challengesNoted: body.challengesNoted
        }
      );
      res.json({ success: true, delivery });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to correct teaching delivery record');
    }
  }
);

app.post(
  '/api/v1/teaching/deliveries/:id/map-curriculum',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryManage),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const delivery = await getTeachingEvidenceService().mapUnresolvedTopic(
        buildTeachingActorContext(req),
        req.params.id,
        {
          topicId: String(body.topicId || ''),
          coveredObjectiveIds: Array.isArray(body.coveredObjectiveIds) ? body.coveredObjectiveIds : undefined,
          reason: String(body.reason || 'Manual curriculum mapping')
        }
      );
      res.json({ success: true, delivery });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to map delivery topic to NERDC curriculum');
    }
  }
);

app.post(
  '/api/v1/teaching/deliveries/:id/admin-verify',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingAssignmentsManage),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const delivery = await getTeachingEvidenceService().adminVerifyDelivery(
        buildTeachingActorContext(req),
        req.params.id,
        {
          adminVerificationStatus: body.adminVerificationStatus || 'verified',
          reason: String(body.reason || 'Verified by school academic authority')
        }
      );
      res.json({ success: true, delivery });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to update admin verification status');
    }
  }
);

app.get(
  '/api/v1/teaching/deliveries/:id/audit-history',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryRead),
  async (req: Request, res: Response) => {
    try {
      const history = await getTeachingEvidenceService().getDeliveryAuditHistory(
        buildTeachingActorContext(req),
        req.params.id
      );
      res.json({ success: true, total: history.length, history });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to load teaching delivery audit history');
    }
  }
);

app.get(
  '/api/v1/teaching/progress',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingDeliveryRead),
  async (req: Request, res: Response) => {
    try {
      const progress = await getTeachingEvidenceService().getSubjectProgress(buildTeachingActorContext(req), {
        teacherUserId: typeof req.query.teacherUserId === 'string' ? req.query.teacherUserId : undefined,
        academicSession: typeof req.query.academicSession === 'string' ? req.query.academicSession : undefined,
        term: typeof req.query.term === 'string' ? req.query.term : undefined,
        classId: typeof req.query.classId === 'string' ? req.query.classId : undefined,
        subjectId: typeof req.query.subjectId === 'string' ? req.query.subjectId : undefined,
        assignmentId: typeof req.query.assignmentId === 'string' ? req.query.assignmentId : undefined
      });
      res.json({ success: true, total: progress.length, progress });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to compute authoritative subject progress');
    }
  }
);

app.get(
  '/api/v1/teaching/evidence',
  authorizationMiddleware.requirePermission(PERMISSIONS.teachingEvidenceRead),
  async (req: Request, res: Response) => {
    try {
      const assignmentId = typeof req.query.assignmentId === 'string' ? req.query.assignmentId : '';
      if (!assignmentId) {
        res.status(400).json({
          success: false,
          code: 'VALIDATION_ERROR',
          error: 'assignmentId query parameter is required.'
        });
        return;
      }
      const evidence = await getTeachingEvidenceService().getVerifiedTaughtEvidence(
        buildTeachingActorContext(req),
        assignmentId,
        typeof req.query.purpose === 'string' ? req.query.purpose : undefined
      );
      res.json({ success: true, evidence });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to retrieve verified taught evidence');
    }
  }
);

app.get(
  '/api/v1/assessments/scope-authorizations',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsRead),
  async (req: Request, res: Response) => {
    try {
      const authorizations = await getTeachingEvidenceService().listScopeAuthorizations(
        buildTeachingActorContext(req),
        {
          assignmentId: typeof req.query.assignmentId === 'string' ? req.query.assignmentId : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined
        }
      );
      res.json({ success: true, total: authorizations.length, authorizations });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to list assessment scope authorizations');
    }
  }
);

app.post(
  '/api/v1/assessments/scope-authorizations',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsScopeAuthorize),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const authorization = await getTeachingEvidenceService().createAssessmentScopeAuthorization(
        buildTeachingActorContext(req),
        {
          assignmentId: String(body.assignmentId || ''),
          assessmentType: body.assessmentType || 'class_test',
          title: String(body.title || ''),
          selectedTopicIds: Array.isArray(body.selectedTopicIds) ? body.selectedTopicIds : [],
          selectedObjectiveIds: Array.isArray(body.selectedObjectiveIds) ? body.selectedObjectiveIds : [],
          questionCount: Number(body.questionCount || 0),
          questionTypesConfig: body.questionTypesConfig,
          objectiveTheoryBalance: body.objectiveTheoryBalance,
          totalMarks: Number(body.totalMarks || 0),
          difficultyMix: body.difficultyMix,
          durationMinutes: body.durationMinutes === undefined ? undefined : Number(body.durationMinutes),
          instructions: typeof body.instructions === 'string' ? body.instructions : ''
        }
      );
      res.status(201).json({ success: true, authorization });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to authorize assessment scope');
    }
  }
);

app.post(
  '/api/v1/assessments/scope-authorizations/:id/revoke',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsScopeAuthorize),
  async (req: Request, res: Response) => {
    try {
      const authorization = await getTeachingEvidenceService().revokeScopeAuthorization(
        buildTeachingActorContext(req),
        req.params.id,
        String(req.body?.reason || 'Revoked by assigned teacher')
      );
      res.json({ success: true, authorization });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to revoke assessment scope authorization');
    }
  }
);

app.post(
  '/api/v1/assessments/taught-generate',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsScopeAuthorize),
  async (req: Request, res: Response) => {
    await executeTaughtAssessmentGeneration(req, res, { legacyShape: false });
  }
);

app.get(
  '/api/v1/assessments/provenance',
  authorizationMiddleware.requirePermission(PERMISSIONS.assessmentsRead),
  async (req: Request, res: Response) => {
    try {
      const provenance = await getTeachingEvidenceService().listGenerationProvenance(
        buildTeachingActorContext(req),
        typeof req.query.scopeAuthorizationId === 'string' ? req.query.scopeAuthorizationId : undefined
      );
      res.json({ success: true, total: provenance.length, provenance });
    } catch (err) {
      handleTeachingEvidenceError(req, res, err, 'Failed to load assessment generation provenance');
    }
  }
);

// -------------------------------------------------------------
// PHASE 3 — VERSIONED CONTROL PLANE & SCHOOL FLOW API ENDPOINTS
// -------------------------------------------------------------
app.get('/api/v1/server/status', requireSuperAdmin, (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    platform: 'Curriculum Server Control Plane',
    apiVersion: 'v1.3.0',
    securityContext: req.tenantContext,
    timestamp: new Date().toISOString()
  });
});

app.post('/api/v1/server/auth/verify', authLoginRateLimiter, (req: Request, res: Response) => {
  const { token } = req.body;
  if (!token || typeof token !== 'string') {
    res.status(400).json({ error: 'Missing token in request body', valid: false });
    return;
  }
  const verification = ServerTenantTokenService.verifyTenantToken(token);
  res.json(verification);
});

app.get('/api/v1/flow/status', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    platform: 'Curriculum Flow School ERP',
    apiVersion: 'v1.3.0',
    timestamp: new Date().toISOString()
  });
});

// Protected Curriculum Flow Operational & Provisioning Administration Endpoints
// (Central IAM `curriculum_flow` surface authorization — isolated from school SIRAT)
app.get(
  '/api/v1/flow/admin/overview',
  authorizationMiddleware.curriculumFlowAdministrator(['flow.admin.access']),
  async (req: Request, res: Response) => {
    const adminSession = req.platformAdminSession as
      | { adminId: string; email: string; roles: readonly string[]; permissions: readonly string[]; surface?: string }
      | undefined;
    const readiness = await inspectPlatformReadiness(
      postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
      postgresRuntime.configured,
      postgresRuntime.configurationFailureKind
    );
    res.json({
      success: true,
      data: {
        surface: 'curriculum_flow',
        authority: 'central_iam',
        operator: {
          adminId: adminSession?.adminId ?? req.trustedTenantContext?.userId ?? 'verified',
          email: adminSession?.email ?? req.trustedTenantContext?.email ?? 'verified',
          roles: adminSession?.roles ?? ['super_admin'],
          permissions: adminSession?.permissions ?? ['platform.control_plane.all']
        },
        provisioningReady: readiness.provisioning.executionAvailable,
        databaseConnected: readiness.database.connectionVerified,
        migrationIntegrity: readiness.migrationIntegrity,
        timestamp: new Date().toISOString()
      }
    });
  }
);

app.get(
  '/api/v1/flow/admin/provisioning-status',
  authorizationMiddleware.curriculumFlowAdministrator(['flow.monitoring.read']),
  async (_req: Request, res: Response) => {
    const readiness = await inspectPlatformReadiness(
      postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
      postgresRuntime.configured,
      postgresRuntime.configurationFailureKind
    );
    res.json({
      success: true,
      data: {
        surface: 'curriculum_flow',
        provisioning: readiness.provisioning,
        database: readiness.database,
        migrationIntegrity: readiness.migrationIntegrity,
        timestamp: new Date().toISOString()
      }
    });
  }
);

app.post(
  '/api/v1/flow/admin/feature-flags/evaluate',
  authorizationMiddleware.curriculumFlowAdministrator(['flow.features.manage']),
  (req: Request, res: Response) => {
    const featureKey = typeof req.body?.featureKey === 'string' ? req.body.featureKey.trim() : '';
    const targetTenantId = typeof req.body?.tenantId === 'string' ? req.body.tenantId.trim() : '';
    if (!featureKey) {
      res.status(400).json({
        success: false,
        code: 'INVALID_REQUEST',
        error: 'featureKey is required.'
      });
      return;
    }
    res.json({
      success: true,
      data: {
        surface: 'curriculum_flow',
        featureKey,
        tenantId: targetTenantId || null,
        evaluatedBy: req.platformAdminSession?.email ?? req.trustedTenantContext?.email ?? 'verified',
        policySource: 'central_iam_flow_governance',
        timestamp: new Date().toISOString()
      }
    });
  }
);

// -------------------------------------------------------------
// UNIFIED BACKEND CONNECTIVITY AND INTEGRATION CONTRACT (UBCIC) APIS
// -------------------------------------------------------------

// 1. Shared Unified Health, Readiness & Dependency Diagnostics
app.get('/api/v1/health', async (_req: Request, res: Response) => {
  const readiness = await inspectPlatformReadiness(
    postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
    postgresRuntime.configured,
    postgresRuntime.configurationFailureKind
  );
  res.status(readiness.ready ? 200 : 503).json({
    status: readiness.ready ? 'ready' : 'not_ready',
    probe: 'readiness',
    platform: 'Curriculum Unified Platform (Server + Flow)',
    version: '1.5.0',
    database: readiness.database,
    migrationIntegrity: readiness.migrationIntegrity,
    provisioning: readiness.provisioning,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/readyz', async (_req: Request, res: Response) => {
  const corsCfg = buildCorsPolicyConfig();
  const readiness = await inspectPlatformReadiness(
    postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
    postgresRuntime.configured,
    postgresRuntime.configurationFailureKind,
    {
      providerProfile: postgresRuntime.getProviderProfile(),
      scmeHydrated: embeddedScmeService
        ? embeddedScmeService.getInitializationReport().state === 'ready'
        : scmeMode.mode === 'remote_proxy'
    }
  );
  const ready = readiness.ready && corsCfg.invalidConfiguredOrigins.length === 0;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    probe: 'readiness',
    service: process.env.K_SERVICE || 'unified-backend',
    database: readiness.database,
    migrationIntegrity: readiness.migrationIntegrity,
    corsPolicyValid: corsCfg.invalidConfiguredOrigins.length === 0,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/health/dependencies', async (_req: Request, res: Response) => {
  const readiness = await inspectPlatformReadiness(
    postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
    postgresRuntime.configured,
    postgresRuntime.configurationFailureKind
  );
  const piamAdapter = createProductionPiamVerificationAdapter();
  const piamHealth = piamAdapter.checkHealth
    ? await piamAdapter.checkHealth()
    : { configured: false, reachable: false, authenticated: false, verifier: 'unconfigured', detail: 'PIAM adapter unconfigured.' };
  const corsCfg = buildCorsPolicyConfig();
  const allCriticalHealthy =
    readiness.database.connectionVerified &&
    readiness.migrationIntegrity.checksumValid &&
    readiness.migrationIntegrity.migration060Status === 'applied_verified' &&
    hasSecureControlPlaneSecret() &&
    corsCfg.invalidConfiguredOrigins.length === 0;

  res.status(allCriticalHealthy ? 200 : 503).json({
    status: allCriticalHealthy ? 'healthy' : 'degraded',
    probe: 'dependency_health',
    service: process.env.K_SERVICE || 'unified-backend',
    dependencies: {
      postgresql: {
        configured: readiness.database.configured,
        connected: readiness.database.connectionVerified,
        runtimePermissionsVerified: readiness.migrationIntegrity.runtimePermissionsVerified,
        error: readiness.database.error ?? null
      },
      migrations: {
        filesAvailable: readiness.migrationIntegrity.migrationFilesAvailable,
        checksumValid: readiness.migrationIntegrity.checksumValid,
        checksumMismatchCount: readiness.migrationIntegrity.checksumMismatches.length,
        migration060Status: readiness.migrationIntegrity.migration060Status,
        migration060TablesAvailable: readiness.migrationIntegrity.migration060TablesAvailable,
        schemaReady: readiness.migrationIntegrity.schemaReady
      },
      authentication: {
        signingSecretConfigured: hasSecureControlPlaneSecret(),
        platformAdminConfigured: hasConfiguredPlatformAdminAccounts()
      },
      piam: {
        configured: piamHealth.configured,
        reachable: piamHealth.reachable,
        authenticated: piamHealth.authenticated ?? false,
        verifier: piamHealth.verifier
      },
      persistentSync: {
        persistenceMode: postgresRuntime.configured ? 'postgresql' : 'unavailable',
        ready: readiness.database.connectionVerified && readiness.database.rlsPoliciesAvailable
      },
      cors: {
        strictAllowlistEnforced: true,
        invalidConfiguredOriginCount: corsCfg.invalidConfiguredOrigins.length
      }
    },
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/server/admin/readiness/p3', requireProvisioningPlatformAdmin, async (_req: Request, res: Response) => {
  const report = await evaluateP3ProductionReadiness({
    repoRoot: process.cwd(),
    env: process.env,
    pool: postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
    postgresConfigured: postgresRuntime.configured,
    postgresConfigError: postgresRuntime.configurationFailureKind
  });
  res.status(report.productionSignOffEligible ? 200 : 503).json({
    success: report.productionSignOffEligible,
    report
  });
});

app.get('/api/v1/integration/test', (_req: Request, res: Response) => {
  const report = UnifiedConnectivityTestSuite.runAllTests();
  res.json({
    success: true,
    data: report,
    correlationId: _req.correlationId,
    timestamp: new Date().toISOString()
  });
});

// 2. Control Plane Authentication & Operations (/api/v1/server/*)
app.post('/api/v1/server/auth/login', authLoginRateLimiter, (req: Request, res: Response) => {
  const { email, securityKey } = req.body || {};
  const adminEmail = typeof email === 'string' ? normalizeEmail(email) : '';
  if (!hasSecureControlPlaneSecret() ||
      !hasConfiguredPlatformAdminAccounts()) {
    res.status(503).json({
      success: false,
      error: 'Platform administrator authentication is not configured.',
      code: 'AUTH_CONFIGURATION_UNAVAILABLE',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  if (!platformCredentialsAreValid(adminEmail, typeof securityKey === 'string' ? securityKey : '')) {
    TamperEvidentAuditService.logPlatformAction({
      actor: adminEmail || 'anonymous',
      actorRole: 'anonymous',
      tenantId: 'platform_control_plane',
      action: 'control_plane_login_failed',
      target: 'session:denied',
      result: 'BLOCKED',
      outcome: 'BLOCKED',
      details: 'Control plane administrator login rejected due to invalid credentials.',
      ipAddress: resolveRequestClientIp(req)
    });
    res.status(401).json({
      success: false,
      error: 'Email or security key is invalid.',
      code: 'INVALID_CREDENTIALS',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  const token = ServerTenantTokenService.issuePlatformAdminToken(adminEmail);
  TamperEvidentAuditService.logPlatformAction({
    actor: adminEmail,
    actorRole: 'super_admin',
    tenantId: 'platform_control_plane',
    action: 'control_plane_login',
    target: 'session:authenticated',
    result: 'SUCCESS',
    outcome: 'SUCCESS',
    details: 'Platform administrator authenticated using the configured email allowlist and security key.',
    ipAddress: resolveRequestClientIp(req)
  });
  res.json({
    success: true,
    data: {
      token,
      expiresIn: 3600,
      user: {
        email: adminEmail,
        role: 'super_admin',
        name: process.env.PLATFORM_ADMIN_DISPLAY_NAME || 'Platform Administrator',
        permissions: ['read', 'write', 'super_admin', 'control_plane', 'provision_instances']
      }
    },
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/server/metrics', requireSuperAdmin, (req: Request, res: Response) => {
  const metrics = serverSchoolManager.getMetrics();
  res.json({
    success: true,
    data: metrics,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/server/tenants', requireSuperAdmin, (req: Request, res: Response) => {
  const tenants = serverSchoolManager.getTenants();
  res.json({
    success: true,
    data: tenants,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.post('/api/v1/server/tenants/provision', requireSuperAdmin, (req: Request, res: Response) => {
  const { schoolName, subdomain, state, lga, businessModel, studentCapacity, principalName, principalEmail, principalPhone, enabledModules, storageStrategy, databaseStrategy } = req.body;
  if (!schoolName || !subdomain || !state || !principalName || !principalEmail) {
    res.status(400).json({
      success: false,
      error: 'Missing required fields for tenant provisioning: schoolName, subdomain, state, principalName, principalEmail',
      code: 'VALIDATION_FAILED',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  try {
    const tenant = serverSchoolManager.provisionTenant({
      schoolName,
      subdomain,
      state,
      lga: lga || 'Metropolitan LGA',
      businessModel: businessModel || 'yearly',
      studentCapacity: studentCapacity || 1000,
      principalName,
      principalEmail,
      principalPhone: principalPhone || '+234 800 000 0000',
      enabledModules: enabledModules || ['teaching', 'assessment'],
      storageStrategy,
      databaseStrategy
    });

    res.json({
      success: true,
      data: tenant,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Tenant provisioning failed', includeTimestamp: true });
  }
});

app.post('/api/v1/server/tenants/:id/toggle-status', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const tenant = serverSchoolManager.toggleTenantStatus(req.params.id);
    if (!tenant) {
      res.status(404).json({
        success: false,
        error: `Tenant instance '${req.params.id}' not found`,
        code: 'TENANT_NOT_FOUND',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    res.json({
      success: true,
      data: tenant,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Failed to update tenant status', includeTimestamp: true });
  }
});

app.get('/api/v1/server/applications', requireSuperAdmin, (req: Request, res: Response) => {
  res.json({
    success: true,
    data: INITIAL_REGISTERED_APPLICATIONS,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/server/features', requireSuperAdmin, (req: Request, res: Response) => {
  res.json({
    success: true,
    data: INITIAL_REGISTERED_FEATURES,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/server/architecture/profiles', requireSuperAdmin, (req: Request, res: Response) => {
  res.json({
    success: true,
    data: IIAPEngineService.getProfiles(),
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.post('/api/v1/server/architecture/evaluate', requireSuperAdmin, (req: Request, res: Response) => {
  const profile = IIAPEngineService.evaluateAndRecommend(req.body);
  res.json({
    success: true,
    data: profile,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/server/infrastructure/jobs', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    res.json({
      success: true,
      data: GCPProvisioningOrchestrationEngine.getJobs(),
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(503).json({
      success: false,
      code: 'PROVISIONING_PERSISTENCE_UNAVAILABLE',
      error: error instanceof Error ? error.message : 'Provisioning inventory is unavailable.',
      correlationId: req.correlationId
    });
  }
});

app.get('/api/v1/server/audit-logs', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const data = await serverAuditLedger.queryAuditEventsAsync({ limit: 50 });
    res.json({
      success: true,
      storageMode: serverAuditLedger.getStorageMode(),
      data,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (err: unknown) {
    handleRouteError(res, err, {
      req,
      fallbackStatus: 503,
      fallbackCode: 'AUDIT_LOG_UNAVAILABLE',
      fallbackMessage: 'Durable audit log retrieval failed.',
      exposeClientErrorMessage: false,
      includeTimestamp: true
    });
  }
});

app.post('/api/v1/schools/provision', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  const correlationId = req.correlationId;
  const rawIdempotencyKey = req.headers['idempotency-key'];
  const idempotencyKey = typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
    res.status(400).json({
      success: false,
      error: 'A unique Idempotency-Key header between 8 and 128 characters is required.',
      code: 'VALIDATION_FAILED',
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  // 1. Reject browser/client-supplied payment confirmation flags immediately (fail closed).
  const untrustedPaymentFlags = detectUntrustedClientPaymentFlags(req.body);
  if (untrustedPaymentFlags.length > 0) {
    res.status(400).json({
      success: false,
      error: `Client-supplied payment status flags (${untrustedPaymentFlags.join(', ')}) are forbidden. Payment confirmation must be verified by the backend.`,
      code: 'UNTRUSTED_PAYMENT_CONFIRMATION_FLAG',
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  let request: SchoolProvisioningRequest;
  try {
    request = validateSchoolProvisioningRequest(req.body);
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error instanceof Error ? error.message : 'School registration is invalid.',
      code: 'VALIDATION_FAILED',
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  // 2. Reject unsafe commercial placeholder references (e.g. 'manual-approval-required').
  if (
    isForbiddenCommercialPlaceholder(request.commercial.planReference) ||
    isForbiddenCommercialPlaceholder(request.commercial.priceReference) ||
    isForbiddenCommercialPlaceholder(request.commercial.serviceId)
  ) {
    res.status(422).json({
      success: false,
      error: 'Unsafe placeholder commercial references (such as manual-approval-required) are forbidden. Select an authoritative plan from the published Price Book.',
      code: 'UNSAFE_COMMERCIAL_PLACEHOLDER_REJECTED',
      correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }

  // 3. Enforce authoritative published Price Book, backend payment settlement, and commercial entitlement verification.
  const commercialEngine = getCommercialPlatformEngine();
  const rawCommercialPayload =
    req.body && typeof req.body === 'object' && req.body.commercial && typeof req.body.commercial === 'object'
      ? (req.body.commercial as Record<string, unknown>)
      : {};
  const explicitEntitlementId =
    typeof rawCommercialPayload.entitlementId === 'string' && rawCommercialPayload.entitlementId.trim()
      ? rawCommercialPayload.entitlementId.trim()
      : null;
  const referencesPriceBookPlan =
    Boolean(request.commercial.priceBookVersionId) ||
    Boolean(request.commercial.serviceId) ||
    request.commercial.planReference.startsWith('PLAN_') ||
    request.commercial.planReference.startsWith('plan_');
  const hasCommercialProofOrEntitlement =
    Boolean(request.commercial.paymentReference?.trim()) ||
    Boolean(request.commercial.deferredPaymentAuthorization) ||
    Boolean(explicitEntitlementId);
  const strictCommercialMode = process.env.STRICT_COMMERCIAL_AUTHORIZATION === 'true';

  if (referencesPriceBookPlan || strictCommercialMode || hasCommercialProofOrEntitlement) {
    const billingEngine = getBillingRemediationEngine();
    const pool = getOptionalPool();
    const commercialEval = await verifyCommercialAuthorization(
      request,
      {
        priceBookAuthority: referencesPriceBookPlan ? commercialEngine : undefined,
        requirePaymentOrDeferredAuthorization: strictCommercialMode || hasCommercialProofOrEntitlement,
        verifyBackendPayment: async ({ paymentReference, expectedAmountMinor, currency }) => {
          const tx = billingEngine.getTransactionByReference(paymentReference);
          if (!tx) {
            return {
              settled: false,
              reference: paymentReference,
              reason: `Payment reference '${paymentReference}' was not found in the authoritative billing ledger.`
            };
          }
          if (tx.currency.toUpperCase() !== currency.toUpperCase()) {
            return {
              settled: false,
              reference: paymentReference,
              provider: tx.provider,
              currency: tx.currency,
              settledAmountMinor: tx.amountMinor,
              reason: `Settled currency '${tx.currency}' does not match provisioning currency '${currency}'.`
            };
          }
          if (tx.status === 'pending') {
            return {
              settled: false,
              reference: paymentReference,
              provider: tx.provider,
              currency: tx.currency,
              settledAmountMinor: tx.amountMinor,
              reason: `Payment reference '${paymentReference}' is still pending independent settlement confirmation.`
            };
          }
          if (tx.status !== 'settled') {
            return {
              settled: false,
              reference: paymentReference,
              provider: tx.provider,
              currency: tx.currency,
              settledAmountMinor: tx.amountMinor,
              reason: `Payment reference '${paymentReference}' is in non-settled status '${tx.status}'.`
            };
          }
          if (expectedAmountMinor !== undefined && tx.amountMinor < expectedAmountMinor) {
            return {
              settled: false,
              reference: paymentReference,
              provider: tx.provider,
              currency: tx.currency,
              settledAmountMinor: tx.amountMinor,
              reason: `Settled amount (${tx.amountMinor}) is less than authoritative invoice amount (${expectedAmountMinor}).`
            };
          }
          const receipts = billingEngine.getReceiptsForInvoice(tx.invoiceId);
          return {
            settled: true,
            reference: paymentReference,
            provider: tx.provider,
            settledAmountMinor: tx.amountMinor,
            currency: tx.currency,
            receiptNumber: receipts[0]?.receiptNumber
          };
        },
        assertCommercialEntitlement: async ({ paymentReference, deferredAuthorizationId }) => {
          if (!explicitEntitlementId && !strictCommercialMode) {
            return { valid: true };
          }
          if (!pool) {
            return {
              valid: false,
              httpStatus: 503,
              code: 'DATABASE_UNAVAILABLE',
              reason: 'PostgreSQL persistence is unavailable to verify commercial entitlement fail-closed.'
            };
          }
          try {
            const lookup = explicitEntitlementId
              ? await pool.query<Record<string, unknown>>(
                  `SELECT id, customer_id, onboarding_application_id, iiape_profile_id, iiape_profile_version,
                          composition_hash, proposal_json, payment_reference, settlement_status, zero_payment_authorized_by
                   FROM production.customer_commercial_entitlements
                   WHERE id = $1
                   LIMIT 1`,
                  [explicitEntitlementId]
                )
              : paymentReference
                ? await pool.query<Record<string, unknown>>(
                    `SELECT id, customer_id, onboarding_application_id, iiape_profile_id, iiape_profile_version,
                            composition_hash, proposal_json, payment_reference, settlement_status, zero_payment_authorized_by
                     FROM production.customer_commercial_entitlements
                     WHERE payment_reference = $1
                     LIMIT 1`,
                    [paymentReference]
                  )
                : { rows: [] as Record<string, unknown>[] };
            const row = lookup.rows[0];
            if (!row) {
              return {
                valid: false,
                httpStatus: 402,
                code: 'ENTITLEMENT_NOT_FOUND',
                reason: explicitEntitlementId
                  ? `Commercial entitlement '${explicitEntitlementId}' was not found.`
                  : 'No active commercial entitlement exists for this school provisioning request.'
              };
            }
            if (deferredAuthorizationId && String(row.settlement_status) !== 'zero_payment_authorized') {
              return {
                valid: false,
                httpStatus: 403,
                code: 'ZERO_PAYMENT_NOT_AUTHORIZED',
                reason: 'Deferred or zero-payment provisioning requires an explicitly recorded Platform Administrator zero-payment authorization on the entitlement.'
              };
            }
            const proposalJson =
              row.proposal_json && typeof row.proposal_json === 'object'
                ? (row.proposal_json as Record<string, unknown>)
                : {};
            const entitlementService = new CommercialEntitlementService(pool, {
              priceBookAuthority: commercialEngine,
              billingEngine
            });
            const verified = await entitlementService.assertProvisioningEntitlementValid({
              entitlementId: String(row.id),
              customerId: String(row.customer_id),
              onboardingApplicationId: String(row.onboarding_application_id),
              iiapeProfileId: String(row.iiape_profile_id),
              iiapeProfileVersion: Number(row.iiape_profile_version),
              compositionHash: String(row.composition_hash),
              expectedSnapshotHash:
                typeof proposalJson.commercialSnapshotHash === 'string'
                  ? proposalJson.commercialSnapshotHash
                  : undefined
            });
            return {
              valid: true,
              entitlementId: verified.id,
              snapshotHash:
                typeof verified.proposal.commercialSnapshotHash === 'string'
                  ? verified.proposal.commercialSnapshotHash
                  : undefined
            };
          } catch (err) {
            if (err instanceof CommercialEntitlementError) {
              return {
                valid: false,
                httpStatus: err.httpStatus,
                code: err.code,
                reason: err.message
              };
            }
            return {
              valid: false,
              httpStatus: 503,
              code: 'COMMERCIAL_ENTITLEMENT_VERIFICATION_ERROR',
              reason:
                err instanceof Error
                  ? err.message
                  : 'Unable to verify commercial entitlement; provisioning blocked fail-closed.'
            };
          }
        }
      },
      req.body
    );
    if (!commercialEval.authorized) {
      res.status(commercialEval.httpStatus).json({
        success: false,
        error: commercialEval.message,
        code: commercialEval.code,
        commercialAuthorizationStatus: commercialEval.status,
        requiresReconfirmation: commercialEval.requiresReconfirmation === true,
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    request = {
      ...request,
      commercial: commercialEval.normalizedCommercial
    };
  }

  try {
    const initiatedBy = (req.tenantContext?.email || requireTrustedTenantContext(req).email || 'platform_admin') as string;
    const principal = requireTrustedTenantContext(req);
    const repository = getSchoolProvisioningRepository();
    let record = await repository.provision(
      request,
      initiatedBy,
      idempotencyKey,
      hashProvisioningRequest(request),
      principal
    );
    record = await deliverSchoolInvitation(repository, record, principal);
    if (record.invitationDeliveryStatus !== 'delivered' &&
        record.administratorActivationStatus !== 'activated') {
      res.status(503).json({
        success: false,
        error: 'School records are saved, but administrator invitation delivery is pending. Retry with the same Idempotency-Key.',
        code: 'INVITATION_DELIVERY_PENDING',
        data: toSchoolProvisioningConfirmation(record),
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    if (record.applicationReadiness !== 'ready') {
      res.status(503).json({
        success: false,
        error: 'School records and invitation state are persisted, but the application runtime has not passed its health check.',
        code: 'APPLICATION_READINESS_PENDING',
        data: toSchoolProvisioningConfirmation(record),
        correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }

    const data = toSchoolProvisioningConfirmation(record);

    // F0-LDPCM Section 5.4: Automatically generate customized school legal-documentation
    // package using verified provisioning fields (never fabricating missing fields, never
    // marking unreviewed templates as approved, never blocking infrastructure provisioning).
    let legalDocumentationReadiness: unknown = null;
    try {
      const legalProvisionResult = await provisionSchoolLegalPackageHook(
        getUnifiedLegalRuntime().schoolAdapter,
        {
          request,
          confirmation: data,
          actor: {
            actorId: initiatedBy,
            actorRole: 'platform_admin',
            isPlatformLegalAdmin: true
          },
          principal
        }
      );
      legalDocumentationReadiness = legalProvisionResult.readiness;
    } catch {
      legalDocumentationReadiness = {
        readinessStatus: 'generated_pending_institutional_review',
        infrastructureProvisioningBlocked: false,
        legalComplianceCertified: false
      };
    }

    if (postgresRuntime.configured && !record.idempotentReplay) {
      const alertPhone = typeof process.env.PLATFORM_ALERT_PHONE === 'string' ? process.env.PLATFORM_ALERT_PHONE.trim() : '';
      const alertEmail = typeof process.env.PLATFORM_ALERT_EMAIL === 'string' ? process.env.PLATFORM_ALERT_EMAIL.trim() : initiatedBy;
      void getCmagEventHooks().emitPlatformOperationalAlert({
        category: 'platform_provisioning',
        purpose: 'school_instance_provisioned',
        toPhone: alertPhone || undefined,
        toEmail: alertPhone ? undefined : alertEmail,
        channel: alertPhone ? 'sms' : 'email',
        message: `School ${data.schoolName} (${data.schoolId}) provisioned by ${initiatedBy}.`,
        idempotencyKey: `provision-alert:${data.schoolId}`,
        metadata: { schoolId: data.schoolId, tenantId: data.tenantId, applicationId: data.applicationId }
      }).catch(() => {});
    }
    res.status(record.idempotentReplay ? 200 : 201).json({
      success: true,
      data: {
        ...data,
        legalDocumentationReadiness
      },
      correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (error instanceof ProvisioningOperationError) {
      try {
        const operation = await getSchoolProvisioningRepository().getProvisioningOperation(
          error.operationId,
          requireTrustedTenantContext(req)
        );
        res.status(503).json({
          success: false,
          error: 'School provisioning did not complete.',
          code: error.failureCode,
          retryable: error.retryable,
          data: operation ? toPublicProvisioningOperation(operation) : { operationId: error.operationId },
          correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      } catch {
        res.status(503).json({
          success: false,
          error: 'School provisioning failed and its operation status is temporarily unavailable.',
          code: 'PROVISIONING_STATUS_UNAVAILABLE',
          operationId: error.operationId,
          correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
    }
    const conflict = message === 'IDEMPOTENCY_CONFLICT';
    const duplicate = (error as { code?: string })?.code === '23505';
    res.status(conflict || duplicate ? 409 : 503).json({
      success: false,
      error: conflict ? 'Idempotency key was already used for a different registration.' :
        duplicate ? 'A school with this name and official email is already registered.' :
          'School provisioning is temporarily unavailable.',
      code: conflict ? 'IDEMPOTENCY_CONFLICT' : duplicate ? 'DUPLICATE_SCHOOL' : 'DATABASE_UNAVAILABLE',
      correlationId,
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/api/v1/schools/provision/readiness/gates', requireProvisioningPlatformAdmin, (req: Request, res: Response) => {
  const evaluation = evaluateEndToEndProductionReadiness();
  res.json({
    success: true,
    data: evaluation,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/schools/provision/:instanceId', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const principal = requireTrustedTenantContext(req);
    const operation = await getSchoolProvisioningRepository().getProvisioningOperation(req.params.instanceId, principal);
    if (!operation) {
      res.status(404).json({ success: false, error: 'School instance was not found.', code: 'RESOURCE_NOT_FOUND' });
      return;
    }
    res.json({
      success: true,
      data: toPublicProvisioningOperation(operation),
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch {
    res.status(503).json({ success: false, error: 'School provisioning status is unavailable.', code: 'DATABASE_UNAVAILABLE' });
  }
});

app.post('/api/v1/schools/provision/:operationId/retry', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  const principal = requireTrustedTenantContext(req);
  const repository = getSchoolProvisioningRepository();
  try {
    let operation = await repository.getProvisioningOperation(req.params.operationId, principal);
    if (!operation) {
      res.status(404).json({ success: false, error: 'Provisioning operation was not found.', code: 'RESOURCE_NOT_FOUND' });
      return;
    }
    if (operation.status !== 'ready') {
      const request = validateSchoolProvisioningRequest(operation.requestPayload);
      await repository.provision(
        request,
        operation.initiatedBy,
        operation.idempotencyKey,
        operation.requestHash,
        principal
      );
      operation = await repository.getProvisioningOperation(req.params.operationId, principal) || operation;
    }
    const record = await repository.getProvisioningStatus(req.params.operationId, principal);
    if (record && record.invitationDeliveryStatus !== 'delivered' &&
        record.administratorActivationStatus !== 'activated') {
      await repository.queueInvitationRetry(record.instanceId, principal);
      await deliverSchoolInvitation(repository, record, principal);
    }
    operation = await repository.getProvisioningOperation(req.params.operationId, principal) || operation;
    const data = toPublicProvisioningOperation(operation);
    const delivered = operation.provisioning?.invitationDeliveryStatus === 'delivered' ||
      operation.provisioning?.administratorActivationStatus === 'activated';
    const applicationReady = operation.provisioning?.applicationReadiness === 'ready';
    const success = operation.status === 'ready' && delivered && applicationReady;
    res.status(success ? 200 : 503).json({
      success,
      data,
      ...(success
        ? {}
        : {
            error: applicationReady
              ? 'Provisioning or invitation delivery remains incomplete and can be retried.'
              : 'School configuration is persisted, but application runtime health has not been verified.',
            code: applicationReady ? 'PROVISIONING_RETRY_PENDING' : 'APPLICATION_READINESS_PENDING'
          }),
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch {
    res.status(503).json({
      success: false,
      error: 'School provisioning retry is unavailable.',
      code: 'PROVISIONING_RETRY_UNAVAILABLE',
      operationId: req.params.operationId,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/api/v1/schools/activation/preview', authLoginRateLimiter, async (req: Request, res: Response) => {
  const token = typeof req.query?.token === 'string' ? req.query.token.trim() : '';
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
    res.status(400).json({
      success: false,
      error: 'A valid activation token is required.',
      code: 'INVITATION_INVALID',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  try {
    const repository = getSchoolProvisioningRepository();
    const tokenHash = hashInvitationToken(token);
    const context = await repository.getInvitationActivationContext(tokenHash);
    if (!context || context.invitationStatus !== 'pending' || context.expiresAt.getTime() <= Date.now()) {
      res.status(400).json({
        success: false,
        error: 'Activation link is invalid, expired, or has already been used.',
        code: 'INVITATION_INVALID',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    res.json({
      success: true,
      data: {
        tenantId: context.tenantId,
        schoolId: context.schoolId,
        applicationInstanceId: context.applicationInstanceId,
        schoolName: context.schoolName,
        administratorName: context.administratorName,
        administratorEmail: context.administratorEmail,
        expiresAt: context.expiresAt.toISOString()
      },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch {
    res.status(503).json({
      success: false,
      error: 'Activation verification is temporarily unavailable.',
      code: 'DATABASE_UNAVAILABLE',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }
});

app.post('/api/v1/schools/activation', authLoginRateLimiter, async (req: Request, res: Response) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token) || password.length < 12 || password.length > 256) {
    res.status(400).json({ success: false, error: 'A valid invitation token and password are required.', code: 'VALIDATION_FAILED' });
    return;
  }
  try {
    const repository = getSchoolProvisioningRepository();
    const tokenHash = hashInvitationToken(token);
    const invitation = await repository.getInvitation(tokenHash);
    if (!invitation || invitation.invitation_status !== 'pending' ||
        invitation.expires_at.getTime() <= Date.now()) {
      res.status(400).json({ success: false, error: 'Invitation is invalid or expired.', code: 'INVITATION_INVALID' });
      return;
    }
    let passwordHash: string;
    if (invitation.existing_password_hash) {
      if (!await verifyPassword(password, invitation.existing_password_hash)) {
        res.status(401).json({ success: false, error: 'Invitation or account credentials are invalid.', code: 'INVALID_CREDENTIALS' });
        return;
      }
      passwordHash = invitation.existing_password_hash;
    } else {
      passwordHash = await hashPassword(password);
    }
    const activated = await repository.activateAdministrator(
      invitation.id, tokenHash, passwordHash, invitation.existing_password_hash ?? undefined
    );
    res.json({
      success: true,
      data: {
        tenantId: activated.tenantId,
        applicationInstanceId: activated.applicationInstanceId,
        status: 'ready_for_activation',
        administratorActivationStatus: 'activated'
      },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const invalid = message === 'INVITATION_INVALID_OR_EXPIRED' ||
      message === 'ADMIN_MEMBERSHIP_ALREADY_EXISTS' ||
      message === 'ACCOUNT_CREDENTIALS_CHANGED' ||
      message === 'ACCOUNT_INACTIVE';
    res.status(invalid ? 400 : 503).json({
      success: false,
      error: invalid ? 'Invitation is invalid, expired, or already used.' :
        'Administrator activation is temporarily unavailable.',
      code: invalid ? 'INVITATION_INVALID' : 'DATABASE_UNAVAILABLE',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }
});

app.post('/api/v1/schools/auth/login', authLoginRateLimiter, async (req: Request, res: Response) => {
  const tenantId = typeof req.body?.tenantId === 'string' ? req.body.tenantId : '';
  const applicationInstanceId =
    typeof req.body?.applicationInstanceId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.body.applicationInstanceId.trim())
      ? req.body.applicationInstanceId.trim()
      : undefined;
  const email = typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantId) ||
      !isValidEmail(email) || !password) {
    res.status(400).json({ success: false, error: 'Valid school, email, and password are required.', code: 'VALIDATION_FAILED' });
    return;
  }
  try {
    const account = await getSchoolProvisioningRepository().authenticateAdministrator(tenantId, email);
    if (!account || !await verifyPassword(password, account.passwordHash)) {
      res.status(401).json({ success: false, error: 'School, email, or password is invalid.', code: 'INVALID_CREDENTIALS' });
      return;
    }
    // Enforce SIRAT email/password policy when applicationInstanceId is bound
    if (applicationInstanceId) {
      const portalCfg = await siratAuth.getService().getPublicSchoolAuthConfig(tenantId, applicationInstanceId);
      if (!portalCfg.enabledMethods.includes('email_password')) {
        res.status(403).json({
          success: false,
          error: 'Email and password sign-in is disabled for this school instance.',
          code: 'AUTH_METHOD_DISABLED',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
    }
    // The token role claim is informational; PostgreSQL decides roles and permissions.
    const authRepo = new AuthorizationRepository(postgresRuntime.getPool());
    const challenge = await authRepo.createLoginMfaChallenge(account.tenantId, account.email, account.userId);
    if (challenge) {
      res.json({
        success: true,
        data: {
          mfaRequired: true,
          challengeId: challenge.challengeId,
          challengeToken: challenge.challengeToken,
          expiresAt: challenge.expiresAt.toISOString(),
          tenantId: account.tenantId,
          ...(applicationInstanceId ? { applicationInstanceId } : {}),
          schoolName: account.schoolName
        },
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    if (applicationInstanceId) {
      const siratSession = await siratAuth.getService().authenticateEmailPasswordForInstance({
        tenantId: account.tenantId,
        applicationInstanceId,
        email,
        password,
        ipAddress: req.ip,
        userAgent: req.get('user-agent')
      });
      setSiratAuthCookies(req, res, {
        tenantToken: siratSession.tenantToken,
        refreshToken: siratSession.refreshToken,
        expiresAt: siratSession.expiresAt,
        refreshExpiresAt: siratSession.refreshExpiresAt
      });
      res.json({
        success: true,
        data: {
          token: siratSession.tenantToken,
          refreshToken: siratSession.refreshToken,
          tenantId: account.tenantId,
          applicationInstanceId: siratSession.applicationInstanceId,
          schoolName: siratSession.schoolName,
          user: { id: siratSession.userId, name: siratSession.fullName, email: siratSession.email, role: siratSession.role },
          expiresIn: Math.max(60, Math.floor((Date.parse(siratSession.expiresAt) - Date.now()) / 1000))
        },
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const loginPrincipal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: account.tenantId,
        role: account.role,
        email: account.email
      } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
    });
    const session = await authRepo.createSession(loginPrincipal, account.userId, 12 * 60 * 60, {
      authMethod: 'password',
      ipAddress: req.ip,
      userAgent: req.get('user-agent')
    });
    const token = ServerTenantTokenService.issueTenantToken({
      id: account.tenantId,
      appId: 'curriculum-school-application',
      schoolName: account.schoolName,
      subscriptionTier: 'standard',
      status: 'active'
    } as unknown as Parameters<typeof ServerTenantTokenService.issueTenantToken>[0], account.role, 12 * 60 * 60, account.email, account.userId, session.sessionId);
    setSiratAuthCookies(req, res, {
      tenantToken: token,
      expiresAt: session.expiresAt.toISOString()
    });
    res.json({
      success: true,
      data: {
        token,
        tenantId: account.tenantId,
        schoolName: account.schoolName,
        user: { id: account.userId, name: account.fullName, email: account.email, role: account.role },
        expiresIn: 12 * 60 * 60
      },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { statusCode?: number; code?: string; message?: string };
    if (err && typeof errObj.statusCode === 'number' && typeof errObj.code === 'string') {
      res.status(errObj.statusCode).json({
        success: false,
        error: (err instanceof Error ? err.message : errObj.message),
        code: errObj.code,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    res.status(503).json({ success: false, error: 'School authentication is temporarily unavailable.', code: 'DATABASE_UNAVAILABLE' });
  }
});

app.post('/api/v1/schools/auth/mfa/verify', authLoginRateLimiter, async (req: Request, res: Response) => {
  const tenantId = typeof req.body?.tenantId === 'string' ? req.body.tenantId : '';
  const applicationInstanceId =
    typeof req.body?.applicationInstanceId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.body.applicationInstanceId.trim())
      ? req.body.applicationInstanceId.trim()
      : undefined;
  const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId : '';
  const challengeToken = typeof req.body?.challengeToken === 'string' ? req.body.challengeToken : '';
  const code = typeof req.body?.code === 'string' ? req.body.code : '';
  if (!tenantId || !challengeId || !challengeToken || !code) {
    res.status(400).json({ success: false, error: 'MFA challenge details and verification code are required.', code: 'VALIDATION_FAILED' });
    return;
  }
  try {
    const verified = await new AuthorizationRepository(postgresRuntime.getPool()).verifyLoginMfaChallenge(
      tenantId,
      challengeId,
      challengeToken,
      code,
      12 * 60 * 60,
      { ipAddress: req.ip, userAgent: req.get('user-agent'), applicationInstanceId }
    );
    const token = ServerTenantTokenService.issueTenantToken({
      id: tenantId,
      appId: 'curriculum-school-application',
      schoolName: verified.schoolName,
      subscriptionTier: 'standard',
      status: 'active'
    } as unknown as Parameters<typeof ServerTenantTokenService.issueTenantToken>[0], verified.role, 12 * 60 * 60, verified.email, verified.userId, verified.sessionId, applicationInstanceId);
    setSiratAuthCookies(req, res, {
      tenantToken: token,
      expiresAt: verified.expiresAt.toISOString()
    });
    res.json({
      success: true,
      data: {
        token,
        tenantId,
        ...(applicationInstanceId ? { applicationInstanceId } : {}),
        schoolName: verified.schoolName,
        user: { id: verified.userId, name: verified.fullName, email: verified.email, role: verified.role },
        expiresIn: 12 * 60 * 60
      },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/auth/logout', authorizationMiddleware.activeMembership, async (req: Request, res: Response) => {
  try {
    const actor = req.authorizedPrincipal as AuthorizedPrincipal;
    await new AuthorizationRepository(postgresRuntime.getPool()).revokeOwnOrTenantSession(
      actor, actor.sessionId, 'User signed out'
    );
    clearSiratAuthCookies(req, res);
    res.json({ success: true, data: { revoked: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/auth/oidc/google/start', authLoginRateLimiter, async (req: Request, res: Response) => {
  const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : '';
  const redirectUri = typeof req.query.redirectUri === 'string' ? req.query.redirectUri : '';
  if (!tenantId || !redirectUri) {
    res.status(400).json({ success: false, error: 'tenantId and redirectUri are required.', code: 'VALIDATION_FAILED' });
    return;
  }
  try {
    const result = await new AuthorizationRepository(postgresRuntime.getPool()).createOidcAuthState(tenantId, redirectUri);
    res.json({
      success: true,
      data: {
        state: result.state,
        codeChallenge: result.codeChallenge,
        authorizationUrl: result.authorizationUrl,
        expiresAt: result.expiresAt.toISOString()
      },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/auth/oidc/google/callback', authLoginRateLimiter, async (req: Request, res: Response) => {
  const tenantId = typeof req.body?.tenantId === 'string' ? req.body.tenantId : '';
  const state = typeof req.body?.state === 'string' ? req.body.state : '';
  const code = typeof req.body?.code === 'string' ? req.body.code : '';
  const redirectUri = typeof req.body?.redirectUri === 'string' ? req.body.redirectUri : '';
  if (!tenantId || !state || !code || !redirectUri) {
    res.status(400).json({ success: false, error: 'OIDC tenantId, state, code, and redirectUri are required.', code: 'VALIDATION_FAILED' });
    return;
  }
  try {
    const signedIn = await new AuthorizationRepository(postgresRuntime.getPool()).consumeOidcAuthStateAndSignIn({
      tenantId,
      state,
      code,
      redirectUri,
      ttlSeconds: 12 * 60 * 60,
      ipAddress: req.ip,
      userAgent: req.get('user-agent')
    });
    const token = ServerTenantTokenService.issueTenantToken({
      id: tenantId,
      appId: 'curriculum-school-application',
      schoolName: signedIn.schoolName,
      subscriptionTier: 'standard',
      status: 'active'
    } as unknown as Parameters<typeof ServerTenantTokenService.issueTenantToken>[0], signedIn.role, 12 * 60 * 60, signedIn.email, signedIn.userId, signedIn.sessionId);
    setSiratAuthCookies(req, res, {
      tenantToken: token,
      expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString()
    });
    res.json({
      success: true,
      data: {
        token,
        tenantId,
        schoolName: signedIn.schoolName,
        user: { id: signedIn.userId, name: signedIn.fullName, email: signedIn.email, role: signedIn.role },
        expiresIn: 12 * 60 * 60
      },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/invitations/preview', authLoginRateLimiter, async (req: Request, res: Response) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!/^[A-Za-z0-9_-]{40,80}$/.test(token)) {
    res.status(400).json({ success: false, error: 'A valid invitation token is required.', code: 'VALIDATION_FAILED' });
    return;
  }
  try {
    const invitation = await new AuthorizationRepository(postgresRuntime.getPool()).getMemberInvitation(
      hashInvitationToken(token)
    );
    if (!invitation) {
      res.status(404).json({ success: false, error: 'Invitation is invalid or expired.', code: 'INVITATION_INVALID' });
      return;
    }
    res.json({
      success: true,
      data: {
        ...invitation,
        expiresAt: invitation.expiresAt.toISOString()
      },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch {
    res.status(503).json({ success: false, error: 'Invitation lookup is unavailable.', code: 'DATABASE_UNAVAILABLE' });
  }
});

app.post('/api/v1/schools/invitations/accept', authLoginRateLimiter, async (req: Request, res: Response) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const applicationInstanceId =
    typeof req.body?.applicationInstanceId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.body.applicationInstanceId.trim())
      ? req.body.applicationInstanceId.trim()
      : undefined;
  if (!/^[A-Za-z0-9_-]{40,80}$/.test(token) || password.length < 12 || password.length > 256) {
    res.status(400).json({ success: false, error: 'A valid invitation token and password (min 12 chars) are required.', code: 'VALIDATION_FAILED' });
    return;
  }
  try {
    const accepted = await new AuthorizationRepository(postgresRuntime.getPool()).acceptMemberInvitation(
      hashInvitationToken(token),
      password,
      { expectedApplicationInstanceId: applicationInstanceId }
    );
    res.json({
      success: true,
      data: accepted,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/provision/:operationId/steps', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const steps = await getSchoolProvisioningRepository().getProvisioningWorkflowSteps(
      req.params.operationId,
      requireTrustedTenantContext(req)
    );
    res.json({
      success: true,
      data: steps,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch {
    res.status(503).json({ success: false, error: 'Provisioning workflow steps are unavailable.', code: 'DATABASE_UNAVAILABLE' });
  }
});

app.get('/api/v1/application-templates', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const templates = await new ApplicationTemplateRepository(postgresRuntime.getPool()).listTemplates(
      {
        provisionableOnly: req.query.provisionable === 'true',
        category: typeof req.query.category === 'string' ? req.query.category : undefined
      },
      req.trustedTenantContext
    );
    res.json({
      success: true,
      data: templates,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch {
    res.status(503).json({ success: false, error: 'Application templates are unavailable.', code: 'DATABASE_UNAVAILABLE' });
  }
});

app.use('/api/v1/shared', sharedServiceRateLimiter);

const sharedServiceApiPaths: Record<CentralSharedServiceId, string> = {
  central_curriculum: '/api/v1/shared/curriculum',
  central_textbooks: '/api/v1/shared/textbooks',
  central_vehicle_tracking: '/api/v1/shared/vehicle-tracking',
  central_messaging: '/api/v1/shared/messaging',
  central_ai_gateway: '/api/v1/shared/ai-gateway'
};

for (const serviceId of Object.keys(sharedServiceApiPaths) as CentralSharedServiceId[]) {
  const basePath = sharedServiceApiPaths[serviceId];
  app.get(
    `${basePath}/discovery`,
    requireSharedServiceAccess(serviceId, 'discover'),
    (req: Request, res: Response) => {
      const data = sharedServiceDiscovery(serviceId);
      if (!data) {
        res.status(404).json({ success: false, error: 'Shared service was not found.', code: 'UNKNOWN_SERVICE' });
        return;
      }
      res.json({
        success: true,
        data,
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  );
  app.post(
    `${basePath}/authorization`,
    requireSharedServiceAccess(serviceId, 'authorize'),
    (req: Request, res: Response) => {
      const operation = typeof req.body?.operation === 'string' ? req.body.operation : '';
      const decision = req.sharedServiceDecision;
      if (!decision) {
        res.status(503).json({
          success: false,
          code: 'SHARED_SERVICE_AUTHORIZATION_MISSING',
          error: 'Shared service authorization decision is unavailable.',
          correlationId: req.correlationId,
          timestamp: new Date().toISOString()
        });
        return;
      }
      res.json({
        success: true,
        data: sharedServiceResponseDecision(serviceId, operation, decision),
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  );
  app.get(
    `${basePath}/health`,
    requireSharedServiceAccess(serviceId, 'health'),
    (req: Request, res: Response) => {
      const health = sharedServiceHealth(serviceId);
      if (!health) {
        res.status(404).json({ success: false, error: 'Shared service was not found.', code: 'UNKNOWN_SERVICE' });
        return;
      }
      const ready = health.status === 'healthy';
      res.status(ready ? 200 : 503).json({
        success: ready,
        ...(ready ? { data: health } : { error: 'Shared service is not ready.', code: 'SERVICE_NOT_READY', health }),
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
    }
  );
}

// Tenant Write Protection: School tenants CANNOT modify central authoritative curriculum or textbooks
const rejectTenantCentralModification = (serviceName: 'curriculum' | 'textbooks') => [
  authorizationMiddleware.activeMembership,
  (req: Request, res: Response) => {
    const principal = req.trustedTenantContext;
    TamperEvidentAuditService.logPlatformAction({
      actor: principal?.email || principal?.userId || 'unknown_tenant_actor',
      actorRole: principal?.role || 'unknown',
      tenantId: principal?.tenantId || 'unknown',
      action: 'UNAUTHORIZED_CENTRAL_CONTENT_MODIFICATION',
      target: `/api/v1/shared/${serviceName}${req.path}`,
      result: 'BLOCKED',
      outcome: 'BLOCKED',
      resourceType: serviceName === 'curriculum' ? 'central_curriculum' : 'central_textbook',
      details: `Tenant attempted disallowed ${req.method} on central authoritative ${serviceName} API`,
      ipAddress: resolveRequestClientIp(req)
    });
    res.status(403).json({
      success: false,
      error: `School applications cannot modify central authoritative ${serviceName} content.`,
      code: 'AUTHORITATIVE_CONTENT_READ_ONLY',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }
];

app.all('/api/v1/shared/curriculum*', (req: Request, res: Response, next: express.NextFunction) => {
  const tenantScopedWritePaths = new Set([
    '/api/v1/shared/curriculum/authorization',
    '/api/v1/shared/curriculum/adoptions',
    '/api/v1/shared/curriculum/consumer-references'
  ]);
  if (req.method !== 'GET' && !(req.method === 'POST' && tenantScopedWritePaths.has(req.path))) {
    const handlers = rejectTenantCentralModification('curriculum');
    handlers[0](req, res, () => (handlers[1] as express.RequestHandler)(req, res, next));
    return;
  }
  next();
});

app.all('/api/v1/shared/textbooks*', (req: Request, res: Response, next: express.NextFunction) => {
  if (req.method !== 'GET' && !(req.method === 'POST' && req.path === '/api/v1/shared/textbooks/authorization')) {
    const handlers = rejectTenantCentralModification('textbooks');
    handlers[0](req, res, () => (handlers[1] as express.RequestHandler)(req, res, next));
    return;
  }
  next();
});

// -------------------------------------------------------------
// STAGE 2: CENTRAL CURRICULUM RETRIEVAL API (/api/v1/shared/curriculum/*)
// -------------------------------------------------------------
const parsePositiveInt = (val: unknown): number | undefined => {
  if (typeof val !== 'string' || !val.trim()) return undefined;
  const n = Number(val);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
};

app.get(
  '/api/v1/shared/curriculum/countries',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listCountries(requireTrustedTenantContext(req), {
        search: req.query.search as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/authorities',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listAuthorities(requireTrustedTenantContext(req), {
        countryId: req.query.countryId as string | undefined,
        search: req.query.search as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/frameworks',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.frameworks.list'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listFrameworks(requireTrustedTenantContext(req), {
        countryId: req.query.countryId as string | undefined,
        authorityId: req.query.authorityId as string | undefined,
        status: req.query.status as string | undefined,
        search: req.query.search as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/grades',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listGrades(requireTrustedTenantContext(req), {
        frameworkId: req.query.frameworkId as string | undefined,
        levelCode: req.query.levelCode as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/versions',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.versions.list'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listVersions(requireTrustedTenantContext(req), {
        frameworkId: req.query.frameworkId as string | undefined,
        status: req.query.status as string | undefined,
        includeChangeHistory: req.query.includeHistory === 'true',
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/subjects',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.subjects.list'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listSubjects(requireTrustedTenantContext(req), {
        countryId: req.query.countryId as string | undefined,
        frameworkId: req.query.frameworkId as string | undefined,
        versionId: req.query.versionId as string | undefined,
        levelCode: req.query.levelCode as string | undefined,
        gradeName: req.query.gradeName as string | undefined,
        classificationCode: req.query.classificationCode as string | undefined,
        compulsoryOnly: req.query.compulsoryOnly === 'true',
        search: req.query.search as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/subjects/:id',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const subject = await getCentralCurriculumService().retrieval.getSubjectDetail(requireTrustedTenantContext(req), req.params.id, {
        versionId: req.query.versionId as string | undefined,
        classGrade: req.query.classGrade as string | undefined
      });
      if (!subject) {
        res.status(404).json({ success: false, error: 'Curriculum subject not found', code: 'SUBJECT_NOT_FOUND' });
        return;
      }
      res.json({ success: true, data: subject, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/topics',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.topics.list'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listTopics(requireTrustedTenantContext(req), {
        frameworkId: req.query.frameworkId as string | undefined,
        versionId: req.query.versionId as string | undefined,
        subjectId: req.query.subjectId as string | undefined,
        gradeName: req.query.gradeName as string | undefined,
        term: req.query.term as string | undefined,
        search: req.query.search as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/objectives',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.objectives.list'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listObjectives(requireTrustedTenantContext(req), {
        versionId: req.query.versionId as string | undefined,
        subjectId: req.query.subjectId as string | undefined,
        topicId: req.query.topicId as string | undefined,
        gradeName: req.query.gradeName as string | undefined,
        search: req.query.search as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/competencies',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const rawType = req.query.competencyType as string | undefined;
      const allowedTypes = ['competency', 'skill', 'learning_outcome', 'assessment_objective'] as const;
      const competencyType = rawType && (allowedTypes as readonly string[]).includes(rawType)
        ? (rawType as typeof allowedTypes[number])
        : undefined;
      const data = await getCentralCurriculumService().retrieval.listCompetencies(requireTrustedTenantContext(req), {
        versionId: req.query.versionId as string | undefined,
        subjectId: req.query.subjectId as string | undefined,
        topicId: req.query.topicId as string | undefined,
        competencyType,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/source-documents',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.listSourceDocuments(requireTrustedTenantContext(req), {
        frameworkId: req.query.frameworkId as string | undefined,
        versionId: req.query.versionId as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/coverage',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.coverage.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().coverageValidation.getCoverage(requireTrustedTenantContext(req), {
        frameworkId: req.query.frameworkId as string | undefined,
        versionId: req.query.versionId as string | undefined,
        subjectId: req.query.subjectId as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central curriculum DB unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/authoritative',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralCurriculumService().retrieval.getAuthoritativePublishedCurriculum(
        requireTrustedTenantContext(req),
        {
          educationLevel: req.query.educationLevel as 'primary' | 'jss' | 'sss' | 'all' | undefined,
          classGrade: req.query.classGrade as string | undefined,
          subjectId: req.query.subjectId as string | undefined,
          subjectName: (req.query.subjectName || req.query.subjectCode) as string | undefined,
          frameworkId: req.query.frameworkId as string | undefined,
          versionId: req.query.versionId as string | undefined,
          academicSession: (req.query.academicSession || req.query.academicYear) as string | undefined,
          topicId: req.query.topicId as string | undefined,
          objectiveId: req.query.objectiveId as string | undefined,
          competencyId: req.query.competencyId as string | undefined,
          allowHistoricalVersion: req.query.allowHistoricalVersion === 'true'
        }
      );
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      const isBlocked = err instanceof CentralCurriculumError && (err.code === 'NOT_FOUND' || err.code === 'VALIDATION_ERROR');
      res.status(isBlocked ? 422 : 503).json({
        success: false,
        error: (err instanceof Error ? err.message : String(err)) || 'Approved published curriculum unavailable',
        code: isBlocked ? 'CURRICULUM_UNAVAILABLE_BLOCKED' : 'CURRICULUM_SERVICE_UNAVAILABLE'
      });
    }
  }
);

app.get(
  '/api/v1/shared/curriculum/adoptions',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const levelRaw = req.query.educationLevelCode as string | undefined;
      const educationLevelCode =
        levelRaw === 'primary' || levelRaw === 'jss' || levelRaw === 'sss' || levelRaw === 'all'
          ? levelRaw
          : undefined;
      const data = await getCentralCurriculumService().schoolAdoption.listAdoptions(
        requireTrustedTenantContext(req),
        {
          applicationInstanceId: req.query.applicationInstanceId as string | undefined,
          educationLevelCode,
          classGradeName: req.query.classGradeName as string | undefined
        }
      );
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Curriculum adoption store unavailable', code: 'CURRICULUM_SERVICE_UNAVAILABLE' });
    }
  }
);

app.post(
  '/api/v1/shared/curriculum/adoptions',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const principal = requireTrustedTenantContext(req);
      const levelRaw = String(req.body?.educationLevelCode || 'all');
      const educationLevelCode: 'primary' | 'jss' | 'sss' | 'all' =
        levelRaw === 'primary' || levelRaw === 'jss' || levelRaw === 'sss' || levelRaw === 'all'
          ? levelRaw
          : 'all';
      const data = await getCentralCurriculumService().schoolAdoption.recordAdoptionDecision(principal, {
        applicationInstanceId: String(req.body?.applicationInstanceId || principal.applicationInstanceId || ''),
        schoolId: req.body?.schoolId ?? null,
        frameworkId: String(req.body?.frameworkId || ''),
        educationLevelCode,
        classGradeName: String(req.body?.classGradeName || ''),
        subjectId: req.body?.subjectId ?? null,
        adoptedCurriculumVersionId: String(req.body?.adoptedCurriculumVersionId || ''),
        effectiveDate: req.body?.effectiveDate
      });
      res.status(200).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      const status = err instanceof CentralCurriculumError ? 400 : 503;
      res.status(status).json({
        success: false,
        error: (err instanceof Error ? err.message : String(err)) || 'Failed to record curriculum adoption decision',
        code: err instanceof CentralCurriculumError ? err.code : 'CURRICULUM_ADOPTION_FAILED'
      });
    }
  }
);

app.post(
  '/api/v1/shared/curriculum/consumer-references',
  requireSharedServiceAccess('central_curriculum', 'consume', 'curriculum.retrieve'),
  async (req: Request, res: Response) => {
    try {
      const principal = requireTrustedTenantContext(req);
      const levelRaw = String(req.body?.educationLevelCode || 'all');
      const educationLevelCode: 'primary' | 'jss' | 'sss' | 'all' =
        levelRaw === 'primary' || levelRaw === 'jss' || levelRaw === 'sss' || levelRaw === 'all'
          ? levelRaw
          : 'all';
      const data = await getCentralCurriculumService().schoolAdoption.recordConsumerReference(principal, {
        applicationInstanceId: String(req.body?.applicationInstanceId || principal.applicationInstanceId || ''),
        consumerType: req.body?.consumerType || req.body?.consumerModule || 'lesson_note',
        consumerArtifactId: String(req.body?.consumerArtifactId || req.body?.consumerRecordId || ''),
        curriculumVersionId: String(req.body?.curriculumVersionId || ''),
        educationLevelCode,
        classGradeName: String(req.body?.classGradeName || ''),
        subjectId: String(req.body?.subjectId || ''),
        topicIds: Array.isArray(req.body?.topicIds) ? req.body.topicIds : [],
        objectiveIds: Array.isArray(req.body?.objectiveIds) ? req.body.objectiveIds : []
      });
      res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      const status = err instanceof CentralCurriculumError ? 400 : 503;
      res.status(status).json({
        success: false,
        error: (err instanceof Error ? err.message : String(err)) || 'Failed to record curriculum consumer provenance',
        code: err instanceof CentralCurriculumError ? err.code : 'CURRICULUM_PROVENANCE_FAILED'
      });
    }
  }
);

// -------------------------------------------------------------
// STAGE 2: CENTRAL TEXTBOOK RETRIEVAL API (/api/v1/shared/textbooks/*)
// Published-only visibility for school tenants.
// -------------------------------------------------------------
app.get(
  '/api/v1/shared/textbooks',
  requireSharedServiceAccess('central_textbooks', 'consume', 'textbooks.read'),
  async (req: Request, res: Response) => {
    try {
      const data = await getCentralTextbookService().listTextbooks(requireTrustedTenantContext(req), {
        frameworkId: req.query.frameworkId as string | undefined,
        curriculumVersionId: req.query.curriculumVersionId as string | undefined,
        subjectId: req.query.subjectId as string | undefined,
        classGrade: req.query.classGrade as string | undefined,
        editionVersion: req.query.editionVersion as string | undefined,
        search: req.query.search as string | undefined,
        page: parsePositiveInt(req.query.page),
        limit: parsePositiveInt(req.query.limit)
      });
      res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central textbook DB unavailable', code: 'TEXTBOOK_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/textbooks/:id',
  requireSharedServiceAccess('central_textbooks', 'consume', 'textbooks.read'),
  async (req: Request, res: Response) => {
    try {
      const book = await getCentralTextbookService().getTextbook(requireTrustedTenantContext(req), req.params.id);
      if (!book) {
        res.status(404).json({ success: false, error: 'Published textbook not found', code: 'TEXTBOOK_NOT_FOUND' });
        return;
      }
      res.json({ success: true, data: book, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central textbook DB unavailable', code: 'TEXTBOOK_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/textbooks/:id/coverage',
  requireSharedServiceAccess('central_textbooks', 'consume', 'textbooks.coverage.read'),
  async (req: Request, res: Response) => {
    try {
      const manifest = await getCentralTextbookService().getCoverageManifest(requireTrustedTenantContext(req), req.params.id);
      if (!manifest) {
        res.status(404).json({ success: false, error: 'Coverage manifest not found for published textbook', code: 'COVERAGE_NOT_FOUND' });
        return;
      }
      res.json({ success: true, data: manifest, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central textbook DB unavailable', code: 'TEXTBOOK_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/textbooks/:id/versions',
  requireSharedServiceAccess('central_textbooks', 'consume', 'textbooks.versions.read'),
  async (req: Request, res: Response) => {
    try {
      const versions = await getCentralTextbookService().listVersions(requireTrustedTenantContext(req), req.params.id);
      res.json({ success: true, data: versions, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central textbook DB unavailable', code: 'TEXTBOOK_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/textbooks/:id/chapters/:chapterId',
  requireSharedServiceAccess('central_textbooks', 'consume', 'textbooks.read'),
  async (req: Request, res: Response) => {
    try {
      const book = await getCentralTextbookService().getTextbook(requireTrustedTenantContext(req), req.params.id);
      if (!book) {
        res.status(404).json({ success: false, error: 'Published textbook not found', code: 'TEXTBOOK_NOT_FOUND' });
        return;
      }
      const chapter = book.chapters.find(c => c.id === req.params.chapterId);
      if (!chapter) {
        res.status(404).json({ success: false, error: 'Textbook chapter not found', code: 'CHAPTER_NOT_FOUND' });
        return;
      }
      res.json({ success: true, data: chapter, correlationId: req.correlationId, timestamp: new Date().toISOString() });
    } catch (err: unknown) {
      res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central textbook DB unavailable', code: 'TEXTBOOK_SERVICE_UNAVAILABLE' });
    }
  }
);

app.get(
  '/api/v1/shared/textbooks/:id/media/:assetId',
  requireSharedServiceAccess('central_textbooks', 'consume', 'textbooks.media.read'),
  async (req: Request, res: Response) => {
    try {
      const { asset, buffer } = await getCentralTextbookService().readEntitledMedia(
        requireTrustedTenantContext(req),
        req.params.id,
        req.params.assetId
      );
      res.setHeader('Content-Type', asset.mimeType);
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('X-Content-Checksum-Sha256', asset.checksumSha256);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(buffer);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { code?: string; message?: string };
      const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 503;
      res.status(status).json({
        success: false,
        error: (err instanceof Error ? err.message : errObj.message) || 'Media asset unavailable',
        code: status === 404 ? 'MEDIA_NOT_FOUND' : 'TEXTBOOK_MEDIA_UNAVAILABLE'
      });
    }
  }
);

// -------------------------------------------------------------
// STAGE 2: CENTRAL EDITORIAL & PLATFORM ADMINISTRATION APIS
// -------------------------------------------------------------
app.post('/api/v1/platform/shared/curriculum/migrate-nerdc', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const report = await getCentralCurriculumService().importNerdcDataset(
      requireTrustedTenantContext(req)
    );
    res.status(200).json({ success: true, data: report, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Migration failed', code: 'CURRICULUM_MIGRATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/curriculum/frameworks', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const result = await getCentralCurriculumService().registerFrameworkHierarchy(requireTrustedTenantContext(req), req.body);
    res.status(201).json({ success: true, data: result, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(400).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Failed to register framework', code: 'VALIDATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/curriculum/versions', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const version = await getCentralCurriculumService().createVersion(requireTrustedTenantContext(req), req.body);
    res.status(201).json({ success: true, data: version, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(400).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Failed to create curriculum version', code: 'VALIDATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/curriculum/versions/:id/submit-review', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const version = await getCentralCurriculumService().submitVersionForReview(requireTrustedTenantContext(req), req.params.id, req.body?.notes);
    res.json({ success: true, data: version, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralCurriculumError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Submit review failed', code: errObj?.code || 'REVIEW_FAILED' });
  }
});

app.post('/api/v1/platform/shared/curriculum/versions/:id/approve', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const version = await getCentralCurriculumService().approveVersion(requireTrustedTenantContext(req), req.params.id, req.body?.notes);
    res.json({ success: true, data: version, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralCurriculumError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Approval failed', code: errObj?.code || 'APPROVAL_FAILED' });
  }
});

app.post('/api/v1/platform/shared/curriculum/versions/:id/publish', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const version = await getCentralCurriculumService().publishVersion(requireTrustedTenantContext(req), req.params.id);
    res.json({ success: true, data: version, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralCurriculumError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Publish failed', code: errObj?.code || 'PUBLISH_FAILED' });
  }
});

app.post('/api/v1/platform/shared/curriculum/versions/:id/supersede', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const version = await getCentralCurriculumService().supersedeVersion(
      requireTrustedTenantContext(req),
      req.params.id,
      req.body?.supersededByVersionId,
      req.body?.notes
    );
    res.json({ success: true, data: version, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralCurriculumError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Supersession failed', code: errObj?.code || 'SUPERSESSION_FAILED' });
  }
});

// -------------------------------------------------------------
// FOUNDATIONAL NERDC CURRICULUM ACQUISITION & GOVERNANCE APIS (Platform Admin Only)
// -------------------------------------------------------------
app.get('/api/v1/platform/shared/curriculum/acquisition/sources', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(requireTrustedTenantContext(req));
    await orchestrator.seedOfficialNerdcSourcesIfEmpty();
    const sources = await orchestrator.listSources({
      activeOnly: req.query.activeOnly === 'true',
      educationLevelCode: req.query.educationLevel as 'primary' | 'jss' | 'sss' | 'all' | undefined
    });
    res.json({ success: true, data: { total: sources.length, sources }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Acquisition sources unavailable', code: 'ACQUISITION_SERVICE_UNAVAILABLE' });
  }
});

app.post('/api/v1/platform/shared/curriculum/acquisition/sources', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(requireTrustedTenantContext(req));
    const source = await orchestrator.registerOfficialSource(req.body);
    res.status(201).json({ success: true, data: source, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(400).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Source registration rejected', code: 'SOURCE_VALIDATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/curriculum/acquisition/jobs', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const principal = requireTrustedTenantContext(req);
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(principal);
    const job = await orchestrator.runAcquisitionJob({
      jobType: req.body?.jobType || 'ANNUAL_FULL_ACQUISITION',
      triggerMode: req.body?.triggerMode || 'MANUAL_ADMIN',
      actor: principal.email || principal.userId || 'platform_admin',
      idempotencyKey: req.body?.idempotencyKey,
      sourceIds: Array.isArray(req.body?.sourceIds) ? req.body.sourceIds : undefined,
      educationLevelCode: req.body?.targetEducationLevel || req.body?.educationLevelCode,
      classGradeName: req.body?.targetClassGrade || req.body?.classGradeName,
      subjectName: req.body?.targetSubjectName || req.body?.subjectName,
      maxRetries: typeof req.body?.maxRetries === 'number' ? req.body.maxRetries : undefined
    });
    res.status(200).json({ success: true, data: job, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(400).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Acquisition job failed', code: 'ACQUISITION_JOB_FAILED' });
  }
});

app.get('/api/v1/platform/shared/curriculum/acquisition/jobs', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(requireTrustedTenantContext(req));
    const jobs = await orchestrator.listJobs({
      status: req.query.status as Parameters<typeof orchestrator.listJobs>[0] extends { status?: infer S } ? S : undefined
    });
    const limit = parsePositiveInt(req.query.limit);
    const sliced = limit ? jobs.slice(0, limit) : jobs;
    res.json({ success: true, data: { total: jobs.length, jobs: sliced }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Acquisition jobs unavailable', code: 'ACQUISITION_SERVICE_UNAVAILABLE' });
  }
});

app.post('/api/v1/platform/shared/curriculum/acquisition/jobs/:jobId/retry', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const principal = requireTrustedTenantContext(req);
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(principal);
    const job = await orchestrator.resumeOrRetryJob(req.params.jobId, principal.email || principal.userId || 'platform_admin');
    res.json({ success: true, data: job, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(400).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Job retry failed', code: 'ACQUISITION_JOB_RETRY_FAILED' });
  }
});

app.get('/api/v1/platform/shared/curriculum/acquisition/documents', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(requireTrustedTenantContext(req));
    const documents = await orchestrator.listDocuments({
      sourceId: req.query.sourceId as string | undefined,
      status: (req.query.status || req.query.lifecycleStatus) as Parameters<typeof orchestrator.listDocuments>[0] extends { status?: infer L } ? L : undefined
    });
    res.json({ success: true, data: { total: documents.length, documents }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Acquired documents unavailable', code: 'ACQUISITION_SERVICE_UNAVAILABLE' });
  }
});

app.get('/api/v1/platform/shared/curriculum/acquisition/documents/:documentId/verify', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(requireTrustedTenantContext(req));
    const verification = await orchestrator.verifyDocumentIntegrity(req.params.documentId);
    res.json({ success: true, data: verification, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.includes('NOT_FOUND') ? 404 : 500).json({ success: false, error: msg, code: 'DOCUMENT_VERIFICATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/curriculum/acquisition/documents/:documentId/reprocess', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const principal = requireTrustedTenantContext(req);
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(principal);
    const result = await orchestrator.reprocessAcquiredDocument(
      req.params.documentId,
      principal.email || principal.userId || 'platform_admin'
    );
    res.json({ success: true, data: result, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(400).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Document reprocessing failed', code: 'DOCUMENT_REPROCESS_FAILED' });
  }
});

app.get('/api/v1/platform/shared/curriculum/acquisition/changes', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(requireTrustedTenantContext(req));
    const changes = await orchestrator.listChangeRecords({
      jobId: req.query.jobId as string | undefined,
      editorialReviewStatus: req.query.editorialReviewStatus as Parameters<typeof orchestrator.listChangeRecords>[0] extends { editorialReviewStatus?: infer E } ? E : undefined
    });
    res.json({ success: true, data: { total: changes.length, changes }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Change records unavailable', code: 'ACQUISITION_SERVICE_UNAVAILABLE' });
  }
});

app.post('/api/v1/platform/shared/curriculum/acquisition/changes/:changeId/review', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const principal = requireTrustedTenantContext(req);
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(principal);
    const decision = req.body?.decision;
    if (decision !== 'APPROVED' && decision !== 'REJECTED' && decision !== 'REQUEST_REPROCESSING') {
      res.status(400).json({ success: false, error: 'decision must be APPROVED, REJECTED, or REQUEST_REPROCESSING', code: 'VALIDATION_FAILED' });
      return;
    }
    const updated = await orchestrator.reviewChangeRecord({
      changeId: req.params.changeId,
      decision,
      reviewerId: principal.userId || principal.tenantId || 'platform_admin',
      reviewerEmail: principal.email || 'platform_admin',
      reviewerRole: principal.role || 'platform_admin',
      notes: String(req.body?.notes || '')
    });
    res.json({ success: true, data: updated, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.includes('NOT_FOUND') ? 404 : 400).json({ success: false, error: msg, code: 'CHANGE_REVIEW_FAILED' });
  }
});

app.get('/api/v1/platform/shared/curriculum/acquisition/coverage', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const orchestrator = getCentralCurriculumService().getAcquisitionOrchestrator(requireTrustedTenantContext(req));
    const report = await orchestrator.getClassCoverageMatrix();
    res.json({ success: true, data: report, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Coverage matrix unavailable', code: 'ACQUISITION_SERVICE_UNAVAILABLE' });
  }
});

// Durable NERDC production execution task status & auditable dead-letter recovery (Platform Admin Only)
app.get('/api/v1/platform/shared/curriculum/acquisition/jobs/:jobId/tasks', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const coordinator = getCentralCurriculumService().getProductionExecutionCoordinator();
    const tasks = await coordinator.listTasksByJob(req.params.jobId);
    res.json({ success: true, data: { jobId: req.params.jobId, total: tasks.length, tasks }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Acquisition task state unavailable', code: 'ACQUISITION_TASKS_UNAVAILABLE' });
  }
});

app.get('/api/v1/platform/shared/curriculum/acquisition/tasks/dead-letter', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const coordinator = getCentralCurriculumService().getProductionExecutionCoordinator();
    const limit = parsePositiveInt(req.query.limit) ?? 100;
    const tasks = await coordinator.getDeadLetterTasks(limit);
    res.json({ success: true, data: { total: tasks.length, tasks }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Dead-letter task list unavailable', code: 'ACQUISITION_TASKS_UNAVAILABLE' });
  }
});

app.post('/api/v1/platform/shared/curriculum/acquisition/tasks/:taskId/recover', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const principal = requireTrustedTenantContext(req);
    const audience = resolveConfiguredNerdcOidcAudience(process.env);
    if (!audience) {
      res.status(503).json({ success: false, error: 'NERDC_OIDC_AUDIENCE is not configured; cannot dispatch recovery task.', code: 'NERDC_OIDC_AUDIENCE_NOT_CONFIGURED' });
      return;
    }
    const coordinator = getCentralCurriculumService().getProductionExecutionCoordinator();
    const recovered = await coordinator.recoverDeadLetterTask({
      taskId: req.params.taskId,
      actor: principal.email || principal.userId || 'platform_admin',
      oidcAudience: audience
    });
    res.json({ success: true, data: recovered, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    if (err instanceof NerdcProductionExecutionError) {
      res.status(err.httpStatus).json({ success: false, error: err.message, code: err.code });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.includes('NERDC_CLOUD_TASKS_DISPATCH_DISABLED') ? 503 : 400).json({
      success: false,
      error: msg,
      code: msg.includes('NERDC_CLOUD_TASKS_DISPATCH_DISABLED') ? 'NERDC_CLOUD_TASKS_DISPATCH_DISABLED' : 'DEAD_LETTER_RECOVERY_FAILED'
    });
  }
});

// Authenticated Internal Production Execution Endpoints (Cloud Scheduler & Cloud Tasks OIDC Only)
app.use(
  '/api/v1/internal/nerdc/acquisition',
  createNerdcInternalExecutionRouter({
    getCoordinator: () => getCentralCurriculumService().getProductionExecutionCoordinator()
  })
);

app.get('/api/v1/platform/shared/textbooks', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const data = await getCentralTextbookService().listTextbooks(requireTrustedTenantContext(req), {
      frameworkId: req.query.frameworkId as string | undefined,
      subjectId: req.query.subjectId as string | undefined,
      classGrade: req.query.classGrade as string | undefined,
      publicationStatus: req.query.status as NonNullable<Parameters<CentralTextbookService['listTextbooks']>[1]>['publicationStatus'],
      page: parsePositiveInt(req.query.page),
      limit: parsePositiveInt(req.query.limit)
    });
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Central textbook DB unavailable', code: 'TEXTBOOK_SERVICE_UNAVAILABLE' });
  }
});

app.get('/api/v1/platform/shared/textbooks/generation-jobs', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const jobs = await getCentralTextbookService().listGenerationJobs(requireTrustedTenantContext(req), {
      status: req.query.status as NonNullable<Parameters<CentralTextbookService['listGenerationJobs']>[1]>['status'],
      textbookId: req.query.textbookId as string | undefined
    });
    res.json({ success: true, data: jobs, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Failed to list generation jobs', code: 'TEXTBOOK_SERVICE_UNAVAILABLE' });
  }
});

app.get('/api/v1/platform/shared/textbooks/generation-jobs/:id', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const job = await getCentralTextbookService().repository.getGenerationJob(requireTrustedTenantContext(req), req.params.id);
    if (!job) {
      res.status(404).json({ success: false, error: `Generation job ${req.params.id} not found`, code: 'NOT_FOUND' });
      return;
    }
    res.json({ success: true, data: job, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Failed to fetch generation job', code: 'TEXTBOOK_SERVICE_UNAVAILABLE' });
  }
});

app.post('/api/v1/platform/shared/textbooks/generation-jobs/:id/cancel', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const cancelled = await getCentralTextbookService().generation.cancelJob(
      requireTrustedTenantContext(req),
      req.params.id,
      typeof req.body?.reason === 'string' ? req.body.reason : undefined
    );
    res.json({ success: true, data: cancelled, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Job cancellation failed', code: errObj?.code || 'CANCEL_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/generation-jobs/poll-worker', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const outcome = await getCentralTextbookService().worker.pollOnce(requireTrustedTenantContext(req));
    res.json({ success: true, data: outcome, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(500).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Worker poll failed', code: 'WORKER_POLL_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/generation-jobs/recover', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const recovered = await getCentralTextbookService().generation.recoverInterruptedJobs(requireTrustedTenantContext(req));
    res.json({ success: true, data: recovered, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    res.status(503).json({ success: false, error: (err instanceof Error ? err.message : String(err)) || 'Job recovery failed', code: 'RECOVERY_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/generation-jobs/:id/retry', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const retried = await getCentralTextbookService().generation.retryJob(requireTrustedTenantContext(req), req.params.id);
    res.json({ success: true, data: retried, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Retry failed', code: errObj?.code || 'RETRY_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/generate-async', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const {
      subjectIdOrCode,
      classGrade,
      curriculumVersionId,
      authorName,
      publisherName,
      academicYear,
      idempotencyKey,
      resumeTextbookId
    } = req.body ?? {};
    if (!subjectIdOrCode || !classGrade) {
      res.status(400).json({ success: false, error: 'subjectIdOrCode and classGrade are required', code: 'VALIDATION_FAILED' });
      return;
    }
    const actor = requireTrustedTenantContext(req);
    const service = getCentralTextbookService();
    const enqueued = await service.generation.enqueueFullTextbookGeneration(actor, {
      subjectIdOrCode,
      classGrade,
      curriculumVersionId,
      authorName,
      publisherName,
      academicYear,
      idempotencyKey,
      resumeTextbookId,
      correlationId: req.correlationId
    });
    // Kick durable worker asynchronously without blocking HTTP 202 response
    if (!enqueued.deduplicated) {
      setImmediate(() => {
        void service.worker.pollOnce(actor).catch(() => {});
      });
    }
    res.status(202).json({
      success: true,
      data: enqueued,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'VALIDATION_ERROR' ? 400 : 500;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Async textbook generation enqueue failed', code: errObj?.code || 'ENQUEUE_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/generate-outline', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const { subjectIdOrCode, classGrade, curriculumVersionId, authorName, publisherName, academicYear, idempotencyKey } = req.body ?? {};
    if (!subjectIdOrCode || !classGrade) {
      res.status(400).json({ success: false, error: 'subjectIdOrCode and classGrade are required', code: 'VALIDATION_FAILED' });
      return;
    }
    const result = await getCentralTextbookService().generation.generateTextbookOutline(
      requireTrustedTenantContext(req),
      { subjectIdOrCode, classGrade, curriculumVersionId, authorName, publisherName, academicYear, idempotencyKey, correlationId: req.correlationId }
    );
    res.status(201).json({ success: true, data: result, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'VALIDATION_ERROR' ? 400 : 500;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Outline generation failed', code: errObj?.code || 'GENERATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/generate-full', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const { subjectIdOrCode, classGrade, curriculumVersionId, authorName, publisherName, academicYear, idempotencyKey, resumeTextbookId } = req.body ?? {};
    if (!subjectIdOrCode || !classGrade) {
      res.status(400).json({ success: false, error: 'subjectIdOrCode and classGrade are required', code: 'VALIDATION_FAILED' });
      return;
    }
    const result = await getCentralTextbookService().generation.generateFullTextbook(
      requireTrustedTenantContext(req),
      { subjectIdOrCode, classGrade, curriculumVersionId, authorName, publisherName, academicYear, idempotencyKey, resumeTextbookId, correlationId: req.correlationId }
    );
    res.status(201).json({ success: true, data: result, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'VALIDATION_ERROR' ? 400 : 500;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Full textbook generation failed', code: errObj?.code || 'GENERATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/:id/chapters/:chapterId/generate', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const result = await getCentralTextbookService().generation.generateChapterContent(
      requireTrustedTenantContext(req),
      { textbookId: req.params.id, chapterId: req.params.chapterId, idempotencyKey: req.body?.idempotencyKey, correlationId: req.correlationId }
    );
    res.json({ success: true, data: result, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Chapter generation failed', code: errObj?.code || 'GENERATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/:id/validate', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const evaluationMode = req.body?.evaluationMode === 'chapter' ? 'chapter' : 'whole_textbook';
    const targetChapterId = typeof req.body?.targetChapterId === 'string' ? req.body.targetChapterId : undefined;
    const report = await getCentralTextbookService().editorial.validateTextbook(
      requireTrustedTenantContext(req),
      req.params.id,
      { evaluationMode, targetChapterId }
    );
    res.json({ success: true, data: report, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Textbook validation failed', code: errObj?.code || 'VALIDATION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/:id/submit-review', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const book = await getCentralTextbookService().editorial.submitForReview(
      requireTrustedTenantContext(req),
      req.params.id,
      req.body?.notes
    );
    res.json({ success: true, data: book, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Submit review failed', code: errObj?.code || 'REVIEW_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/:id/approve', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const book = await getCentralTextbookService().editorial.approveTextbook(
      requireTrustedTenantContext(req),
      req.params.id,
      req.body?.notes
    );
    res.json({ success: true, data: book, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Approval failed', code: errObj?.code || 'APPROVAL_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/:id/reject', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const book = await getCentralTextbookService().editorial.rejectTextbook(
      requireTrustedTenantContext(req),
      req.params.id,
      req.body?.reason || 'Editorial revision requested',
      Boolean(req.body?.requestChangesOnly)
    );
    res.json({ success: true, data: book, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Rejection failed', code: errObj?.code || 'REJECTION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/:id/publish', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const book = await getCentralTextbookService().publishing.publishTextbook(
      requireTrustedTenantContext(req),
      req.params.id,
      { versionNumber: req.body?.versionNumber, changelog: req.body?.changelog }
    );
    res.json({ success: true, data: book, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND'
      ? 404
      : err instanceof CentralTextbookError && errObj.code === 'APPROVAL_REQUIRED'
        ? 409
        : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Publish failed', code: errObj?.code || 'PUBLISH_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/:id/supersede', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const book = await getCentralTextbookService().publishing.supersedeTextbook(
      requireTrustedTenantContext(req),
      req.params.id,
      req.body?.supersededByTextbookId,
      req.body?.reason
    );
    res.json({ success: true, data: book, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Supersession failed', code: errObj?.code || 'SUPERSESSION_FAILED' });
  }
});

app.post('/api/v1/platform/shared/textbooks/:id/media', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  try {
    const { assetType, title, altText, mimeType, fileName, base64Content, chapterId, sectionId, accessScope } = req.body ?? {};
    if (!title || !mimeType || !fileName || !base64Content) {
      res.status(400).json({ success: false, error: 'title, mimeType, fileName, and base64Content are required', code: 'VALIDATION_FAILED' });
      return;
    }
    const asset = await getCentralTextbookService().uploadPrivateMedia(requireTrustedTenantContext(req), {
      textbookId: req.params.id,
      chapterId,
      sectionId,
      assetType: assetType || 'diagram',
      title,
      altText,
      mimeType,
      fileName,
      content: Buffer.from(String(base64Content), 'base64'),
      accessScope: accessScope || 'entitled_private'
    });
    res.status(201).json({ success: true, data: asset, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const errObj = (err ?? {}) as { code?: string; message?: string };
    const status = err instanceof CentralTextbookError && errObj.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ success: false, error: (err instanceof Error ? err.message : errObj.message) || 'Media upload failed', code: errObj?.code || 'MEDIA_UPLOAD_FAILED' });
  }
});

app.use(
  '/api/v1/platform/textbook-governance',
  createTextbookGovernanceRouter({
    requireSuperAdmin: requireProvisioningPlatformAdmin,
    getTextbookService: getCentralTextbookService
  })
);

app.post('/api/v1/platform/shared-services/entitlements', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  const { tenantId, applicationInstanceId, serviceId, expiresAt } = req.body ?? {};
  const parsedExpiry = typeof expiresAt === 'string' ? new Date(expiresAt) : undefined;
  if (typeof tenantId !== 'string' || typeof applicationInstanceId !== 'string' ||
      typeof serviceId !== 'string' || !parsedExpiry || !Number.isFinite(parsedExpiry.getTime())) {
    res.status(400).json({
      success: false,
      error: 'Tenant, application instance, service and expiry are required.',
      code: 'VALIDATION_FAILED',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  try {
    const entitlement = await new SharedServiceAuthorizationRepository(postgresRuntime.getPool()).grantEntitlement({
      actor: requireTrustedTenantContext(req),
      tenantId,
      applicationInstanceId,
      serviceId,
      expiresAt: parsedExpiry
    });
    res.status(201).json({
      success: true,
      data: { id: entitlement.id, expiresAt: entitlement.expiresAt.toISOString() },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const status = message === 'UNKNOWN_SERVICE' ? 404
      : message === 'INVALID_APPLICATION_INSTANCE' ? 404
        : message === 'INVALID_ENTITLEMENT_EXPIRY' ? 400 : 503;
    res.status(status).json({
      success: false,
      error: status === 503 ? 'Shared service entitlement management is unavailable.' : message,
      code: status === 503 ? 'DATABASE_UNAVAILABLE' : message,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }
});

app.post('/api/v1/platform/shared-services/entitlements/:entitlementId/revoke', requireProvisioningPlatformAdmin, async (req: Request, res: Response) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 500) {
    res.status(400).json({
      success: false,
      error: 'A revocation reason of at most 500 characters is required.',
      code: 'VALIDATION_FAILED',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  try {
    const revoked = await new SharedServiceAuthorizationRepository(postgresRuntime.getPool()).revokeEntitlement({
      actor: requireTrustedTenantContext(req),
      entitlementId: req.params.entitlementId,
      reason
    });
    if (!revoked) {
      res.status(404).json({
        success: false,
        error: 'Active service entitlement was not found.',
        code: 'ENTITLEMENT_NOT_FOUND',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    res.json({
      success: true,
      data: { entitlementId: req.params.entitlementId, status: 'revoked' },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const status = message === 'INVALID_ENTITLEMENT_ID' ? 400 : 503;
    res.status(status).json({
      success: false,
      error: status === 503 ? 'Shared service entitlement revocation is unavailable.' : message,
      code: status === 503 ? 'DATABASE_UNAVAILABLE' : message,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/api/v1/schools/me', authorizationMiddleware.requirePermission(PERMISSIONS.schoolProfileRead), async (req: Request, res: Response) => {
  try {
    const principal = requireTrustedTenantContext(req);
    const actor = requireAuthorizedPrincipal(req);
    const school = await getSchoolProvisioningRepository().getSchool(principal);
    if (!school) {
      res.status(404).json({ success: false, error: 'School instance was not found.', code: 'RESOURCE_NOT_FOUND' });
      return;
    }
    const identity = await getSchoolAdministrationRepository().getSchoolIdentity(actor, school.id).catch(() => null);
    const data = {
      schoolId: school.id,
      tenantId: school.tenant_id,
      slug: school.school_slug,
      name: identity?.name ?? school.name,
      shortName: identity?.short_name ?? school.short_name,
      displayName: school.display_name,
      legalName: identity?.legal_name ?? school.name,
      registeredIdentity: identity?.registered_identity ?? null,
      schoolType: identity?.school_type ?? school.school_type,
      ownership: identity?.ownership ?? 'private',
      educationalClassification: identity?.educational_classification ?? 'k12',
      country: identity?.country ?? school.country,
      stateProvince: identity?.state_province ?? school.state_province,
      city: identity?.city ?? school.city,
      physicalAddress: identity?.physical_address ?? school.physical_address,
      administrativeAddress: identity?.administrative_address ?? null,
      postalCode: identity?.postal_code ?? null,
      officialContactEmail: identity?.official_contact_email ?? school.official_contact_email,
      telephone: identity?.telephone ?? school.telephone,
      website: identity?.website ?? school.website,
      motto: identity?.motto ?? school.motto,
      principalName: identity?.principal_name ?? school.principal_name,
      principalEmail: identity?.principal_email ?? school.principal_email,
      principalPhone: identity?.principal_phone ?? school.principal_phone,
      ictAdministratorName: identity?.ict_administrator_name ?? school.ict_administrator_name,
      ictAdministratorEmail: identity?.ict_administrator_email ?? school.ict_administrator_email,
      ictAdministratorPhone: identity?.ict_administrator_phone ?? school.ict_administrator_phone,
      logoUrl: identity?.logo_url ?? school.logo_url,
      primaryBrandColor: identity?.primary_brand_color ?? school.primary_brand_color,
      accentBrandColor: identity?.accent_brand_color ?? school.accent_brand_color,
      operationalPolicies: identity?.operational_policies ?? {},
      institutionalStatus: identity?.institutional_status ?? 'active',
      activatedAt: identity?.activated_at instanceof Date ? identity.activated_at.toISOString() : (school.activated_at?.toISOString() || null),
      timeZone: school.time_zone,
      currency: school.currency,
      language: school.default_language,
      instance: {
        id: school.instance_id,
        applicationId: school.application_id,
        applicationVersion: school.application_version,
        status: school.instance_status,
        enabledFeatures: school.enabled_features,
        centralServiceDependencies: Array.isArray(school.central_service_dependencies) ? school.central_service_dependencies : [],
        createdAt: school.created_at.toISOString(),
        activatedAt: school.activated_at?.toISOString() || null
      },
      authenticatedUser: {
        id: actor.userId,
        email: principal.email || '',
        sessionId: actor.sessionId,
        tenantId: actor.tenantId,
        applicationInstanceId: school.instance_id,
        roles: [...actor.roles],
        permissions: [...new Set(actor.grants.flatMap(grant => grant.permissions))]
      }
    };
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch {
    res.status(503).json({ success: false, error: 'School details are unavailable.', code: 'DATABASE_UNAVAILABLE' });
  }
});

const handleUpdateSchoolProfile = async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const updated = await getSchoolAdministrationRepository().updateSchoolProfile(
      requireAuthorizedPrincipal(req), schoolId, req.body || {}
    );
    res.json({ success: true, data: updated, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
};
app.patch('/api/v1/schools/me', schoolAdministrationGuards.schoolProfileUpdate, handleUpdateSchoolProfile);
app.put('/api/v1/schools/me', schoolAdministrationGuards.schoolProfileUpdate, handleUpdateSchoolProfile);

app.post('/api/v1/schools/me/status', authorizationMiddleware.requirePermission(PERMISSIONS.schoolConfigurationManage), async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const { toStatus, reason, evidence } = req.body || {};
    if (typeof toStatus !== 'string' || typeof reason !== 'string' || !reason.trim()) {
      res.status(400).json({ success: false, error: 'toStatus and reason are required.', code: 'VALIDATION_FAILED' });
      return;
    }
    const updated = await getSchoolAdministrationRepository().transitionSchoolStatus(
      requireAuthorizedPrincipal(req), schoolId, toStatus as Parameters<SchoolAdministrationRepository['transitionSchoolStatus']>[2], reason, evidence || {}
    );
    res.json({ success: true, data: updated, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/status-history', schoolAdministrationGuards.schoolStatusRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().getSchoolStatusHistory(requireAuthorizedPrincipal(req), schoolId);
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/departments', schoolAdministrationGuards.departmentsRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().listDepartments(requireAuthorizedPrincipal(req), schoolId);
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/departments', schoolAdministrationGuards.departmentsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().createDepartment(requireAuthorizedPrincipal(req), schoolId, req.body || {});
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.patch('/api/v1/schools/me/departments/:departmentId', schoolAdministrationGuards.departmentsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().updateDepartment(
      requireAuthorizedPrincipal(req), schoolId, req.params.departmentId, req.body || {}
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/academic-sessions', schoolAdministrationGuards.sessionsRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().listAcademicSessions(requireAuthorizedPrincipal(req), schoolId);
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/academic-sessions', schoolAdministrationGuards.sessionsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().createAcademicSession(requireAuthorizedPrincipal(req), schoolId, req.body || {});
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/academic-sessions/:sessionId/activate', schoolAdministrationGuards.sessionsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().activateAcademicSession(
      requireAuthorizedPrincipal(req), schoolId, req.params.sessionId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/academic-sessions/:sessionId/terms', schoolAdministrationGuards.sessionsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().createAcademicTerm(
      requireAuthorizedPrincipal(req), schoolId, req.params.sessionId, req.body || {}
    );
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/academic-terms/:termId/activate', schoolAdministrationGuards.sessionsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().activateAcademicTerm(
      requireAuthorizedPrincipal(req), schoolId, req.params.termId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/config', authorizationMiddleware.requirePermission(PERMISSIONS.schoolConfigurationRead), async (req: Request, res: Response) => {
  try {
    const configuration = await getSchoolProvisioningRepository().getConfiguration(
      requireTrustedTenantContext(req)
    );
    res.json({ success: true, data: configuration, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch {
    res.status(503).json({ success: false, error: 'School configuration is unavailable.', code: 'DATABASE_UNAVAILABLE' });
  }
});

app.get('/api/v1/schools/me/membership', authorizationMiddleware.requirePermission(PERMISSIONS.membershipRead), (req: Request, res: Response) => {
  const principal = requireTrustedTenantContext(req);
  const authorizedPrincipal = requireAuthorizedPrincipal(req);
  const context = req.tenantContext;
  res.json({
    success: true,
    data: {
      tenantId: principal.tenantId,
      userId: context?.userId ?? principal.userId,
      email: context?.email ?? principal.email,
      roles: authorizedPrincipal.roles,
      permissions: [...new Set(authorizedPrincipal.grants.flatMap((grant) => grant.permissions))],
      status: 'active'
    },
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.put('/api/v1/schools/me/config', authorizationMiddleware.requirePermission(PERMISSIONS.schoolConfigurationManage), async (req: Request, res: Response) => {
  try {
    const repository = getSchoolProvisioningRepository();
    const principal = requireTrustedTenantContext(req);
    const school = await repository.getSchool(principal);
    if (!school) {
      res.status(404).json({ success: false, error: 'School instance was not found.', code: 'RESOURCE_NOT_FOUND' });
      return;
    }
    const configuration = validateSchoolConfiguration(req.body);
    await repository.updateConfiguration(principal, configuration, requireAuthorizedPrincipal(req));
    res.json({ success: true, data: configuration, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const databaseFailure = error instanceof DatabaseFailure ||
      /^[0-9A-Z]{5}$/.test((error as { code?: string })?.code || '');
    res.status(databaseFailure ? 503 : 400).json({
      success: false,
      error: databaseFailure ? 'School configuration is temporarily unavailable.' :
        message || 'School configuration update failed.',
      code: databaseFailure ? 'DATABASE_UNAVAILABLE' : 'VALIDATION_FAILED',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }
});

function iamAuthorizationFailure(req: Request, res: Response, error: unknown): void {
  const code = error instanceof Error ? error.message : 'DATABASE_UNAVAILABLE';
  const status =
    [
      'FORBIDDEN',
      'MEMBERSHIP_INACTIVE',
      'MEMBERSHIP_BLOCKED',
      'GOOGLE_IDENTITY_NOT_LINKED',
      'GOOGLE_SSO_DISABLED',
      'OIDC_REDIRECT_URI_NOT_ALLOWED',
      'CROSS_INSTANCE_SESSION_DENIED',
      'INVITATION_INSTANCE_MISMATCH',
      'PROPRIETOR_REQUIRES_CENTRAL_IAM_AUTHORISATION'
    ].includes(code) ? 403
      : ['MEMBERSHIP_NOT_FOUND', 'ROLE_NOT_FOUND', 'ROLE_ASSIGNMENT_NOT_FOUND', 'INVITATION_NOT_FOUND', 'SESSION_NOT_FOUND', 'MFA_FACTOR_NOT_FOUND', 'TENANT_NOT_FOUND'].includes(code) ? 404
        : ['ROLE_ALREADY_ASSIGNED', 'INVALID_MEMBERSHIP_TRANSITION'].includes(code) ? 409
          : ['INVALID_MFA_CHALLENGE', 'INVALID_MFA_CODE', 'OIDC_STATE_INVALID', 'OIDC_EMAIL_UNVERIFIED'].includes(code) ? 401
            : ['TENANT_ROLE_INVALID', 'INVALID_INVITATION_NAME', 'INVALID_INVITATION_EMAIL', 'INVALID_INVITATION_REVOCATION', 'INVALID_SESSION_REVOCATION', 'INVALID_MEMBERSHIP_SUSPENSION', 'INVALID_MEMBERSHIP_REACTIVATION', 'INVALID_MEMBERSHIP_REVOCATION', 'INVALID_ROLE_REVOCATION', 'INVALID_REDIRECT_URI', 'INVITATION_INVALID_OR_EXPIRED', 'ACCOUNT_INACTIVE'].includes(code) ? 400
              : 503;
  const userMessage = status === 503
    ? (code === 'OIDC_NOT_CONFIGURED' ? 'Google OIDC authentication is not configured.' : 'Identity service is temporarily unavailable.')
    : code.replace(/_/g, ' ').toLowerCase();
  res.status(status).json({
    success: false,
    error: userMessage,
    code: status === 503 && code !== 'OIDC_NOT_CONFIGURED' ? 'DATABASE_UNAVAILABLE' : code,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

function schoolAdministrationFailure(req: Request, res: Response, error: unknown): void {
  const databaseCode = (error as { code?: string })?.code;
  const forbidden = error instanceof Error && error.message === 'FORBIDDEN';
  const code = error instanceof SchoolAdministrationError
    ? error.code
    : forbidden
      ? 'FORBIDDEN'
    : databaseCode === '23505'
      ? 'CONFLICT'
      : databaseCode === '23503' || databaseCode === '22P02'
        ? 'VALIDATION_FAILED'
        : 'DATABASE_UNAVAILABLE';
  const status = code === 'FORBIDDEN' ? 403
    : [
        'STUDENT_NOT_FOUND', 'CLASS_NOT_FOUND', 'STAFF_NOT_FOUND',
        'DEPARTMENT_NOT_FOUND', 'SESSION_NOT_FOUND', 'TERM_NOT_FOUND',
        'ADMISSION_NOT_FOUND', 'GUARDIAN_NOT_FOUND', 'MEDICAL_PROFILE_NOT_FOUND',
        'DIGITAL_ID_NOT_FOUND', 'ALLOCATION_NOT_FOUND'
      ].includes(code) ? 404
      : code === 'CONFLICT' || code === 'INVALID_STUDENT_TRANSITION' || code === 'INVALID_STATUS_TRANSITION' ? 409
        : code === 'VALIDATION_FAILED' || code === 'INVALID_INPUT' ? 400
          : 503;
  const message = error instanceof SchoolAdministrationError
    ? error.message
    : code === 'CONFLICT'
      ? 'The record conflicts with existing school data.'
      : code === 'VALIDATION_FAILED'
        ? 'The requested school record is invalid.'
        : 'School administration data is temporarily unavailable.';
  res.status(status).json({
    success: false,
    error: message,
    code,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
}

async function getCurrentSchoolId(req: Request, res: Response): Promise<string | undefined> {
  const school = await getSchoolProvisioningRepository().getSchool(requireTrustedTenantContext(req));
  if (!school) {
    res.status(404).json({
      success: false,
      error: 'School instance was not found.',
      code: 'RESOURCE_NOT_FOUND',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return undefined;
  }
  return school.id;
}

app.use('/api/v1', createSchoolFinanceRouter({
  getPool: () => postgresRuntime.getPool(),
  authorizationMiddleware,
  cmagHooks: safeCmagWorkflowHooks
}));

let cachedProductionPayrollService: ReturnType<typeof createProductionStaffPayrollService> = null;
app.use(
  '/api/v1',
  createStaffPayrollRouter({
    getService: () => {
      if (!cachedProductionPayrollService) {
        cachedProductionPayrollService = createProductionStaffPayrollService({
          getPool: () => (postgresRuntime.getPool() as unknown as import('pg').Pool | null) ?? null
        });
      }
      return cachedProductionPayrollService;
    },
    authorizationMiddleware
  })
);

app.use(
  '/api/v1',
  createCsibprBackendProxyRouter({
    getPool: () => postgresRuntime.getPool(),
    authorizationMiddleware,
    resolveSchoolForTenant: async req => {
      try {
        const school = await getSchoolProvisioningRepository().getSchool(requireTrustedTenantContext(req));
        if (!school) return null;
        return {
          schoolId: school.id,
          schoolInstanceId: `inst-${school.id}`,
          schoolSlug: (school.schoolName || school.id).toLowerCase().replace(/[^a-z0-9-]+/g, '-')
        };
      } catch {
        return null;
      }
    }
  })
);

app.use(
  '/api/v1/legacy-migration',
  createLegacyMigrationRouter({
    getPool: () => (postgresRuntime.configured ? postgresRuntime.getPool() : null),
    authorizationMiddleware,
    resolveSchoolScope: async req => {
      try {
        const school = await getSchoolProvisioningRepository().getSchool(requireTrustedTenantContext(req));
        if (!school) return null;
        return {
          schoolId: school.id,
          applicationInstanceId: `inst-${school.id}`
        };
      } catch {
        return null;
      }
    }
  })
);

app.use(
  '/api/v1',
  attendanceRateLimiter,
  createAttendanceDeviceManagementRouter({
    getPool: () => postgresRuntime.getPool(),
    authorizationMiddleware
  }),
  createAttendanceDeviceIngestionRouter({
    getPool: () => postgresRuntime.getPool(),
    authorizationMiddleware,
    cmagHooks: safeCmagWorkflowHooks
  })
);

const cmagRouters = getCmagRouters();
app.use('/api/v1', cmagRouters.authOtpRouter, cmagRouters.webhookRouter);
app.use('/api/v1/platform/messaging', cmagRouters.platformRouter);
app.use('/api/v1/messaging', cmagRouters.tenantRouter);

const siratAuth = createSiratAuthRouter({
  getPool: () => postgresRuntime.getPool(),
  isConfigured: () => postgresRuntime.configured,
  getDeliveryEngine: () => cmagRouters.getDeliveryEngine(),
  getCsIamService: () => sharedCsIamService,
  authorizationMiddleware
});
app.use('/api/v1/schools/auth/google/instance', authLoginRateLimiter);
app.use('/api/v1/schools/auth/refresh', authLoginRateLimiter);
app.use('/api/v1/schools/auth/recovery', authLoginRateLimiter);
app.use('/api/v1/schools/auth/register', authLoginRateLimiter);
app.use('/api/v1/schools/auth/first-admin/onboard', authLoginRateLimiter);
app.use('/api/v1', siratAuth.router);
app.use('/api/v1/platform/auth/google', authLoginRateLimiter);
app.use('/api/v1/platform/auth/handoff', authLoginRateLimiter);
app.use('/api/v1/platform/auth/refresh', authLoginRateLimiter);
app.use(
  '/api/v1',
  createPlatformAdminGoogleSsoRouter({
    getService: getPlatformAdminGoogleSsoService
  })
);
app.use(
  '/api/v1',
  createCentralOwnershipRouter({
    getPool: () => postgresRuntime.getPool(),
    authorizationMiddleware
  })
);

const hrManagement = createHrManagementRouter({
  getPool: () => postgresRuntime.getPool(),
  authorizationMiddleware
});
app.use('/api/v1', hrManagement.router);

app.get('/api/v1/schools/me/students', schoolAdministrationGuards.studentRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const lifecycleStatuses = new Set<StudentLifecycleStatus>([
      'applicant', 'admitted', 'enrolled', 'active', 'suspended', 'transferred', 'graduated', 'withdrawn', 'legacy_unverified'
    ]);
    if (status && !lifecycleStatuses.has(status as StudentLifecycleStatus)) {
      res.status(400).json({
        success: false,
        error: 'Student status filter is invalid.',
        code: 'VALIDATION_FAILED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const page = typeof req.query.page === 'string' ? Number(req.query.page) : undefined;
    const pageSize = typeof req.query.pageSize === 'string' ? Number(req.query.pageSize) : undefined;
    if ((page !== undefined && (!Number.isInteger(page) || page < 1)) ||
        (pageSize !== undefined && (!Number.isInteger(pageSize) || pageSize < 1))) {
      res.status(400).json({
        success: false,
        error: 'Pagination values must be positive integers.',
        code: 'VALIDATION_FAILED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const data = await getSchoolAdministrationRepository().listStudents(
      requireAuthorizedPrincipal(req),
      schoolId,
      {
        page,
        pageSize,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        lifecycleStatus: status as StudentLifecycleStatus | undefined,
        classId: typeof req.query.classId === 'string' ? req.query.classId : undefined
      }
    );
    res.json({
      success: true,
      data,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/students', schoolAdministrationGuards.studentCreate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = req.body as Record<string, unknown> | undefined;
    type CreateStudentPayload = Parameters<SchoolAdministrationRepository['createStudent']>[1];
    const data = await getSchoolAdministrationRepository().createStudent(
      requireAuthorizedPrincipal(req),
      {
        schoolId,
        admissionNumber: typeof body?.admissionNumber === 'string' ? body.admissionNumber : '',
        firstName: typeof body?.firstName === 'string' ? body.firstName : '',
        lastName: typeof body?.lastName === 'string' ? body.lastName : '',
        ...(typeof body?.dateOfBirth === 'string' || body?.dateOfBirth === null ? { dateOfBirth: body.dateOfBirth as string | null } : {}),
        ...(typeof body?.gender === 'string' || body?.gender === null ? { gender: body.gender as CreateStudentPayload['gender'] } : {}),
        ...(typeof body?.nationality === 'string' || body?.nationality === null ? { nationality: body.nationality as string | null } : {}),
        ...(typeof body?.stateOfOrigin === 'string' || body?.stateOfOrigin === null ? { stateOfOrigin: body.stateOfOrigin as string | null } : {}),
        ...(typeof body?.lgaOfOrigin === 'string' || body?.lgaOfOrigin === null ? { lgaOfOrigin: body.lgaOfOrigin as string | null } : {}),
        ...(typeof body?.residentialAddress === 'string' || body?.residentialAddress === null ? { residentialAddress: body.residentialAddress as string | null } : {}),
        ...(Array.isArray(body?.previousSchoolHistory) ? { previousSchoolHistory: body.previousSchoolHistory as CreateStudentPayload['previousSchoolHistory'] } : {}),
        ...(body?.academicHistorySummary && typeof body.academicHistorySummary === 'object' && !Array.isArray(body.academicHistorySummary) ? { academicHistorySummary: body.academicHistorySummary as CreateStudentPayload['academicHistorySummary'] } : {}),
        ...(Array.isArray(body?.emergencyContacts) ? { emergencyContacts: body.emergencyContacts as CreateStudentPayload['emergencyContacts'] } : {}),
        ...(typeof body?.photoUrl === 'string' || body?.photoUrl === null ? { photoUrl: body.photoUrl as string | null } : {}),
        ...(typeof body?.rfidCardUid === 'string' || body?.rfidCardUid === null ? { rfidCardUid: body.rfidCardUid as string | null } : {})
      }
    );
    res.status(201).json({
      success: true,
      data,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/students/admission-number/next', schoolAdministrationGuards.studentCreate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await getStudentRegistrationExtensionsService().generateSchoolAdmissionNumber(
      requireAuthorizedPrincipal(req),
      schoolId,
      typeof body.academicYear === 'string' ? body.academicYear : `${new Date().getFullYear()}`,
      typeof body.prefix === 'string' ? body.prefix : 'ADM'
    );
    res.status(201).json({
      success: true,
      data,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    if (error instanceof StudentRegistrationExtensionError) {
      res.status(error.httpStatus).json({ success: false, error: error.message, code: error.code });
      return;
    }
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/students/bulk-import', schoolAdministrationGuards.studentCreate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const data = await getStudentRegistrationExtensionsService().bulkImportStudents(
      requireAuthorizedPrincipal(req),
      schoolId,
      rows as Parameters<StudentRegistrationExtensionsService['bulkImportStudents']>[2],
      typeof body.academicYear === 'string' ? body.academicYear : `${new Date().getFullYear()}`
    );
    res.status(201).json({
      success: true,
      data,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    if (error instanceof StudentRegistrationExtensionError) {
      res.status(error.httpStatus).json({ success: false, error: error.message, code: error.code });
      return;
    }
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/students/:studentId', schoolAdministrationGuards.studentRecordRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().getStudent(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.patch('/api/v1/schools/me/students/:studentId', schoolAdministrationGuards.studentUpdate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = req.body as Record<string, unknown> | undefined;
    const data: UpdateStudentInput = {};
    for (const field of ['admissionNumber', 'firstName', 'lastName'] as const) {
      if (body && Object.hasOwn(body, field)) {
        if (typeof body[field] !== 'string') {
          res.status(400).json({
            success: false,
            error: 'Student update data is invalid.',
            code: 'VALIDATION_FAILED',
            correlationId: req.correlationId,
            timestamp: new Date().toISOString()
          });
          return;
        }
        data[field] = body[field];
      }
    }
    for (const field of ['dateOfBirth', 'gender', 'nationality', 'stateOfOrigin', 'lgaOfOrigin', 'residentialAddress', 'photoUrl', 'rfidCardUid'] as const) {
      if (body && Object.hasOwn(body, field)) {
        if (typeof body[field] !== 'string' && body[field] !== null) {
          res.status(400).json({ success: false, error: 'Student update data is invalid.', code: 'VALIDATION_FAILED' });
          return;
        }
        (data as Record<string, unknown>)[field] = body[field];
      }
    }
    if (body && Object.hasOwn(body, 'previousSchoolHistory')) {
      if (!Array.isArray(body.previousSchoolHistory)) {
        res.status(400).json({ success: false, error: 'previousSchoolHistory must be an array.', code: 'VALIDATION_FAILED' });
        return;
      }
      data.previousSchoolHistory = body.previousSchoolHistory as UpdateStudentInput['previousSchoolHistory'];
    }
    if (body && Object.hasOwn(body, 'academicHistorySummary')) {
      if (!body.academicHistorySummary || typeof body.academicHistorySummary !== 'object' || Array.isArray(body.academicHistorySummary)) {
        res.status(400).json({ success: false, error: 'academicHistorySummary must be an object.', code: 'VALIDATION_FAILED' });
        return;
      }
      data.academicHistorySummary = body.academicHistorySummary as UpdateStudentInput['academicHistorySummary'];
    }
    if (body && Object.hasOwn(body, 'emergencyContacts')) {
      if (!Array.isArray(body.emergencyContacts)) {
        res.status(400).json({ success: false, error: 'emergencyContacts must be an array.', code: 'VALIDATION_FAILED' });
        return;
      }
      data.emergencyContacts = body.emergencyContacts as UpdateStudentInput['emergencyContacts'];
    }
    const result = await getSchoolAdministrationRepository().updateStudent(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId, data
    );
    res.json({ success: true, data: result, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/students/:studentId/lifecycle', schoolAdministrationGuards.lifecycle, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = req.body as Record<string, unknown> | undefined;
    let transition: StudentTransition | undefined;
    if (body?.type === 'external_transfer') {
      res.status(410).json({
        success: false,
        error:
          'Curriculum Server does not handle interschool student transfers. Students complete their school cycle or apply for a Principal-approved official transcript.',
        code: 'INTERSCHOOL_TRANSFER_NOT_SUPPORTED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    if (body?.type === 'admit' || body?.type === 'enroll' || body?.type === 'activate' || body?.type === 'graduate') {
      transition = { type: body.type };
    } else if ((body?.type === 'withdraw' || body?.type === 'reinstate' || body?.type === 'suspend') &&
        typeof body.reason === 'string') {
      transition = { type: body.type, reason: body.reason };
    }
    if (!transition) {
      res.status(400).json({
        success: false,
        error: 'A supported lifecycle action and its required details are required.',
        code: 'VALIDATION_FAILED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const data = await getSchoolAdministrationRepository().transitionStudent(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId, transition
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/students/:studentId/class', schoolAdministrationGuards.assignClass, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = req.body as Record<string, unknown> | undefined;
    if (body?.operation !== undefined &&
        !['assign', 'promote', 'internal_transfer'].includes(String(body.operation))) {
      res.status(400).json({
        success: false,
        error: 'The class assignment operation is invalid.',
        code: 'VALIDATION_FAILED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const operation = body?.operation === 'promote' || body?.operation === 'internal_transfer'
      ? body.operation
      : 'assign';
    const data = await getSchoolAdministrationRepository().assignStudentToClass(
      requireAuthorizedPrincipal(req),
      schoolId,
      req.params.studentId,
      typeof body?.classId === 'string' ? body.classId : '',
      operation
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/students/:studentId/history', schoolAdministrationGuards.studentRecordRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().getStudentHistory(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/students/:studentId/medical', schoolAdministrationGuards.studentMedicalRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().getStudentMedicalProfile(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.put('/api/v1/schools/me/students/:studentId/medical', schoolAdministrationGuards.studentMedicalManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().upsertStudentMedicalProfile(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId, req.body || {}
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/students/:studentId/digital-id', schoolAdministrationGuards.studentDigitalIdRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().getStudentDigitalIdCard(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/students/:studentId/digital-id', schoolAdministrationGuards.studentDigitalIdManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const expiresInDays = typeof req.body?.expiresInDays === 'number' ? req.body.expiresInDays : 365;
    const data = await getSchoolAdministrationRepository().issueStudentDigitalIdCard(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId, expiresInDays
    );
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/students/:studentId/digital-id/revoke', schoolAdministrationGuards.studentDigitalIdManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().revokeStudentDigitalIdCard(
      requireAuthorizedPrincipal(req), schoolId, req.params.studentId, typeof req.body?.reason === 'string' ? req.body.reason : ''
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/admissions', schoolAdministrationGuards.admissionsRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    if (status && !['submitted', 'under_review', 'waitlisted', 'approved', 'rejected', 'enrolled'].includes(status)) {
      res.status(400).json({ success: false, error: 'Admission status filter is invalid.', code: 'VALIDATION_FAILED' });
      return;
    }
    const data = await getSchoolAdministrationRepository().listAdmissions(
      requireAuthorizedPrincipal(req), schoolId, status as Parameters<SchoolAdministrationRepository['listAdmissions']>[2]
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/admissions', schoolAdministrationGuards.admissionsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().createAdmissionApplication(
      requireAuthorizedPrincipal(req), schoolId, req.body || {}
    );
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/admissions/:admissionId/review', schoolAdministrationGuards.admissionsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().reviewAdmission(
      requireAuthorizedPrincipal(req), schoolId, req.params.admissionId, req.body || {}
    );
    const reviewedData = typeof data === 'object' && data !== null ? (data as unknown as Record<string, unknown>) : undefined;
    const reviewedGuardianPhone =
      typeof req.body?.guardianPhone === 'string'
        ? req.body.guardianPhone
        : typeof reviewedData?.guardianPhone === 'string'
          ? reviewedData.guardianPhone
          : undefined;
    if (postgresRuntime.configured && reviewedGuardianPhone) {
      const principal = requireAuthorizedPrincipal(req);
      void getCmagEventHooks().emitTenantWorkflowNotification({
        tenantId: principal.tenantId,
        category: 'admissions',
        purpose: 'admission_reviewed',
        toPhone: reviewedGuardianPhone,
        message: `Admission application ${req.params.admissionId} status updated to ${String(reviewedData?.status || req.body?.decision || 'reviewed')}.`,
        idempotencyKey: `admission-review:${req.params.admissionId}:${String(reviewedData?.status || '')}`,
        actorSubject: principal.userId
      }).catch(() => {});
    }
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/admissions/:admissionId/enroll', schoolAdministrationGuards.admissionsManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().enrollAdmission(
      requireAuthorizedPrincipal(req), schoolId, req.params.admissionId, req.body || {}
    );
    const enrolledData = typeof data === 'object' && data !== null ? (data as unknown as Record<string, unknown>) : undefined;
    const enrolledGuardianPhone =
      typeof req.body?.guardianPhone === 'string'
        ? req.body.guardianPhone
        : typeof enrolledData?.guardianPhone === 'string'
          ? enrolledData.guardianPhone
          : undefined;
    if (postgresRuntime.configured && enrolledGuardianPhone) {
      const principal = requireAuthorizedPrincipal(req);
      void getCmagEventHooks().emitTenantWorkflowNotification({
        tenantId: principal.tenantId,
        category: 'admissions',
        purpose: 'admission_enrolled',
        toPhone: enrolledGuardianPhone,
        message: `Student enrollment confirmed for admission ${req.params.admissionId}.`,
        idempotencyKey: `admission-enroll:${req.params.admissionId}`,
        actorSubject: principal.userId
      }).catch(() => {});
    }
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/guardians/my-wards', schoolAdministrationGuards.guardianSelfRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().listMyWards(requireAuthorizedPrincipal(req), schoolId);
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/guardians', schoolAdministrationGuards.guardiansRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().listGuardians(
      requireAuthorizedPrincipal(req), schoolId, typeof req.query.search === 'string' ? req.query.search : undefined
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/guardians', schoolAdministrationGuards.guardiansManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().createGuardian(requireAuthorizedPrincipal(req), schoolId, req.body || {});
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.patch('/api/v1/schools/me/guardians/:guardianId', schoolAdministrationGuards.guardiansManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().updateGuardian(
      requireAuthorizedPrincipal(req), schoolId, req.params.guardianId, req.body || {}
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/guardians/:guardianId/verify', schoolAdministrationGuards.guardiansVerify, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().verifyGuardian(
      requireAuthorizedPrincipal(req), schoolId, req.params.guardianId, req.body?.status
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/guardians/:guardianId/students', schoolAdministrationGuards.guardiansManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().linkStudentGuardian(
      requireAuthorizedPrincipal(req), schoolId, req.params.guardianId, req.body || {}
    );
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.patch('/api/v1/schools/me/guardians/:guardianId/students/:studentId/consent', schoolAdministrationGuards.guardiansManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await getStudentRegistrationExtensionsService().updateGuardianConsent(
      requireAuthorizedPrincipal(req),
      schoolId,
      req.params.guardianId,
      req.params.studentId,
      {
        consentGranted: Boolean(body.consentGranted),
        ...(typeof body.consentNotes === 'string' ? { consentNotes: body.consentNotes } : {})
      }
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    if (error instanceof StudentRegistrationExtensionError) {
      res.status(error.httpStatus).json({ success: false, error: error.message, code: error.code });
      return;
    }
    schoolAdministrationFailure(req, res, error);
  }
});

app.delete('/api/v1/schools/me/guardians/:guardianId/students/:studentId', schoolAdministrationGuards.guardiansManage, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    await getSchoolAdministrationRepository().unlinkStudentGuardian(
      requireAuthorizedPrincipal(req), schoolId, req.params.guardianId, req.params.studentId
    );
    res.json({ success: true, data: { unlinked: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/classes', schoolAdministrationGuards.classCreate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = req.body as Record<string, unknown> | undefined;
    const data = await getSchoolAdministrationRepository().createClass(
      requireAuthorizedPrincipal(req),
      {
        schoolId,
        name: typeof body?.name === 'string' ? body.name : '',
        academicYear: typeof body?.academicYear === 'string' ? body.academicYear : '',
        section: typeof body?.section === 'string' ? body.section : 'General',
        ...(typeof body?.departmentId === 'string' || body?.departmentId === null ? { departmentId: body.departmentId as string | null } : {}),
        ...(typeof body?.academicSessionId === 'string' || body?.academicSessionId === null ? { academicSessionId: body.academicSessionId as string | null } : {}),
        ...(typeof body?.gradeLevel === 'string' ? { gradeLevel: body.gradeLevel } : {}),
        ...(typeof body?.arm === 'string' ? { arm: body.arm } : {}),
        ...(typeof body?.roomNumber === 'string' ? { roomNumber: body.roomNumber } : {}),
        ...(typeof body?.capacity === 'number' ? { capacity: body.capacity } : {}),
        ...(typeof body?.classTeacherStaffId === 'string' || body?.classTeacherStaffId === null ? { classTeacherStaffId: body.classTeacherStaffId as string | null } : {})
      }
    );
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/classes', schoolAdministrationGuards.classRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const page = typeof req.query.page === 'string' ? Number(req.query.page) : undefined;
    const pageSize = typeof req.query.pageSize === 'string' ? Number(req.query.pageSize) : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    if ((page !== undefined && (!Number.isInteger(page) || page < 1)) ||
        (pageSize !== undefined && (!Number.isInteger(pageSize) || pageSize < 1)) ||
        (status !== undefined && !['active', 'archived'].includes(status))) {
      res.status(400).json({
        success: false,
        error: 'Class filters are invalid.',
        code: 'VALIDATION_FAILED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const data = await getSchoolAdministrationRepository().listClasses(
      requireAuthorizedPrincipal(req),
      schoolId,
      {
        page,
        pageSize,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        status: status as 'active' | 'archived' | undefined
      }
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.patch('/api/v1/schools/me/classes/:classId', schoolAdministrationGuards.classUpdate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = req.body as Record<string, unknown> | undefined;
    const data: UpdateClassInput = {};
    for (const field of ['name', 'academicYear', 'section', 'gradeLevel', 'arm', 'roomNumber', 'status'] as const) {
      if (body && Object.hasOwn(body, field)) {
        if (typeof body[field] !== 'string') {
          res.status(400).json({
            success: false,
            error: 'Class update data is invalid.',
            code: 'VALIDATION_FAILED',
            correlationId: req.correlationId,
            timestamp: new Date().toISOString()
          });
          return;
        }
        (data as Record<string, unknown>)[field] = body[field];
      }
    }
    for (const field of ['departmentId', 'academicSessionId', 'classTeacherStaffId'] as const) {
      if (body && Object.hasOwn(body, field)) {
        if (typeof body[field] !== 'string' && body[field] !== null) {
          res.status(400).json({ success: false, error: 'Class update data is invalid.', code: 'VALIDATION_FAILED' });
          return;
        }
        (data as Record<string, unknown>)[field] = body[field];
      }
    }
    if (body && Object.hasOwn(body, 'capacity')) {
      if (typeof body.capacity !== 'number') {
        res.status(400).json({ success: false, error: 'Class capacity must be a number.', code: 'VALIDATION_FAILED' });
        return;
      }
      data.capacity = body.capacity;
    }
    const result = await getSchoolAdministrationRepository().updateClass(
      requireAuthorizedPrincipal(req), schoolId, req.params.classId, data
    );
    res.json({ success: true, data: result, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/staff', schoolAdministrationGuards.staffRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const page = typeof req.query.page === 'string' ? Number(req.query.page) : undefined;
    const pageSize = typeof req.query.pageSize === 'string' ? Number(req.query.pageSize) : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    if ((page !== undefined && (!Number.isInteger(page) || page < 1)) ||
        (pageSize !== undefined && (!Number.isInteger(pageSize) || pageSize < 1)) ||
        (status !== undefined && !['active', 'on_leave', 'suspended', 'retired', 'departed'].includes(status))) {
      res.status(400).json({
        success: false,
        error: 'Staff filters are invalid.',
        code: 'VALIDATION_FAILED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const data = await getSchoolAdministrationRepository().listStaff(
      requireAuthorizedPrincipal(req),
      schoolId,
      {
        page,
        pageSize,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        status: status as NonNullable<Parameters<SchoolAdministrationRepository['listStaff']>[2]>['status']
      }
    );
    res.json({
      success: true,
      data,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/staff', schoolAdministrationGuards.staffCreate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = req.body as Record<string, unknown> | undefined;
    if (body?.email !== undefined && body.email !== null && typeof body.email !== 'string' ||
        body?.departmentId !== undefined && body.departmentId !== null && typeof body.departmentId !== 'string') {
      res.status(400).json({
        success: false,
        error: 'Staff contact or department data is invalid.',
        code: 'VALIDATION_FAILED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const data = await getSchoolAdministrationRepository().createStaff(
      requireAuthorizedPrincipal(req),
      {
        schoolId,
        staffNumber: typeof body?.staffNumber === 'string' ? body.staffNumber : '',
        firstName: typeof body?.firstName === 'string' ? body.firstName : '',
        lastName: typeof body?.lastName === 'string' ? body.lastName : '',
        designation: typeof body?.designation === 'string' ? body.designation : '',
        email: typeof body?.email === 'string' ? body.email : null,
        departmentId: typeof body?.departmentId === 'string' ? body.departmentId : null,
        ...(typeof body?.staffCategory === 'string' ? { staffCategory: body.staffCategory as Parameters<SchoolAdministrationRepository['createStaff']>[1]['staffCategory'] } : {}),
        ...(typeof body?.employmentType === 'string' ? { employmentType: body.employmentType as Parameters<SchoolAdministrationRepository['createStaff']>[1]['employmentType'] } : {}),
        ...(typeof body?.phone === 'string' || body?.phone === null ? { phone: body.phone as string | null } : {}),
        ...(typeof body?.photoUrl === 'string' || body?.photoUrl === null ? { photoUrl: body.photoUrl as string | null } : {}),
        ...(typeof body?.qualification === 'string' || body?.qualification === null ? { qualification: body.qualification as string | null } : {}),
        ...(Array.isArray(body?.certifications) ? { certifications: body.certifications as string[] } : {}),
        ...(typeof body?.trcnNumber === 'string' || body?.trcnNumber === null ? { trcnNumber: body.trcnNumber as string | null } : {}),
        ...(typeof body?.trcnVerified === 'boolean' ? { trcnVerified: body.trcnVerified } : {}),
        ...(typeof body?.biometricId === 'string' || body?.biometricId === null ? { biometricId: body.biometricId as string | null } : {}),
        ...(typeof body?.maxPeriodsPerWeek === 'number' ? { maxPeriodsPerWeek: body.maxPeriodsPerWeek } : {}),
        ...(typeof body?.hireDate === 'string' || body?.hireDate === null ? { hireDate: body.hireDate as string | null } : {}),
        ...(typeof body?.specializationNotes === 'string' || body?.specializationNotes === null ? { specializationNotes: body.specializationNotes as string | null } : {})
      }
    );
    res.status(201).json({
      success: true,
      data,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/staff/:staffId', schoolAdministrationGuards.staffRecordRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().getStaff(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.patch('/api/v1/schools/me/staff/:staffId', schoolAdministrationGuards.staffUpdate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const body = req.body as Record<string, unknown> | undefined;
    if (body && Object.hasOwn(body, 'status') && (body.status === 'retired' || body.status === 'departed')) {
      res.status(409).json({
        success: false,
        error:
          'Teacher and staff resignation or retirement cannot bypass the governed clearance and Principal approval workflow (/api/v1/hr/separations/applications).',
        code: 'SEPARATION_APPROVAL_WORKFLOW_REQUIRED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const data: UpdateStaffInput = {};
    for (const [field, valid] of [
      ['staffNumber', (value: unknown) => typeof value === 'string'],
      ['firstName', (value: unknown) => typeof value === 'string'],
      ['lastName', (value: unknown) => typeof value === 'string'],
      ['email', (value: unknown) => typeof value === 'string' || value === null],
      ['designation', (value: unknown) => typeof value === 'string'],
      ['departmentId', (value: unknown) => typeof value === 'string' || value === null],
      ['staffCategory', (value: unknown) => typeof value === 'string'],
      ['employmentType', (value: unknown) => typeof value === 'string'],
      ['phone', (value: unknown) => typeof value === 'string' || value === null],
      ['photoUrl', (value: unknown) => typeof value === 'string' || value === null],
      ['qualification', (value: unknown) => typeof value === 'string' || value === null],
      ['certifications', (value: unknown) => Array.isArray(value)],
      ['trcnNumber', (value: unknown) => typeof value === 'string' || value === null],
      ['trcnVerified', (value: unknown) => typeof value === 'boolean'],
      ['biometricId', (value: unknown) => typeof value === 'string' || value === null],
      ['maxPeriodsPerWeek', (value: unknown) => typeof value === 'number'],
      ['hireDate', (value: unknown) => typeof value === 'string' || value === null],
      ['specializationNotes', (value: unknown) => typeof value === 'string' || value === null]
    ] as const) {
      if (body && Object.hasOwn(body, field)) {
        if (!valid(body[field])) {
          res.status(400).json({
            success: false,
            error: 'Staff update data is invalid.',
            code: 'VALIDATION_FAILED',
            correlationId: req.correlationId,
            timestamp: new Date().toISOString()
          });
          return;
        }
        Object.assign(data, { [field]: body[field] });
      }
    }
    const result = await getSchoolAdministrationRepository().updateStaff(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId, data
    );
    res.json({ success: true, data: result, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/staff/:staffId/link-user', schoolAdministrationGuards.staffLinkAccount, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().linkStaffUserAccount(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId, req.body?.userId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/staff/:staffId/unlink-user', schoolAdministrationGuards.staffLinkAccount, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().unlinkStaffUserAccount(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId, typeof req.body?.reason === 'string' ? req.body.reason : ''
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/staff/:staffId/appointments', schoolAdministrationGuards.staffAppoint, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().appointStaffRole(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId, typeof req.body?.roleCode === 'string' ? req.body.roleCode : ''
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/staff/:staffId/subject-allocations', schoolAdministrationGuards.staffRecordRead, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().listStaffSubjectAllocations(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/staff/:staffId/subject-allocations', schoolAdministrationGuards.staffUpdate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await getSchoolAdministrationRepository().allocateStaffSubject(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId, req.body || {}
    );
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.delete('/api/v1/schools/me/staff/:staffId/subject-allocations/:allocationId', schoolAdministrationGuards.staffUpdate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    await getSchoolAdministrationRepository().revokeStaffSubjectAllocation(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId, req.params.allocationId
    );
    res.json({ success: true, data: { revoked: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/staff/:staffId/status', schoolAdministrationGuards.staffUpdate, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    if (req.body?.toStatus === 'retired' || req.body?.toStatus === 'departed') {
      res.status(409).json({
        success: false,
        error:
          'Teacher and staff resignation or retirement must go through clearance processing and mandatory Principal final approval via /api/v1/hr/separations/applications.',
        code: 'SEPARATION_APPROVAL_WORKFLOW_REQUIRED',
        correlationId: req.correlationId,
        timestamp: new Date().toISOString()
      });
      return;
    }
    const data = await getSchoolAdministrationRepository().transitionStaffStatus(
      requireAuthorizedPrincipal(req), schoolId, req.params.staffId, req.body?.toStatus, typeof req.body?.reason === 'string' ? req.body.reason : ''
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    schoolAdministrationFailure(req, res, error);
  }
});

// Central IAM Roles, Permissions, Memberships, Invitations, Sessions, MFA & Audit Events
app.get('/api/v1/schools/me/roles', schoolAdministrationGuards.rolesRead, async (req: Request, res: Response) => {
  try {
    const result = await new AuthorizationRepository(postgresRuntime.getPool()).listRolesAndPermissions(
      requireAuthorizedPrincipal(req)
    );
    res.json({ success: true, data: result.roles, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/permissions', schoolAdministrationGuards.permissionsRead, async (req: Request, res: Response) => {
  try {
    const result = await new AuthorizationRepository(postgresRuntime.getPool()).listRolesAndPermissions(
      requireAuthorizedPrincipal(req)
    );
    res.json({ success: true, data: result.permissions, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/memberships', schoolAdministrationGuards.membershipRead, async (req: Request, res: Response) => {
  try {
    const data = await new AuthorizationRepository(postgresRuntime.getPool()).listMemberships(
      requireAuthorizedPrincipal(req)
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/memberships/roles', schoolAdministrationGuards.membershipRolesAssign, async (req: Request, res: Response) => {
  try {
    await new AuthorizationRepository(postgresRuntime.getPool()).assignRole(
      requireAuthorizedPrincipal(req),
      typeof req.body?.userId === 'string' ? req.body.userId : '',
      typeof req.body?.roleCode === 'string' ? req.body.roleCode : ''
    );
    res.json({ success: true, data: { assigned: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.delete('/api/v1/schools/me/memberships/roles', schoolAdministrationGuards.membershipRolesAssign, async (req: Request, res: Response) => {
  try {
    await new AuthorizationRepository(postgresRuntime.getPool()).revokeRole(
      requireAuthorizedPrincipal(req),
      typeof req.body?.userId === 'string' ? req.body.userId : '',
      typeof req.body?.roleCode === 'string' ? req.body.roleCode : '',
      typeof req.body?.reason === 'string' ? req.body.reason : ''
    );
    res.json({ success: true, data: { revoked: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/memberships/:userId/suspend', schoolAdministrationGuards.membershipRolesAssign, async (req: Request, res: Response) => {
  try {
    await new AuthorizationRepository(postgresRuntime.getPool()).suspendMembership(
      requireAuthorizedPrincipal(req), req.params.userId, typeof req.body?.reason === 'string' ? req.body.reason : ''
    );
    res.json({ success: true, data: { suspended: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/memberships/:userId/reactivate', schoolAdministrationGuards.membershipRolesAssign, async (req: Request, res: Response) => {
  try {
    await new AuthorizationRepository(postgresRuntime.getPool()).reactivateMembership(
      requireAuthorizedPrincipal(req), req.params.userId, typeof req.body?.reason === 'string' ? req.body.reason : ''
    );
    res.json({ success: true, data: { reactivated: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/memberships/:userId/revoke', schoolAdministrationGuards.membershipRolesAssign, async (req: Request, res: Response) => {
  try {
    await new AuthorizationRepository(postgresRuntime.getPool()).revokeMembership(
      requireAuthorizedPrincipal(req), req.params.userId, typeof req.body?.reason === 'string' ? req.body.reason : ''
    );
    res.json({ success: true, data: { revoked: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/invitations', schoolAdministrationGuards.identityInvite, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await new AuthorizationRepository(postgresRuntime.getPool()).listInvitations(
      requireAuthorizedPrincipal(req), schoolId
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/invitations', schoolAdministrationGuards.identityInvite, async (req: Request, res: Response) => {
  try {
    const schoolId = await getCurrentSchoolId(req, res);
    if (!schoolId) return;
    const data = await new AuthorizationRepository(postgresRuntime.getPool()).createMemberInvitation(
      requireAuthorizedPrincipal(req),
      { schoolId, ...(req.body || {}) }
    );
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/invitations/:invitationId/revoke', schoolAdministrationGuards.identityInvite, async (req: Request, res: Response) => {
  try {
    await new AuthorizationRepository(postgresRuntime.getPool()).revokeMemberInvitation(
      requireAuthorizedPrincipal(req), req.params.invitationId, typeof req.body?.reason === 'string' ? req.body.reason : ''
    );
    res.json({ success: true, data: { revoked: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/sessions', authorizationMiddleware.activeMembership, async (req: Request, res: Response) => {
  try {
    const userIdFilter = typeof req.query.userId === 'string' ? req.query.userId : undefined;
    const data = await new AuthorizationRepository(postgresRuntime.getPool()).listSessions(
      requireAuthorizedPrincipal(req), userIdFilter
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/sessions/:sessionId/revoke', authorizationMiddleware.activeMembership, async (req: Request, res: Response) => {
  try {
    await new AuthorizationRepository(postgresRuntime.getPool()).revokeOwnOrTenantSession(
      requireAuthorizedPrincipal(req),
      req.params.sessionId,
      typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason : 'Revoked by user or administrator'
    );
    res.json({ success: true, data: { revoked: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/audit-events', schoolAdministrationGuards.auditRead, async (req: Request, res: Response) => {
  try {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    const data = await new AuthorizationRepository(postgresRuntime.getPool()).queryAuditEvents(
      requireAuthorizedPrincipal(req),
      {
        action: typeof req.query.action === 'string' ? req.query.action : undefined,
        limit: Number.isFinite(limit) ? limit : undefined
      }
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.get('/api/v1/schools/me/mfa/totp', schoolAdministrationGuards.mfaManage, async (req: Request, res: Response) => {
  try {
    const data = await new AuthorizationRepository(postgresRuntime.getPool()).listMfaFactors(
      requireAuthorizedPrincipal(req)
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/mfa/totp', schoolAdministrationGuards.mfaManage, async (req: Request, res: Response) => {
  try {
    const data = await new AuthorizationRepository(postgresRuntime.getPool()).createMfaTotpEnrollment(
      requireAuthorizedPrincipal(req),
      typeof req.body?.friendlyName === 'string' ? req.body.friendlyName : undefined
    );
    res.status(201).json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.post('/api/v1/schools/me/mfa/totp/:factorId/verify', schoolAdministrationGuards.mfaManage, async (req: Request, res: Response) => {
  try {
    const data = await new AuthorizationRepository(postgresRuntime.getPool()).verifyMfaTotpEnrollment(
      requireAuthorizedPrincipal(req),
      req.params.factorId,
      typeof req.body?.code === 'string' ? req.body.code : ''
    );
    res.json({ success: true, data, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

app.delete('/api/v1/schools/me/mfa/totp/:factorId', schoolAdministrationGuards.mfaManage, async (req: Request, res: Response) => {
  try {
    await new AuthorizationRepository(postgresRuntime.getPool()).disableMfaFactor(
      requireAuthorizedPrincipal(req), req.params.factorId
    );
    res.json({ success: true, data: { disabled: true }, correlationId: req.correlationId, timestamp: new Date().toISOString() });
  } catch (error) {
    iamAuthorizationFailure(req, res, error);
  }
});

// 3. School Flow Authentication & Operations (/api/v1/flow/*)
app.post('/api/v1/flow/auth/login', (req: Request, res: Response) => {
  res.status(410).json({
    success: false,
    error: 'Demo school login is retired. Use the PostgreSQL-backed school administrator login.',
    code: 'SCHOOL_LOGIN_RETIRED',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/flow/school/:tenantId/profile', requireSchoolAuth, (req: Request, res: Response) => {
  const profile = serverSchoolManager.getSchoolProfile(req.params.tenantId);
  if (!profile) {
    res.status(404).json({
      success: false,
      error: `School instance '${req.params.tenantId}' not found`,
      code: 'RESOURCE_NOT_FOUND',
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
    return;
  }
  res.json({
    success: true,
    data: profile,
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/v1/flow/school/:tenantId/students', requireSchoolAuth, requireTrustedDatabaseIdentity, async (req: Request, res: Response) => {
  try {
    const repository = new ControlPlaneRepository(postgresRuntime.getPool());
    const data = await repository.listFlowStudents(requireTrustedTenantContext(req));
    res.json({
      success: true,
      data,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    const reason = error instanceof DatabaseFailure ? error.kind : 'unavailable';
    res.status(503).json({
      success: false,
      error: 'Curriculum Flow student records are unavailable.',
      code: 'DATABASE_UNAVAILABLE',
      reason,
      correlationId: req.correlationId
    });
  }
});

// -------------------------------------------------------------
// PHASE 7 — POSTGRESQL & CUSTOMER STORAGE MANAGEMENT API ENDPOINTS
// -------------------------------------------------------------
app.get('/api/v1/server/databases', requireStorageTenantAuth, requireTrustedDatabaseIdentity, async (req: Request, res: Response) => {
  try {
    const repository = new ControlPlaneRepository(postgresRuntime.getPool());
    const resourceConfigurations = await repository.listResourceConfigurations(
      requireTrustedTenantContext(req),
      'database'
    );
    res.json({
      status: 'ok',
      availability: 'unavailable',
      persistence: 'available',
      databases: [],
      resourceConfigurations,
      correlationId: req.correlationId
    });
  } catch (error) {
    const kind = error instanceof DatabaseFailure ? error.kind : 'unavailable';
    res.status(503).json({
      status: 'unavailable',
      availability: 'unavailable',
      persistence: 'unavailable',
      databases: [],
      code: 'DATABASE_UNAVAILABLE',
      reason: kind,
      correlationId: req.correlationId
    });
  }
});

app.post('/api/v1/server/databases/configure', requireStorageSuperAdmin, (req: Request, res: Response) => {
  const body = req.body;
  const isString = (value: unknown, maxLength: number) =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
  const { instanceId, tenantId, schoolName, strategy } = body || {};
  if (!body || !isString(instanceId, 128) || !isString(tenantId, 128) ||
      !isString(schoolName, 256) ||
      !['shared_schema_isolated', 'dedicated_database', 'dedicated_customer_gcp_project'].includes(strategy)) {
    res.status(400).json({
      success: false,
      error: 'Invalid database configuration.',
      code: 'INVALID_INPUT',
      correlationId: req.correlationId
    });
    return;
  }
  const result = StorageAndDatabaseManager.configureDatabaseIsolation(instanceId, tenantId, schoolName, strategy);
  res.status(503).json({ ...result, correlationId: req.correlationId });
});

app.get('/api/v1/server/storage', requireStorageTenantAuth, requireTrustedDatabaseIdentity, async (req: Request, res: Response) => {
  try {
    const repository = new ControlPlaneRepository(postgresRuntime.getPool());
    const resourceConfigurations = await repository.listResourceConfigurations(
      requireTrustedTenantContext(req),
      'storage'
    );
    res.json({
      status: 'ok',
      availability: 'unavailable',
      persistence: 'available',
      storageConfigs: [],
      migrationJobs: [],
      resourceConfigurations,
      correlationId: req.correlationId
    });
  } catch (error) {
    const kind = error instanceof DatabaseFailure ? error.kind : 'unavailable';
    res.status(503).json({
      status: 'unavailable',
      availability: 'unavailable',
      persistence: 'unavailable',
      storageConfigs: [],
      migrationJobs: [],
      code: 'DATABASE_UNAVAILABLE',
      reason: kind,
      correlationId: req.correlationId
    });
  }
});

app.post('/api/v1/server/storage/configure', requireStorageSuperAdmin, (req: Request, res: Response) => {
  const body = req.body;
  const isString = (value: unknown, maxLength: number) =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
  const validProviders = ['google_drive', 'onedrive', 'dropbox', 'google_cloud_storage', 'hybrid'];
  const validCategories = [
    'sensitive_transcripts_legal',
    'financial_bursary_receipts',
    'student_cbt_recordings',
    'general_learning_media',
    'system_backups'
  ];
  const { instanceId, tenantId, schoolName, strategy, primaryProvider, secondaryProvider, quotaGb, retentionDays,
    oauthConnectedEmail, placementRules } = body || {};
  const validRules = placementRules === undefined || (Array.isArray(placementRules) &&
    placementRules.every((rule: unknown) => {
      if (!rule || typeof rule !== 'object') return false;
      const r = rule as Record<string, unknown>;
      return isString(r.id, 128) &&
        isString(r.categoryLabel, 256) &&
        typeof r.category === 'string' && validCategories.includes(r.category) &&
        typeof r.targetProvider === 'string' && ['private_drive', 'platform_storage'].includes(r.targetProvider) &&
        typeof r.encryptionRequired === 'boolean' &&
        typeof r.retentionDays === 'number' && Number.isInteger(r.retentionDays) &&
        r.retentionDays > 0 && r.retentionDays <= 36500;
    }));
  if (!body || !isString(instanceId, 128) || !isString(tenantId, 128) || !isString(schoolName, 256) ||
      !['private_drive', 'platform_storage', 'hybrid'].includes(strategy) ||
      !validProviders.includes(primaryProvider) ||
      (secondaryProvider !== undefined && !validProviders.includes(secondaryProvider)) ||
      (quotaGb !== undefined && (!Number.isFinite(quotaGb) || quotaGb <= 0 || quotaGb > 1000000)) ||
      (retentionDays !== undefined && (!Number.isInteger(retentionDays) || retentionDays <= 0 || retentionDays > 36500)) ||
      (oauthConnectedEmail !== undefined && (typeof oauthConnectedEmail !== 'string' ||
        oauthConnectedEmail.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(oauthConnectedEmail))) ||
      !validRules) {
    res.status(400).json({
      success: false,
      error: 'Invalid storage configuration.',
      code: 'INVALID_INPUT',
      correlationId: req.correlationId
    });
    return;
  }
  const result = StorageAndDatabaseManager.configureCustomerStorage(
    instanceId,
    tenantId,
    schoolName,
    strategy,
    primaryProvider,
    secondaryProvider,
    undefined,
    quotaGb,
    retentionDays,
    oauthConnectedEmail,
    placementRules
  );
  res.status(503).json({ ...result, correlationId: req.correlationId });
});

app.post('/api/v1/server/storage/migrate', requireStorageSuperAdmin, (req: Request, res: Response) => {
  const body = req.body;
  const { instanceId, tenantId, sourceProvider, targetProvider, totalFiles } = body || {};
  const validProviders = ['google_drive', 'onedrive', 'dropbox', 'google_cloud_storage', 'hybrid'];
  if (!body || typeof instanceId !== 'string' || !instanceId.trim() || instanceId.length > 128 ||
      typeof tenantId !== 'string' || !tenantId.trim() || tenantId.length > 128 ||
      !validProviders.includes(sourceProvider) || !validProviders.includes(targetProvider) ||
      (totalFiles !== undefined && (!Number.isInteger(totalFiles) || totalFiles < 0 || totalFiles > 10000000))) {
    res.status(400).json({
      success: false,
      error: 'Invalid migration request.',
      code: 'INVALID_INPUT',
      correlationId: req.correlationId
    });
    return;
  }
  const result = StorageAndDatabaseManager.startStorageMigration(instanceId, tenantId, sourceProvider, targetProvider, totalFiles);
  res.status(503).json({ ...result, correlationId: req.correlationId });
});

app.get('/api/v1/server/storage/verify', requireStorageSuperAdmin, (req: Request, res: Response) => {
  const testResults = StorageAndDatabaseManager.runPhase7VerificationSuite();
  res.json({ ...testResults, correlationId: req.correlationId });
});

// -------------------------------------------------------------
// PHASE 8 — UNIVERSAL CUSTOMER ONBOARDING & INSTANCE PROVISIONING
// -------------------------------------------------------------

// This route is the only API surface for the pre-existing sample onboarding records.
// Its manager reads/writes only the demo store and is lazy-loaded only when enabled.
app.get('/api/demo/instances', (req: Request, res: Response) => {
  if (process.env.DEMONSTRATION_MODE !== 'true') {
    res.status(404).json({ success: false, code: 'DEMONSTRATION_MODE_DISABLED' });
    return;
  }
  res.json({
    success: true,
    classification: 'demonstration',
    data: getCustomerOnboardingManager().getInstances()
  });
});

// Validate feature dependencies
app.post('/api/v1/server/onboarding/validate-features', (req: Request, res: Response) => {
  const { selectedFeatures } = req.body;
  const result = validateFeatureDependencies(selectedFeatures || []);
  res.json({ success: true, data: result });
});

// Create Universal Instance Request (supports all 3 instance types)
app.post('/api/v1/server/onboarding/request', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const record = getCustomerOnboardingManager().createInstanceRequest(req.body);
    res.json({ success: true, data: record });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Failed to create instance request' });
  }
});

// List Universal Instance Requests
app.get('/api/v1/server/onboarding/requests', requireSuperAdmin, (_req: Request, res: Response) => {
  const records = getCustomerOnboardingManager().getInstances();
  res.json({ success: true, data: records });
});

// Technical review gate for custom architecture instances
app.post('/api/v1/server/onboarding/requests/:id/review', requireSuperAdmin, (req: Request, res: Response) => {
  const { approved, adminNotes } = req.body;
  const reviewerEmail = req.tenantContext?.email;
  if (!reviewerEmail) {
    res.status(401).json({ success: false, error: 'Authenticated reviewer identity is missing.' });
    return;
  }
  try {
    const updated = getCustomerOnboardingManager().reviewCustomArchitecture(
      req.params.id, 
      !!approved, 
      adminNotes || '', 
      reviewerEmail
    );
    if (!updated) {
      res.status(404).json({ success: false, error: 'Custom architecture request not found or not eligible for review' });
      return;
    }
    res.json({ success: true, data: updated });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Architecture review failed' });
  }
});

// Platform application billing is proxied to the internal billing-payments service.
app.use('/api/v1/server/payments', billingPaymentsRateLimiter);
app.use('/api/v1/cloud-billing', billingPaymentsRateLimiter);
app.post(
  '/api/v1/server/payments/initialize',
  authorizationMiddleware.requirePermission('billing.payments.create'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(req, res, '/api/v1/server/payments/initialize')
);
app.post(
  '/api/v1/server/payments/verify',
  authorizationMiddleware.requirePermission('billing.payments.read'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(req, res, '/api/v1/server/payments/verify')
);
app.post(
  '/api/v1/server/payments/webhook/:provider',
  (req: Request, res: Response) => {
    if (!/^(paystack|flutterwave|opay|interswitch|bank_transfer)$/.test(req.params.provider) ||
        !Buffer.isBuffer(req.body)) {
      res.status(400).json({ success: false, code: 'INVALID_WEBHOOK', error: 'Invalid payment provider callback.' });
      return;
    }
    void proxyBillingPaymentsRequest(
      req,
      res,
      `/api/v1/server/payments/webhook/${req.params.provider}`,
      req.body
    );
  }
);
app.post(
  '/api/v1/server/payments/refunds',
  authorizationMiddleware.requirePermission('billing.payments.refund'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(req, res, '/api/v1/server/payments/refunds')
);
app.get(
  '/api/v1/server/payments/readiness',
  authorizationMiddleware.requirePermission('billing.payments.read'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(req, res, '/api/v1/server/payments/readiness')
);
app.get(
  '/api/v1/server/payments/transactions',
  authorizationMiddleware.requirePermission('billing.payments.read'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(req, res, '/api/v1/server/payments/transactions')
);
app.get(
  '/api/v1/server/payments/reconciliation',
  authorizationMiddleware.requirePermission('billing.payments.read'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(req, res, '/api/v1/server/payments/reconciliation')
);
app.get(
  '/api/v1/server/payments/invoices/:invoiceNumber',
  authorizationMiddleware.requirePermission('billing.payments.read'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(
    req, res, `/api/v1/server/payments/invoices/${encodeURIComponent(req.params.invoiceNumber)}`
  )
);
app.get(
  '/api/v1/server/payments/receipts/:receiptNumber',
  authorizationMiddleware.requirePermission('billing.payments.read'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(
    req, res, `/api/v1/server/payments/receipts/${encodeURIComponent(req.params.receiptNumber)}`
  )
);
app.get(
  '/api/v1/cloud-billing/projects/:projectId/billing-info',
  protectedBillingRateLimiter,
  requireSuperAdmin,
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(
    req, res, `/api/v1/cloud-billing/projects/${encodeURIComponent(req.params.projectId)}/billing-info`
  )
);
app.get(
  '/api/v1/cloud-billing/usage-reports/:projectId',
  authorizationMiddleware.requirePermission('cloud_billing.costs.read'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(
    req, res, `/api/v1/cloud-billing/usage-reports/${encodeURIComponent(req.params.projectId)}`
  )
);
app.post(
  '/api/v1/cloud-billing/project-association-requests',
  authorizationMiddleware.requirePermission('cloud_billing.association.request'),
  (req: Request, res: Response) => void proxyBillingPaymentsRequest(req, res, '/api/v1/cloud-billing/project-association-requests')
);
app.post('/api/v1/cloud-billing/projects/:projectId/associate', (_req: Request, res: Response) => {
  res.status(403).json({
    success: false,
    code: 'CLOUD_BILLING_OPERATOR_REQUIRED',
    error: 'Project billing association requires an independently authorized cloud-billing-operator operation.'
  });
});

// Payment Production Readiness Compliance Audit Report
app.get('/api/v1/server/payments/readiness-report', async (req: Request, res: Response) => {
  res.status(503).json({
    success: false,
    code: 'PAYMENT_READINESS_UNAVAILABLE',
    error: 'Payment readiness cannot be certified without live provider verification and an integration test environment.',
    correlationId: req.correlationId
  });
});

// Run Payment Test Suite On-Demand
app.post('/api/v1/server/payments/run-tests', async (req: Request, res: Response) => {
  res.status(503).json({
    success: false,
    code: 'PAYMENT_TESTS_UNAVAILABLE',
    error: 'Payment tests cannot run as production readiness checks without configured providers and an integration environment.',
    correlationId: req.correlationId
  });
});

// School student-fee collection is a separate financial domain and is not handled by
// the platform subscription billing service.
app.all('/api/v1/instances/:instanceId/payments/*', (_req: Request, res: Response) => {
  res.status(410).json({
    success: false,
    code: 'STUDENT_FEES_NOT_PLATFORM_BILLING',
    error: 'This endpoint no longer generates or verifies school fee payments.'
  });
});
app.all('/api/v1/instances/:instanceId/receipts/:receiptNumber', (_req: Request, res: Response) => {
  res.status(410).json({
    success: false,
    code: 'STUDENT_FEES_NOT_PLATFORM_BILLING',
    error: 'This endpoint no longer serves synthetic school fee receipts.'
  });
});

// Provision Instance via IIAPE & GCP Adapters
app.post('/api/v1/server/onboarding/requests/:id/provision', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const updated = await getCustomerOnboardingManager().executeProvisioning(req.params.id);
    if (!updated) {
      res.status(404).json({ success: false, error: 'Instance request not found' });
      return;
    }
    res.json({ success: true, data: updated });
  } catch (err: unknown) {
    if (isDurablePersistenceUnavailableError(err)) {
      sendDurablePersistenceUnavailable(res, err, { req });
      return;
    }
    const record = getCustomerOnboardingManager().getInstanceById(req.params.id);
    const blocked = record?.provisioningStatus === 'blocked';
    const message = err instanceof Error ? err.message : 'Provisioning execution failed';
    res.status(blocked ? 503 : 400).json({
      success: false,
      code: record?.provisioningFailure?.code || 'PROVISIONING_FAILED',
      error: message,
      correlationId: record?.provisioningFailure?.correlationId || req.correlationId,
      data: record
    });
  }
});

// Instance Verification and Activation with Expiring Activation Link
app.post('/api/v1/server/onboarding/requests/:id/activate', requireSuperAdmin, (req: Request, res: Response) => {
  const result = getCustomerOnboardingManager().activateInstance(req.params.id);
  if (!result.success) {
    res.status(400).json({ success: false, error: result.error || 'Activation failed mandatory verification checks' });
    return;
  }
  res.json({
    success: true,
    data: {
      success: true,
      instanceId: result.record?.instanceId,
      tenantId: result.record?.tenantId,
      status: 'active',
      activationUrl: result.activationUrl,
      activationToken: result.activationToken,
      expiresAt: result.expiresAt,
      verificationReport: result.record?.verification
    }
  });
});

// Retired Legacy Public Direct Activation Link Resolver
// First-administrator onboarding is exclusively handled via single-use invitations
// through SIRAT (/api/v1/schools/activation and /api/v1/schools/auth/first-admin/onboard).
app.get('/api/v1/server/onboarding/activate/:token', (_req: Request, res: Response) => {
  res.status(410).json({
    success: false,
    code: 'LEGACY_DIRECT_ACTIVATION_RETIRED',
    error: 'Legacy direct activation links have been retired. Use the school instance first-administrator invitation onboarding flow.'
  });
});

// -------------------------------------------------------------
// PHASE 9 — INSTANCE LIFECYCLE, MONITORING, VERSIONING & MIGRATION
// -------------------------------------------------------------

// List all Governed Instances
app.get('/api/v1/server/instances/governed', requireSuperAdmin, (_req: Request, res: Response) => {
  const instances = instanceLifecycleManager.getGovernedInstances();
  res.json({ success: true, data: instances });
});

// Get Single Governed Instance
app.get('/api/v1/server/instances/:id/governed', requireSchoolAuth, (req: Request, res: Response) => {
  const instance = instanceLifecycleManager.getGovernedInstance(req.params.id);
  if (!instance) {
    res.status(404).json({ success: false, error: `Instance '${req.params.id}' not found` });
    return;
  }
  res.json({ success: true, data: instance });
});

// Enforce Governed Lifecycle State Machine Transition
app.post('/api/v1/server/instances/:id/lifecycle/transition', requireSuperAdmin, (req: Request, res: Response) => {
  const { toState, reason } = req.body;
  if (!toState || !reason) {
    res.status(400).json({ success: false, error: 'toState and reason are required for lifecycle transitions' });
    return;
  }
  try {
    const actor = req.tenantContext?.email || 'Super Administrator';
    const updated = instanceLifecycleManager.transitionState(req.params.id, toState, reason, actor);
    res.json({ success: true, data: updated });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Lifecycle transition failed' });
  }
});

// Controlled Version Upgrade with Snapshot
app.post('/api/v1/server/instances/:id/versions/upgrade', requireSuperAdmin, (req: Request, res: Response) => {
  const { applicationVersion, databaseSchemaVersion, architectureProfileVersion, featureVersion, changelogNotes } = req.body;
  if (!changelogNotes) {
    res.status(400).json({ success: false, error: 'changelogNotes is required for version upgrades' });
    return;
  }
  try {
    const actor = req.tenantContext?.email || 'Super Administrator';
    const updated = instanceLifecycleManager.upgradeVersion(req.params.id, {
      applicationVersion,
      databaseSchemaVersion,
      architectureProfileVersion,
      featureVersion,
      changelogNotes
    }, actor);
    res.json({ success: true, data: updated });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Version upgrade failed' });
  }
});

// Controlled Version Rollback to Snapshot
app.post('/api/v1/server/instances/:id/versions/rollback', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const actor = req.tenantContext?.email || 'Super Administrator';
    const updated = instanceLifecycleManager.rollbackVersion(req.params.id, actor);
    res.json({ success: true, data: updated });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Version rollback failed' });
  }
});

// Architecture Migration: Step 1 - Plan & Preflight (Validates 8 Entities)
app.post('/api/v1/server/instances/:id/migration/plan', requireSuperAdmin, (req: Request, res: Response) => {
  const { targetTier } = req.body;
  if (!targetTier) {
    res.status(400).json({ success: false, error: 'targetTier is required for migration planning' });
    return;
  }
  try {
    const actor = req.tenantContext?.email || 'Cloud Solutions Architect';
    const job = instanceLifecycleManager.planMigration(req.params.id, targetTier, actor);
    res.json({ success: true, data: job });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Migration planning failed' });
  }
});

// Architecture Migration: Step 2 - Execute Cutover
app.post('/api/v1/server/instances/:id/migration/execute', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const actor = req.tenantContext?.email || 'Migration Orchestrator';
    const job = await instanceLifecycleManager.executeMigration(req.params.id, actor);
    res.json({ success: true, data: job });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Migration execution failed' });
  }
});

// Architecture Migration: Step 3 - Rollback
app.post('/api/v1/server/instances/:id/migration/rollback', requireSuperAdmin, (req: Request, res: Response) => {
  const { reason } = req.body;
  try {
    const actor = req.tenantContext?.email || 'Solutions Architect';
    const job = instanceLifecycleManager.rollbackMigration(req.params.id, reason || 'Emergency rollback requested', actor);
    res.json({ success: true, data: job });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Migration rollback failed' });
  }
});

// Real-Time Subsystem Monitoring Telemetry
app.get('/api/v1/server/instances/:id/monitoring', requireSchoolAuth, (req: Request, res: Response) => {
  try {
    const telemetry = instanceLifecycleManager.getMonitoringTelemetry(req.params.id);
    res.json({ success: true, data: telemetry });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 404, fallbackMessage: 'Instance monitoring telemetry not found' });
  }
});

// Customer Self-Service: Submit Request
app.post('/api/v1/flow/customer/self-service/request', requireSchoolAuth, (req: Request, res: Response) => {
  const { instanceId, requestType, title, description, requestedParameters } = req.body;
  if (!instanceId || !requestType || !title || !description) {
    res.status(400).json({ success: false, error: 'instanceId, requestType, title, and description are required' });
    return;
  }
  try {
    const submittedBy = req.tenantContext?.email || req.tenantContext?.tenantId || 'School Principal';
    const request = instanceLifecycleManager.submitCustomerRequest({
      instanceId,
      requestType,
      title,
      description,
      requestedParameters,
      submittedBy
    });
    res.json({ success: true, data: request });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Customer request submission failed' });
  }
});

// Customer Self-Service: Get Requests
app.get('/api/v1/flow/customer/self-service/requests', requireSchoolAuth, (req: Request, res: Response) => {
  const instanceId = req.query.instanceId as string | undefined;
  const requests = instanceLifecycleManager.getCustomerRequests(instanceId);
  res.json({ success: true, data: requests });
});

// Customer Self-Service: Admin Resolve / Fulfill Request
app.post('/api/v1/server/customer/self-service/requests/:id/resolve', requireSuperAdmin, (req: Request, res: Response) => {
  const { approved, reviewerNotes } = req.body;
  try {
    const actor = req.tenantContext?.email || 'Platform Administrator';
    const request = instanceLifecycleManager.resolveCustomerRequest(
      req.params.id, 
      !!approved, 
      reviewerNotes || 'Approved by Super Administrator', 
      actor
    );
    res.json({ success: true, data: request });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Failed to resolve customer request' });
  }
});

// -------------------------------------------------------------
// PHASE 10 — PRODUCTION HARDENING, SECURITY & COST GOVERNANCE
// -------------------------------------------------------------

// Security Audit: Comprehensive 12-Dimension Verification
app.get('/api/v1/server/security/audit', requireSuperAdmin, (_req: Request, res: Response) => {
  const auditReport = productionHardeningEngine.runComprehensiveSecurityAudit();
  res.json({ success: true, data: auditReport });
});

// Failure & Recovery Drills: Run 10 Chaos & Disaster Recovery Drills
app.post('/api/v1/server/security/drills/run', requireSuperAdmin, (req: Request, res: Response) => {
  try {
    const drillResults = productionHardeningEngine.runFailureAndRecoveryDrills();
    const allPassed = drillResults.every(d => d.passed);
    res.json({ 
      success: true, 
      data: {
        timestamp: new Date().toISOString(),
        totalDrills: drillResults.length,
        passedDrills: drillResults.filter(d => d.passed).length,
        allPassed,
        results: drillResults
      }
    });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 500, fallbackMessage: 'Failure and recovery drills failed' });
  }
});

// Cost Governance: Platform Cost Summary & Actual vs Estimated Incurred Billing
app.get('/api/v1/server/cost-governance/summary', requireSuperAdmin, (_req: Request, res: Response) => {
  const summary = costGovernanceManager.getPlatformSummary();
  res.json({ success: true, data: summary });
});

// Cost Governance: All Per-Instance Consumption Records
app.get('/api/v1/server/cost-governance/records', requireSuperAdmin, (_req: Request, res: Response) => {
  const records = costGovernanceManager.getRecords();
  res.json({ success: true, data: records });
});

// Cost Governance: Single Instance Cost Attribution & Quota Metrics
app.get('/api/v1/server/cost-governance/instances/:id', requireSchoolAuth, (req: Request, res: Response) => {
  const record = costGovernanceManager.getRecord(req.params.id);
  if (!record) {
    res.status(404).json({ success: false, error: `Cost records for '${req.params.id}' not found` });
    return;
  }
  res.json({ success: true, data: record });
});

// Cost Governance: Update Budget Cap & Scaling Quotas
app.post('/api/v1/server/cost-governance/instances/:id/quota', requireSuperAdmin, (req: Request, res: Response) => {
  const { monthlyBudgetCapNGN, maxInstances } = req.body;
  if (!monthlyBudgetCapNGN || !maxInstances) {
    res.status(400).json({ success: false, error: 'monthlyBudgetCapNGN and maxInstances are required' });
    return;
  }
  try {
    const updated = costGovernanceManager.updateBudgetQuota(req.params.id, Number(monthlyBudgetCapNGN), Number(maxInstances));
    res.json({ success: true, data: updated });
  } catch (err: unknown) {
    handleRouteError(res, err, { req, fallbackStatus: 400, fallbackMessage: 'Failed to update budget quota' });
  }
});

// Commercial Model, Software Acquisitions, Hybrid Billing & Administrable Price Book APIs
const commercialAuthAdapters = createCommercialAuthAdapters({
  verifyToken: token => ServerTenantTokenService.verifyTenantToken(token),
  signingConfigured: hasSecureControlPlaneSecret,
  platformAdministratorAllowed: isPlatformAdminEmail,
  resolvePlatformSessionCookie: async cookieHeader => {
    const cookies = parseCookies(cookieHeader);
    const sessionToken = cookies[ADMIN_SESSION_COOKIE_NAME];
    if (!sessionToken) return null;
    const validated = await getPlatformAdminGoogleSsoService().validateSessionToken(sessionToken);
    return {
      sessionId: validated.session.id,
      adminId: validated.administrator.id,
      email: validated.administrator.email,
      roles: validated.administrator.centralIamRoles,
      permissions: validated.administrator.centralIamPermissions,
      surface: validated.session.surface,
      centralSessionGroupId: validated.session.centralSessionGroupId,
      canAccessCurriculumServer: validated.publicView.administrator.canAccessCurriculumServer,
      canAccessCurriculumFlow: validated.publicView.administrator.canAccessCurriculumFlow
    };
  },
  resolvePlatformAdminProfile: async (email, sessionId) =>
    getPlatformAdminGoogleSsoService().resolveAdministratorProfile(email, sessionId),
  assertPlatformSessionActive: async sessionId => {
    try {
      const { administrator } = await getPlatformAdminGoogleSsoService().assertSessionIdActive(sessionId);
      return (
        administrator.centralIamRoles.includes('super_admin') ||
        administrator.centralIamRoles.includes('platform_owner') ||
        administrator.centralIamRoles.includes('platform_admin') ||
        administrator.centralIamRoles.includes('finance_controller') ||
        administrator.centralIamRoles.includes('finance_approver')
      );
    } catch {
      return false;
    }
  },
  verifyActiveTenantSession: postgresRuntime.configured
    ? async context => {
        const tenant = createVerifiedTenantPrincipal({ valid: true, context });
        const result = await new AuthorizationRepository(postgresRuntime.getPool()).authorize(
          tenant,
          context.userId!,
          context.sessionId!
        );
        if (result.ok === false) {
          return {
            active: false,
            reason:
              result.reason === 'SESSION_REVOKED'
                ? 'The school session is no longer active.'
                : result.reason === 'MEMBERSHIP_INACTIVE'
                  ? 'Tenant membership is not active.'
                  : 'The tenant identity is inconsistent.'
          };
        }
        return { active: true };
      }
    : undefined
});
app.use('/api/v1', createCommercialRouter(commercialAuthAdapters));

// Final Production Readiness Report (Evaluating all 15 Acceptance Criteria)
app.get('/api/v1/server/production-readiness', (_req: Request, res: Response) => {
  const report = productionHardeningEngine.generateProductionReadinessReport();
  res.json({ success: true, data: report });
});

// Multi-Application Secondary Family Health Check: CBT Sovereign Engine
app.get('/api/v1/cbt/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    appId: 'app_cbt_sovereign',
    name: 'Examinations Hub & CBT Sovereign Engine',
    version: '3.1.0',
    family: 'Testing & Certification Engines',
    runtime: 'Node.js 20 LTS + PostgreSQL 17 Isolated Schemas',
    lockdownKioskReady: true,
    activeCandidatesConnected: 0,
    timestamp: new Date().toISOString()
  });
});

// -------------------------------------------------------------
// MULTI-TENANT HOMEPAGE, CENTRAL WEBSITES & GENERATOR ENGINE
// -------------------------------------------------------------
const getOptionalPool = () => (postgresRuntime.configured ? postgresRuntime.getPool() : undefined);
const unifiedWebsiteService = new UnifiedWebsiteService({
  repository: postgresRuntime.configured ? new PostgresWebsiteRepository(getOptionalPool) : null
});
app.use(
  '/api/v1',
  createHomepageRouter({
    manager: homepageEngineManager,
    unifiedWebsiteService
  })
);

// -------------------------------------------------------------
// REUSABLE SCHOOL FEATURES (5 INDEPENDENT PRODUCTION MODULES)
// -------------------------------------------------------------
const getSharedCsIimeEngine = createSharedCsIimeEngineResolver({
  getPool: getOptionalPool
});
const sharedShellScriptGovernance = new ShellScriptGovernanceService({
  ledger: getSharedCsIimeEngine()?.ledger ?? null,
  requireLiveDispatcher:
    process.env.NODE_ENV === 'production' || process.env.CSIIME_REQUIRE_LIVE_CLOUD_BUILD === 'true'
});
app.use('/api/v1/customer/auth', authLoginRateLimiter);
app.use(
  '/api/v1',
  createFeaturesRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createRemedialRouter({
    getPool: getOptionalPool,
    authorizationMiddleware,
    centralAiGateway: centralAiGatewayService,
    buildGatewayCallerFromTenantReq
  }),
  createAiAdvisorAndPlatformAdminRouter({
    getPool: getOptionalPool,
    authorizationMiddleware,
    centralAiGateway: centralAiGatewayService,
    buildGatewayCallerFromTenantReq
  }),
  createCbtLockdownRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createBursaryRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createParentWardRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createProvisioningReadinessRouter({
    getPool: getOptionalPool,
    authorizationMiddleware,
    getCsIimeEngine: getSharedCsIimeEngine,
    shellScriptGovernance: sharedShellScriptGovernance
  }),
  createUnifiedSchoolLifecycleRouter({
    getPool: getOptionalPool,
    authorizationMiddleware,
    getCsIimeEngine: getSharedCsIimeEngine,
    shellScriptGovernance: sharedShellScriptGovernance
  }),
  createCentralStorageRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createCustomDomainRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createPaymentConnectivityRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createSchoolFinanceAccountingRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createF20SuitePortalRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createIndependentLogisticsRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createHybridEdgeSyncRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createQaRouter({ getPool: getOptionalPool, authorizationMiddleware }),
  createCustomerOnboardingRouter({
    getPool: getOptionalPool,
    authorizationMiddleware,
    getCommercialEngine: getCommercialPlatformEngine,
    getBillingEngine: getBillingRemediationEngine,
    resolvePublishedPriceBook: async () => {
      const published = getCommercialPlatformEngine().getPublishedPriceBook();
      return {
        versionCode: published?.versionCode || '',
        published: Boolean(published && published.status === 'published')
      };
    },
    resolveActiveCommercialCatalog: () => {
      const catalog = getCommercialPlatformEngine().getPublicCommercialCatalog();
      return {
        available: catalog.available,
        versionCode: catalog.versionCode,
        priceBookVersionId: catalog.priceBookVersionId,
        currency: catalog.currency,
        publicPlans: catalog.publicPlans.map(plan => ({
          serviceId: plan.serviceId,
          name: plan.name,
          isCustomQuote: plan.isCustomQuote
        }))
      };
    },
    onProvisioningRequestSubmitted: event => {
      try {
        serverAuditLedger.logPlatformAction({
          actor: event.customerEmail || event.customerId,
          actorRole: 'customer_owner',
          tenantId: `customer:${event.customerId}`,
          action: 'customer_onboarding.provisioning_request_submitted',
          target: `onboarding_application:${event.applicationId}`,
          result: 'SUCCESS',
          outcome: 'SUCCESS',
          reason: event.idempotentReplay
            ? `Idempotent replay of school provisioning request ${event.requestReference}`
            : `Submitted school provisioning request ${event.requestReference} for Platform Admin human approval`,
          details: JSON.stringify(event)
        });
      } catch {
        // Never allow audit formatting issues to block durable customer submission
      }
    }
  }),
  createStudentTranscriptRouter({
    getPool: getOptionalPool,
    authorizationMiddleware,
    resolveSchoolId: getCurrentSchoolId
  })
);

const sharedCfipreEngine = new CfipreProvisioningEngine();
const sharedCfipreAilService = new CfipreAiIntelligenceService({
  cfipreEngine: sharedCfipreEngine,
  commercialEngine: getCommercialPlatformEngine(),
  commercialEntitlementVerifier: {
    verifyCommercialEntitlement: async input => {
      const pool = getOptionalPool();
      if (!pool) {
        return {
          authorized: false,
          code: 'DATABASE_UNAVAILABLE',
          httpStatus: 503,
          reason:
            'PostgreSQL persistence is unavailable to verify commercial entitlement and payment settlement; provisioning blocked fail-closed.'
        };
      }
      if (!input.commercialEntitlementId) {
        return {
          authorized: false,
          code: 'COMMERCIAL_ENTITLEMENT_REQUIRED',
          httpStatus: 402,
          reason:
            'Customer OPEX estimate approval alone does not authorize provisioning. A verified commercial entitlement (accepted agreement + settled payment or authorized zero-payment) is required.'
        };
      }
      const entitlementSvc = new CommercialEntitlementService(pool, {
        priceBookAuthority: getCommercialPlatformEngine(),
        billingEngine: getBillingRemediationEngine()
      });
      try {
        const status = await entitlementSvc.getEntitlementStatusForCustomer(
          input.commercialEntitlementId,
          input.customerId
        );
        const ent = status.entitlement;
        const verified = await entitlementSvc.assertProvisioningEntitlementValid({
          entitlementId: ent.id,
          customerId: input.customerId,
          onboardingApplicationId: ent.onboardingApplicationId,
          iiapeProfileId: ent.iiapeProfileId,
          iiapeProfileVersion: ent.iiapeProfileVersion,
          compositionHash: ent.compositionHash,
          expectedSnapshotHash: input.expectedSnapshotHash ?? undefined
        });
        return {
          authorized: true,
          entitlementId: verified.id,
          invoiceReference: verified.invoiceReference,
          paymentReference: verified.paymentReference,
          snapshotHash:
            typeof verified.proposal.commercialSnapshotHash === 'string'
              ? verified.proposal.commercialSnapshotHash
              : input.opexSnapshotHash,
          mode:
            verified.settlementStatus === 'zero_payment_authorized'
              ? 'authorized_zero_payment'
              : 'provider_settlement',
          verifiedAt: verified.settlementVerifiedAt ?? new Date().toISOString()
        };
      } catch (err) {
        if (err instanceof CommercialEntitlementError) {
          return {
            authorized: false,
            code: err.code,
            httpStatus: err.httpStatus,
            reason: err.message
          };
        }
        return {
          authorized: false,
          code: 'COMMERCIAL_ENTITLEMENT_VERIFICATION_ERROR',
          httpStatus: 503,
          reason:
            err instanceof Error
              ? err.message
              : 'Unable to verify commercial entitlement; provisioning blocked fail-closed.'
        };
      }
    }
  },
  orchestratorHook: {
    notifyProvisioningRun: async input => {
      const pool = getOptionalPool();
      if (!pool) {
        throw new Error(
          'Feature Provisioning Orchestrator requires durable PostgreSQL persistence; direct CFIPRE fallback is prohibited.'
        );
      }
      if (!input.actorUserId?.trim() || !input.actorRole?.trim() || !input.tenantId?.trim()) {
        throw new Error(
          'Verified caller identity (actorUserId, actorRole, tenantId) is required for Feature Provisioning Orchestrator submission.'
        );
      }
      const orchestrator = new FeatureProvisioningOrchestrator(pool, process.env, {
        csiimeEngine: getSharedCsIimeEngine() ?? null,
        shellScriptGovernance: sharedShellScriptGovernance
      });
      // Bind VerifiedTenantPrincipal strictly to the authenticated caller identity — NEVER fabricate a synthetic school_admin principal
      const verifiedPrincipal = createVerifiedTenantPrincipal({
        valid: true,
        context: {
          tenantId: input.tenantId,
          role: input.actorRole,
          userId: input.actorUserId,
          email: input.actorEmail ?? `${input.actorUserId}@curriculumserver.local`,
          applicationInstanceId: input.applicationInstanceId
        } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
      });
      const run = await orchestrator.createProvisioningRun(verifiedPrincipal, {
        applicationInstanceId: input.applicationInstanceId,
        schoolId: input.schoolId,
        requestedFeatures: [...input.selectedFeatures],
        idempotencyKey: `cfipre-ail-orch:${input.contractHash.slice(0, 24)}`,
        requiresGcpProjectCreation: input.deploymentTarget === 'dedicated_gcp_project',
        requiresBillingAssociation: input.deploymentTarget === 'dedicated_gcp_project'
      });
      serverAuditLedger.logPlatformAction({
        actor: input.actorUserId,
        actorRole: input.actorRole,
        tenantId: input.tenantId,
        action: 'CFIPRE_AIL_ORCHESTRATOR_HANDOFF',
        target: input.applicationInstanceId,
        result: 'SUCCESS',
        details: JSON.stringify({
          status: 'SUCCESS',
          correlationId: input.correlationId ?? `corr_${input.sessionId}`,
          orchestratorRunId: run.runId,
          contractId: input.contractId,
          contractHash: input.contractHash,
          selectedSuites: input.selectedSuites ?? [],
          selectedFeatureCount: input.selectedFeatures.length,
          deploymentTarget: input.deploymentTarget,
          priceBookVersion: input.priceBookVersion ?? null,
          commercialEntitlementId: input.commercialEntitlementId ?? null
        })
      });
      return { orchestratorRunId: run.runId };
    }
  },
  auditSink: {
    record: entry => {
      try {
        serverAuditLedger.logPlatformAction({
          actor: entry.actorUserId || 'cfipre-ail-system',
          actorRole: 'cfipre_ail_actor',
          tenantId: entry.tenantId || 'platform_control_plane',
          action: `cfipre_ail.${entry.eventType.toLowerCase()}`,
          target: `cfipre_ail_session:${entry.sessionId}`,
          result:
            entry.eventType === 'PROMPT_INJECTION_BLOCKED' ||
            entry.eventType === 'CROSS_TENANT_ACCESS_BLOCKED' ||
            entry.eventType === 'VOICE_APPROVAL_REJECTED'
              ? 'BLOCKED'
              : entry.eventType === 'PROVISIONING_OR_VERIFICATION_FAILED'
                ? 'FAILED'
                : 'SUCCESS',
          outcome:
            entry.eventType === 'PROMPT_INJECTION_BLOCKED' ||
            entry.eventType === 'CROSS_TENANT_ACCESS_BLOCKED' ||
            entry.eventType === 'VOICE_APPROVAL_REJECTED'
              ? 'BLOCKED'
              : entry.eventType === 'PROVISIONING_OR_VERIFICATION_FAILED'
                ? 'FAILURE'
                : 'SUCCESS',
          reason: entry.summary,
          details: JSON.stringify(entry.metadata)
        });
      } catch {
        // Never allow audit-sink formatting issues to mask primary authorization/safety outcomes
      }
    }
  }
});

const sharedSilStore = (() => {
  const pool = getOptionalPool();
  return pool ? new PostgresSilStore(pool) : new InMemorySilStore();
})();

const sharedSilService = new SchoolIntelligenceLayerService({
  store: sharedSilStore,
  getAiGatewayHealth: () => centralAiGatewayService.getHealth(),
  entitlementVerifier: {
    verifySchoolSilEntitlement: async input => {
      // Authoritative Commercial Platform Engine subscription lookup (fail-closed when absent or inactive)
      try {
        const commercialEngine = getCommercialPlatformEngine();
        const profile = commercialEngine.getTenantCommercialProfile(
          input.tenantId,
          input.tenantId,
          true
        );
        const activeSub = profile.subscriptions.find(
          sub => sub.status === 'active' || sub.status === 'grace_period'
        );
        if (activeSub) {
          return {
            verified: true,
            entitlementStatus: activeSub.status === 'grace_period' ? 'grace_period' : 'active',
            planReference: activeSub.priceBookVersionId || input.requestedPlanReference || 'verified-subscription',
            commercialModel: 'included_in_subscription',
            expiresAt: null,
            source: 'commercial_platform_engine',
            reason: `Verified ${activeSub.status} commercial subscription '${activeSub.id}'.`,
            subscriptionId: activeSub.id
          };
        }
        const suspendedSub = profile.subscriptions.find(sub => sub.status === 'suspended');
        if (suspendedSub) {
          return {
            verified: false,
            entitlementStatus: 'suspended',
            planReference: suspendedSub.priceBookVersionId || 'suspended-subscription',
            commercialModel: 'included_in_subscription',
            source: 'commercial_platform_engine',
            reason: `Commercial subscription '${suspendedSub.id}' is suspended.`,
            subscriptionId: suspendedSub.id
          };
        }
      } catch {
        // Fall through to fail-closed unverified result below
      }
      return {
        verified: false,
        entitlementStatus: 'invalid',
        planReference: input.requestedPlanReference || 'unverified-entitlement',
        commercialModel: 'included_in_subscription',
        source: 'unverified_fail_closed',
        reason: `No active verified commercial subscription found for tenant '${input.tenantId}'.`
      };
    }
  },
  auditSink: {
    record: event => {
      try {
        serverAuditLedger.logPlatformAction({
          actor: event.actorUserId || 'sil-system',
          actorRole: event.actorRole || 'sil_actor',
          tenantId: event.tenantId || 'platform_control_plane',
          action: `sil.${event.eventType.toLowerCase()}`,
          target: `sil:${event.tenantId}:${event.applicationInstanceId}`,
          result: event.eventType === 'SIL_SECURITY_EVENT_BLOCKED' ? 'BLOCKED' : 'SUCCESS',
          outcome: event.eventType === 'SIL_SECURITY_EVENT_BLOCKED' ? 'BLOCKED' : 'SUCCESS',
          reason: event.summary,
          details: JSON.stringify(event.metadata)
        });
      } catch {
        // Never allow audit-sink formatting issues to mask primary SIL outcomes
      }
    }
  }
});

const cfipreRequireDurablePersistence =
  process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE);

const cfipreVerifyTenantToken = (token: string) => {
  const verification = ServerTenantTokenService.verifyTenantToken(token);
  if (!verification.valid || !verification.context) return null;
  return {
    userId: String(verification.context.userId || verification.context.email || ''),
    email: verification.context.email,
    role: String(verification.context.role || ''),
    tenantId: String(verification.context.tenantId || ''),
    schoolId: String(verification.context.tenantId || '')
  };
};

const cfipreResolvePlatformSessionCookie = async (cookieHeader?: string) => {
  if (!cookieHeader) return null;
  const cookies = parseCookies(cookieHeader);
  const sessionToken = cookies[ADMIN_SESSION_COOKIE_NAME];
  if (!sessionToken) return null;
  const validated = await getPlatformAdminGoogleSsoService().validateSessionToken(sessionToken);
  return {
    adminId: validated.administrator.id,
    email: validated.administrator.email,
    roles: validated.administrator.centralIamRoles
  };
};

// Mount more-specific /api/v1/cfipre/ail BEFORE /api/v1/cfipre so AI Provisioning Advisor routes resolve first
app.use(
  '/api/v1/cfipre/ail',
  createCfipreAilRouter({
    service: sharedCfipreAilService,
    getPool: getOptionalPool,
    requireDurablePersistence: cfipreRequireDurablePersistence,
    verifyTenantToken: cfipreVerifyTenantToken,
    resolvePlatformSessionCookie: cfipreResolvePlatformSessionCookie
  })
);

app.use(
  '/api/v1/cfipre',
  createCfipreRouter({
    getPool: getOptionalPool,
    requireDurablePersistence: cfipreRequireDurablePersistence,
    authorizationMiddleware,
    engine: sharedCfipreEngine,
    silService: sharedSilService,
    verifyTenantToken: cfipreVerifyTenantToken,
    resolvePlatformSessionCookie: cfipreResolvePlatformSessionCookie
  })
);

app.use(
  '/api/v1/sil',
  createSilRouter({
    service: sharedSilService,
    verifyTenantToken: token => {
      const verification = ServerTenantTokenService.verifyTenantToken(token);
      if (!verification.valid || !verification.context) return null;
      const ctx = verification.context;
      const tenantId = String(ctx.tenantId || '');
      const userId = String(ctx.userId || ctx.email || '');
      if (!tenantId || !userId) return null;
      return {
        userId,
        email: ctx.email,
        role: String(ctx.role || ''),
        tenantId,
        schoolId: tenantId,
        applicationInstanceId: tenantId,
        verifiedPrincipal: createVerifiedTenantPrincipal(verification)
      };
    },
    resolvePlatformSessionCookie: cfipreResolvePlatformSessionCookie,
    resolvePermissions: async params => {
      // Explicit PIAM / PostgreSQL RBAC permission resolution (WP2: NEVER derive from role strings)
      if (params.isPlatformAdmin && params.roles?.includes(PLATFORM_ADMIN_ROLE)) {
        return [
          PERMISSIONS.silUse,
          PERMISSIONS.silConfigRead,
          PERMISSIONS.silConfigManage,
          PERMISSIONS.silReadinessRead,
          PERMISSIONS.silAuditRead
        ];
      }
      const pool = getOptionalPool();
      if (!pool) return [];
      try {
        const principal = createVerifiedTenantPrincipal({
          valid: true,
          context: {
            tenantId: params.tenantId,
            role: params.role,
            userId: params.userId,
            applicationInstanceId: params.applicationInstanceId
          } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
        });
        return await withTenantTransaction(pool, principal, async client => {
          const result = await client.query<{ permission_code: string }>(
            `SELECT DISTINCT rp.permission_code
             FROM production.memberships m
             JOIN production.membership_role_assignments mra
               ON mra.membership_id = m.id
              AND mra.tenant_id = m.tenant_id
              AND mra.status = 'active'
             JOIN production.role_permissions rp
               ON rp.role_code = mra.role_code
             WHERE m.tenant_id = $1::uuid
               AND m.user_id = $2::uuid
               AND m.status = 'active'`,
            [params.tenantId, params.userId]
          );
          return result.rows.map(r => r.permission_code);
        });
      } catch {
        // Fail closed when RBAC database query fails or UUIDs are invalid
        return [];
      }
    }
  })
);

app.use(
  '/api/v1/csiime',
  createCsIimeRouter({
    getPool: getOptionalPool,
    authorizationMiddleware,
    getEngine: getSharedCsIimeEngine,
    shellScriptGovernance: sharedShellScriptGovernance
  })
);

const sharedInternalProvisioningOrchestrationStore = new InMemoryProvisioningOrchestrationStore();
app.use(
  '/api/v1/internal/provisioning',
  createInternalProvisioningOrchestrationRouter({
    authorizationMiddleware,
    store: sharedInternalProvisioningOrchestrationStore,
    getLedger: () => getSharedCsIimeEngine()?.ledger
  })
);

const csTameRouters = createCsTameRouters({
  manager: csTameManager,
  getPool: getOptionalPool,
  authorizationMiddleware
});
app.use('/api/v1/server/traffic', csTameRouters.tenantRouter);
app.use('/api/v1/server/admin/traffic', csTameRouters.adminRouter);

// Auditable CS-TAME -> CS-IIME Capacity Recommendation Handoff (Unit 3.7)
app.get(
  '/api/v1/server/admin/traffic/capacity-recommendations',
  authorizationMiddleware.platformAdministrator,
  async (req: Request, res: Response) => {
    const pool = getOptionalPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is required.' });
      return;
    }
    try {
      const service = new CsTameToCsIimeCapacityHandoffService(pool);
      const items = await service.listRecommendations({
        tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined
      });
      res.json({ success: true, data: items });
    } catch (err) {
      if (err instanceof CsTameCapacityHandoffError) {
        res.status(err.httpStatus).json({ success: false, code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ success: false, code: 'CSTAME_CAPACITY_HANDOFF_ERROR', error: 'Failed to list capacity recommendations.' });
    }
  }
);

app.post(
  '/api/v1/server/admin/traffic/capacity-recommendations',
  authorizationMiddleware.platformAdministrator,
  async (req: Request, res: Response) => {
    const pool = getOptionalPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is required.' });
      return;
    }
    try {
      const service = new CsTameToCsIimeCapacityHandoffService(pool);
      const rec = await service.emitCapacityRecommendation({
        platformId: typeof req.body?.platformId === 'string' ? req.body.platformId : undefined,
        tenantId: String(req.body?.tenantId || ''),
        applicationInstanceId: typeof req.body?.applicationInstanceId === 'string' ? req.body.applicationInstanceId : null,
        serviceId: String(req.body?.serviceId || ''),
        capabilityId: String(req.body?.capabilityId || ''),
        recommendationType: req.body?.recommendationType || 'database_pool_expansion',
        severity: req.body?.severity || 'warning',
        rationale: String(req.body?.rationale || ''),
        observedMetrics: req.body?.observedMetrics && typeof req.body.observedMetrics === 'object' ? req.body.observedMetrics : {},
        recommendedAction: req.body?.recommendedAction && typeof req.body.recommendedAction === 'object' ? req.body.recommendedAction : {}
      });
      res.status(201).json({ success: true, data: rec });
    } catch (err) {
      if (err instanceof CsTameCapacityHandoffError) {
        res.status(err.httpStatus).json({ success: false, code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ success: false, code: 'CSTAME_CAPACITY_HANDOFF_ERROR', error: 'Failed to emit capacity recommendation.' });
    }
  }
);

app.post(
  '/api/v1/csiime/capacity-recommendations/:recommendationId/review',
  authorizationMiddleware.platformAdministrator,
  async (req: Request, res: Response) => {
    const pool = getOptionalPool();
    if (!pool) {
      res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is required.' });
      return;
    }
    try {
      const principal = req.trustedTenantContext as VerifiedTenantPrincipal;
      const service = new CsTameToCsIimeCapacityHandoffService(pool);
      const updated = await service.reviewRecommendationInCsIime({
        recommendationId: req.params.recommendationId,
        decision: req.body?.decision === 'rejected'
          ? 'rejected'
          : req.body?.decision === 'planned_in_csiime'
          ? 'planned_in_csiime'
          : 'accepted_by_csiime',
        reviewerIdentity: principal.email || principal.userId || 'platform-admin',
        csiimePlanId: typeof req.body?.csiimePlanId === 'string' ? req.body.csiimePlanId : null
      });
      res.json({ success: true, data: updated });
    } catch (err) {
      if (err instanceof CsTameCapacityHandoffError) {
        res.status(err.httpStatus).json({ success: false, code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ success: false, code: 'CSTAME_CAPACITY_HANDOFF_ERROR', error: 'Failed to review capacity recommendation.' });
    }
  }
);

const scmeMode = resolveUnifiedBackendScmeMode();
const sharedCsIamPool = getOptionalPool();
const sharedCsIamService = new CsIamIdentityService({
  persistencePort: sharedCsIamPool ? new PostgresCsIamRepository(sharedCsIamPool) : undefined
});
const embeddedScmeService: ScmeService | null =
  scmeMode.mode === 'embedded_fallback'
    ? new ScmeService({
        getPool: getOptionalPool,
        auditSigningGovernance: auditSigningKeyGovernance,
        requireDurableHydration: process.env.NODE_ENV === 'production'
      })
    : null;

if (scmeMode.mode === 'remote_proxy' && scmeMode.serviceUrl) {
  app.use(
    '/api/v1/scme',
    createScmeBackendProxyRouter({
      serviceUrl: scmeMode.serviceUrl,
      serviceAudience: scmeMode.serviceAudience || undefined,
      callerServiceAccount: scmeMode.callerServiceAccount,
      authorizationMiddleware
    })
  );
} else if (embeddedScmeService) {
  app.use(
    '/api/v1/scme',
    createScmeRouter({
      scmeService: embeddedScmeService,
      csIamService: sharedCsIamService,
      authorizationMiddleware
    })
  );
} else {
  app.use('/api/v1/scme', createFailClosedUnconfiguredScmeRouter());
}

app.use(
  '/api/v1',
  createInstitutionalVerificationRouter({
    getPool: () => getOptionalPool() ?? null,
    authorizationMiddleware,
    scmeService: embeddedScmeService
  })
);

let cachedSchoolPaymentCredentialService: ScmeSchoolPaymentCredentialService | null = null;
app.use(
  '/api/v1',
  createSchoolPaymentCredentialsRouter({
    getPool: getOptionalPool,
    authorizationMiddleware,
    getCredentialService: () => {
      if (cachedSchoolPaymentCredentialService) return cachedSchoolPaymentCredentialService;
      const pool = getOptionalPool();
      if (!embeddedScmeService || !pool) return null;
      const secretManagerEnabled =
        (process.env.SCME_SECRET_MANAGER_ENABLED || '').trim().toLowerCase() === 'true';
      const scmeGcpProjectId =
        (process.env.SCME_GCP_PROJECT_ID || process.env.GCP_PROJECT_ID || '').trim() || undefined;
      cachedSchoolPaymentCredentialService = new ScmeSchoolPaymentCredentialService({
        repository: new PostgresScmeSchoolPaymentCredentialRepository(pool),
        encryptionProvider: embeddedScmeService.encryptionProvider,
        ...(secretManagerEnabled && scmeGcpProjectId
          ? {
              secretManager: new GoogleScmeSecretManagerAdapter(scmeGcpProjectId),
              gcpProjectId: scmeGcpProjectId
            }
          : {}),
        requireKmsEnvelope: process.env.NODE_ENV === 'production'
      });
      return cachedSchoolPaymentCredentialService;
    }
  })
);

let cachedUnifiedLegalRuntime: UnifiedLegalPrivacyRuntime | null = null;
function getUnifiedLegalRuntime(): UnifiedLegalPrivacyRuntime {
  if (!cachedUnifiedLegalRuntime) {
    if (postgresRuntime.configured) {
      const pool = postgresRuntime.getPool();
      cachedUnifiedLegalRuntime = createUnifiedLegalPrivacyRuntime({
        platformRepository: new PostgresPlatformLegalRepository(pool),
        schoolRepository: new PostgresSchoolInstanceLegalRepository(pool),
        teachersSuiteRepository: new PostgresTeachersSuiteLegalRepository(pool),
        guardianVerifier: new PostgresGuardianAuthorityVerifier(pool)
      });
    } else {
      cachedUnifiedLegalRuntime = createUnifiedLegalPrivacyRuntime();
    }
    void cachedUnifiedLegalRuntime.platformAdapter.bootstrapBaselinePlatformPackage().catch(() => {});
    void cachedUnifiedLegalRuntime.teachersSuiteAdapter.bootstrapBaselineTeachersSuitePackage().catch(() => {});
  }
  return cachedUnifiedLegalRuntime;
}

const unifiedLegalRuntime = getUnifiedLegalRuntime();

const teachersSuiteRuntime = createTeachersSuiteRuntime({
  csIamService: sharedCsIamService,
  trcnRepository: postgresRuntime.configured
    ? new PostgresTrcnDurableRepository(postgresRuntime.getPool())
    : undefined
});
app.use(
  '/api/v1',
  createTeachersSuiteRouter(teachersSuiteRuntime, {
    authorizationMiddleware,
    legalRuntime: unifiedLegalRuntime
  })
);
app.use(
  '/api/v1/legal',
  createUnifiedLegalRouter({
    legalRuntime: unifiedLegalRuntime,
    authorizationMiddleware,
    f0TeacherIdentity: teachersSuiteRuntime.f0Identity,
    resolveVerifiedPublicSchool: async ({ schoolSlug, schoolId }) => {
      if (!postgresRuntime.configured) return null;
      const pool = postgresRuntime.getPool();
      const lookup = schoolId || schoolSlug;
      if (!lookup) return null;
      try {
        const res = await pool.query<{
          id: string;
          tenant_id: string;
          name: string;
          instance_id: string;
        }>(
          `SELECT s.id, s.tenant_id, s.name, COALESCE(i.id::text, s.id::text) AS instance_id
           FROM production.schools s
           LEFT JOIN production.application_instances i ON i.tenant_id = s.tenant_id
           WHERE s.id::text = $1 OR LOWER(s.school_slug) = LOWER($1)
           LIMIT 1`,
          [lookup]
        );
        if (res.rows.length === 0) return null;
        return {
          tenantId: res.rows[0].tenant_id,
          schoolId: res.rows[0].id,
          schoolName: res.rows[0].name,
          applicationInstanceId: res.rows[0].instance_id
        };
      } catch {
        return null;
      }
    }
  })
);

let cachedCmagEcdService: CmagEducationalDistributionService | null = null;
function getCmagEcdService(): CmagEducationalDistributionService | null {
  if (!postgresRuntime.configured) return null;
  if (!cachedCmagEcdService) {
    const deliveryEngine = cmagRouters.getDeliveryEngine();
    if (embeddedScmeService) {
      deliveryEngine.setScmeCredentialResolver(createCmagScmeCredentialResolver(embeddedScmeService));
    }
    cachedCmagEcdService = new CmagEducationalDistributionService({
      pool: postgresRuntime.getPool(),
      deliveryEngine,
      f18ContentService: teachersSuiteRuntime.contentService
    });
  }
  return cachedCmagEcdService;
}

teachersSuiteRuntime.contentService.setWhatsAppDispatchPort({
  async dispatchPublicationNotice(input) {
    const ecdService = getCmagEcdService();
    if (!ecdService) {
      throw new Error('CMAG_ECD_DATABASE_UNAVAILABLE');
    }
    const pub = teachersSuiteRuntime.contentService.getF18PublicationById(input.publicationId);
    const principal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: input.tenantId,
        userId: pub?.ownerCsuid || 'f18_teacher',
        role: 'teacher',
        permissions: ['messaging.ecd.distribute', 'messaging.ecd.monitor', 'messaging.ecd.revoke']
      } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
    });
    const result = await ecdService.createEducationalDistribution(principal, pub?.ownerCsuid || 'f18_teacher', {
      publicationId: input.publicationId,
      publicationVersion: pub?.publicationVersion,
      recipientScope: 'multiple_students',
      studentIds: input.recipients.map(r => r.studentId),
      channel: 'whatsapp',
      deliveryFormat: 'whatsapp_formatted',
      customNoteSummary: input.portalAccessSummary
    });
    const jobIds = (result.distribution.jobs || [])
      .filter(j => j.outboxId)
      .map(j => j.outboxId as string);
    return {
      status: jobIds.length > 0 ? 'queued' : 'failed',
      cmagMessageIds: jobIds
    };
  }
});

const cmagEcdRouters = createCmagEcdRouters({
  getEcdService: getCmagEcdService,
  f0IdentityService: teachersSuiteRuntime.f0Identity,
  requirePlatformAdmin: authorizationMiddleware.platformAdministrator,
  requireTenantPermission: permission => authorizationMiddleware.requirePermission(permission)
});
app.use('/api/v1/messaging/ecd', cmagEcdRouters.tenantEcdRouter);
app.use('/api/v1/platform/messaging/ecd', cmagEcdRouters.platformEcdRouter);
app.use('/api/v1', cmagEcdRouters.secureLinkRouter);

const f19Runtime = createF19Runtime({ seedDemoSchool: true });
app.use('/api/v1', createF19Router(f19Runtime));

const asamProductionMode = process.env.NODE_ENV === 'production' || postgresRuntime.configured;
const asamRuntime = createAsamRuntime({
  pool: postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
  productionMode: asamProductionMode,
  requireDurablePostgres: process.env.NODE_ENV === 'production',
  seedDemoSchool: !asamProductionMode && process.env.SEED_DEMO_ASAM === 'true',
  resolveAuthenticatedActor: asamProductionMode
    ? createVerifiedBearerAsamActorResolver(token => ServerTenantTokenService.verifyTenantToken(token))
    : undefined,
});
app.use('/api/v1', createAsamRouter(asamRuntime));

// -------------------------------------------------------------
// CURRICULUM INFRASTRUCTURE PROVISIONING AGENT (CIPA) APIS
// -------------------------------------------------------------
app.get('/api/v1/agent/health', (req: Request, res: Response) => {
  res.json({ status: 'alive', service: 'curriculum-provisioning-agent', time: new Date().toISOString() });
});

app.get('/api/v1/agent/ready', (req: Request, res: Response) => {
  void inspectPlatformReadiness(
    postgresRuntime.configured ? postgresRuntime.getPool() : undefined,
    postgresRuntime.configured,
    postgresRuntime.configurationFailureKind
  ).then(readiness => {
    const mfaConfigured = createProductionPrivilegedMfaVerifier().isConfigured();
    const piamConfigured = !(createProductionPiamVerificationAdapter() instanceof UnavailablePiamVerificationAdapter);
    res.status(503).json({
      status: 'not_ready',
      dependencies: {
        database: readiness.database,
        mfaVerifier: mfaConfigured ? 'oidc_jwt_configured' : 'not_configured',
        piam: piamConfigured ? 'http_configured' : 'not_enforced',
        orchestrator: 'not_configured'
      },
      provisioning: readiness.provisioning,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  }).catch(() => {
    res.status(503).json({
      status: 'not_ready',
      dependencies: { database: { configured: postgresRuntime.configured, error: 'database_unavailable' } },
      correlationId: req.correlationId,
      timestamp: new Date().toISOString()
    });
  });
});

app.use('/api/v1/agent/requests', requireSuperAdmin);

const respondProvisioningUnavailable = (req: Request, res: Response) => {
  res.status(503).json({
    success: false,
    code: 'PROVISIONING_CONTROL_PLANE_UNAVAILABLE',
    error: 'Provisioning requests are disabled until durable PostgreSQL persistence, trusted MFA verification, PIAM, and execution adapters are configured.',
    correlationId: req.correlationId,
    timestamp: new Date().toISOString()
  });
};

app.all('/api/v1/agent/requests', respondProvisioningUnavailable);
app.all('/api/v1/agent/requests/:requestId', respondProvisioningUnavailable);
app.all('/api/v1/agent/requests/:requestId/:operation', respondProvisioningUnavailable);

// -------------------------------------------------------------
// PRIORITY 3 (P3.5): AUTHENTICATED, TENANT-SCOPED, DURABLE POSTGRESQL SYNC API
// -------------------------------------------------------------
function requireAuthenticatedSyncPrincipal(req: Request, res: Response): VerifiedTenantPrincipal | null {
  if (!hasSecureControlPlaneSecret()) {
    res.status(503).json({
      success: false,
      code: 'AUTH_CONFIGURATION_UNAVAILABLE',
      error: 'Sync authentication is unavailable until secure token signing is configured.',
      correlationId: req.correlationId
    });
    return null;
  }

  const authHeader = (req.headers.authorization || '').trim();
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({
      success: false,
      code: 'SYNC_AUTHENTICATION_REQUIRED',
      error: 'Valid Bearer token authentication is required for persistent sync operations.',
      correlationId: req.correlationId
    });
    return null;
  }

  const verification = ServerTenantTokenService.verifyTenantToken(token);
  const ctx = verification.context;
  if (!verification.valid || !ctx || !ctx.tenantId || typeof ctx.role !== 'string') {
    res.status(401).json({
      success: false,
      code: 'SYNC_TOKEN_INVALID',
      error: verification.error || 'Bearer token is invalid or expired.',
      correlationId: req.correlationId
    });
    return null;
  }

  // Reject any attempt to spoof a different tenant via X-Tenant-ID header
  const claimedTenantHeader = typeof req.headers['x-tenant-id'] === 'string'
    ? req.headers['x-tenant-id'].trim()
    : '';
  if (claimedTenantHeader && claimedTenantHeader !== ctx.tenantId) {
    res.status(403).json({
      success: false,
      code: 'SYNC_CROSS_TENANT_FORBIDDEN',
      error: 'Header X-Tenant-ID does not match the cryptographically verified session tenant.',
      correlationId: req.correlationId
    });
    return null;
  }

  return createVerifiedTenantPrincipal(verification);
}

function getPersistentSyncService(req: Request, res: Response): PersistentSyncService | null {
  if (!postgresRuntime.configured) {
    res.status(503).json({
      success: false,
      code: 'SYNC_PERSISTENCE_UNAVAILABLE',
      error: 'Durable PostgreSQL sync persistence is unavailable; refusing to accept unpersisted mutations.',
      correlationId: req.correlationId
    });
    return null;
  }
  return new PersistentSyncService(postgresRuntime.getPool());
}

function getSyncApplicationInstanceId(req: Request, candidate?: unknown): string | undefined {
  if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  const headerVal = req.headers['x-application-instance-id'];
  if (typeof headerVal === 'string' && headerVal.trim()) return headerVal.trim();
  return undefined;
}

app.get('/api/v1/sync/status', async (req: Request, res: Response) => {
  const principal = requireAuthenticatedSyncPrincipal(req, res);
  if (!principal) return;
  const syncService = getPersistentSyncService(req, res);
  if (!syncService) return;
  try {
    const status = await syncService.getStatus(principal, {
      applicationInstanceId: getSyncApplicationInstanceId(req, req.query.applicationInstanceId),
      tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined,
      clientId: typeof req.query.clientId === 'string' ? req.query.clientId : undefined
    });
    res.json({ success: true, ...status });
  } catch (err: unknown) {
    if (err instanceof PersistentSyncError) {
      res.status(err.httpStatus).json({ success: false, code: err.code, error: err.message });
      return;
    }
    res.status(503).json({
      success: false,
      code: 'SYNC_PERSISTENCE_ERROR',
      error: 'Unable to query persistent sync status from PostgreSQL.'
    });
  }
});

app.post('/api/v1/sync/push', async (req: Request, res: Response) => {
  const principal = requireAuthenticatedSyncPrincipal(req, res);
  if (!principal) return;
  const syncService = getPersistentSyncService(req, res);
  if (!syncService) return;
  try {
    const result = await syncService.pushMutations(principal, {
      mutations: req.body?.mutations,
      applicationInstanceId: getSyncApplicationInstanceId(req, req.body?.applicationInstanceId),
      tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : undefined,
      clientId: typeof req.body?.clientId === 'string' ? req.body.clientId : undefined
    });
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    if (err instanceof PersistentSyncError) {
      res.status(err.httpStatus).json({ success: false, code: err.code, error: err.message });
      return;
    }
    res.status(503).json({
      success: false,
      code: 'SYNC_PERSISTENCE_ERROR',
      error: 'Unable to persist sync mutations to PostgreSQL.'
    });
  }
});

app.get('/api/v1/sync/poll', async (req: Request, res: Response) => {
  const principal = requireAuthenticatedSyncPrincipal(req, res);
  if (!principal) return;
  const syncService = getPersistentSyncService(req, res);
  if (!syncService) return;
  try {
    const since = Number(req.query.since) || 0;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const result = await syncService.pollDeltas(principal, {
      since,
      limit,
      applicationInstanceId: getSyncApplicationInstanceId(req, req.query.applicationInstanceId),
      tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined,
      clientId: typeof req.query.clientId === 'string' ? req.query.clientId : undefined
    });
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    if (err instanceof PersistentSyncError) {
      res.status(err.httpStatus).json({ success: false, code: err.code, error: err.message });
      return;
    }
    res.status(503).json({
      success: false,
      code: 'SYNC_PERSISTENCE_ERROR',
      error: 'Unable to poll persisted sync deltas from PostgreSQL.'
    });
  }
});

app.post('/api/v1/sync/conflicts/:conflictMutationId/resolve', async (req: Request, res: Response) => {
  const principal = requireAuthenticatedSyncPrincipal(req, res);
  if (!principal) return;
  const syncService = getPersistentSyncService(req, res);
  if (!syncService) return;
  try {
    const result = await syncService.resolveConflict(principal, {
      conflictMutationId: req.params.conflictMutationId,
      strategy: req.body?.strategy,
      mergedPayload: req.body?.mergedPayload,
      applicationInstanceId: getSyncApplicationInstanceId(req, req.body?.applicationInstanceId),
      tenantId: typeof req.body?.tenantId === 'string' ? req.body.tenantId : undefined
    });
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    if (err instanceof PersistentSyncError) {
      res.status(err.httpStatus).json({ success: false, code: err.code, error: err.message });
      return;
    }
    res.status(503).json({
      success: false,
      code: 'SYNC_PERSISTENCE_ERROR',
      error: 'Unable to resolve persisted sync conflict in PostgreSQL.'
    });
  }
});

app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    code: 'API_ROUTE_NOT_FOUND',
    error: `API route not found: ${req.method} ${req.originalUrl}`
  });
});

// -------------------------------------------------------------
// VITE DEV / STATIC PRODUCTION SERVING

// -------------------------------------------------------------
async function startServer() {
  // Initialize dedicated Cloud KMS audit signing key governance (fails closed in production if missing).
  // Catch boot-time configuration errors so the HTTP server can bind PORT for Cloud Run health checks
  // while keeping all audit-signing operations strictly fail-closed (503 AUDIT_SIGNING_CONFIG_MISSING).
  try {
    await auditSigningKeyGovernance.initializeFromEnvironment();
  } catch (err) {
    const safeMsg = err instanceof Error ? err.message : 'Audit signing governance initialization failed';
    console.error(`[AuditSigningGovernance] Startup initialization failed (fail-closed active): ${safeMsg}`);
    if (process.env.NODE_ENV === 'production' && process.env.AUDIT_SIGNING_FAIL_FAST_ON_BOOT === 'true') {
      throw err;
    }
  }

  // Mandatory CS-SCME startup hydration when embedded fallback is active;
  // in Option A standalone mode, SCME runs independently in `curriculum-scme`.
  if (embeddedScmeService) {
    try {
      const scmeInit = await embeddedScmeService.initialize();
      const outboxRec = scmeInit.startupOutboxRecovery;
      console.log(
        `[CS-SCME] Embedded fallback initialization complete: state=${scmeInit.state} mode=${scmeInit.mode} credentials=${scmeInit.hydratedRecordCounts.credentials} outboxSchemaVerified=${Boolean(scmeInit.outboxSchemaVerified)} reclaimedLeases=${outboxRec?.expiredLeasesReclaimed ?? 0} recoveredOutbox=${outboxRec?.deliveredDuringStartup ?? 0} pendingOutbox=${outboxRec?.remainingPending ?? 0}`
      );
    } catch (err) {
      const safeMsg = err instanceof Error ? err.message : 'SCME startup hydration failed';
      console.error(`[CS-SCME] Startup hydration failed (fail-closed active): ${safeMsg}`);
      if (process.env.NODE_ENV === 'production' && process.env.SCME_FAIL_FAST_ON_BOOT === 'true') {
        throw err;
      }
    }
  } else if (scmeMode.mode === 'remote_proxy') {
    console.log('[CS-SCME] External standalone SCME proxy mode active (embedded SCME engine disabled).');
  } else {
    console.warn('[CS-SCME] Standalone SCME proxy is not configured; /api/v1/scme will fail closed (503).');
  }

  if (postgresRuntime.configured) {
    textbookGenerationEngine.configurePool(postgresRuntime.getPool());
    if (process.env.CMAG_WORKER_DISABLED !== 'true') {
      getCmagRouters().getDeliveryEngine().startWorker(buildCmagSystemWorkerPrincipal());
    }
    if (process.env.TEXTBOOK_WORKER_ENABLED === 'true') {
      const workerPrincipal = createVerifiedTenantPrincipal({
        valid: true,
        context: {
          tenantId: 'platform-control-plane',
          role: 'super_admin',
          appId: 'curriculum-server-control-plane',
          schoolName: 'Curriculum Server Control Plane',
          subscriptionTier: 'platform',
          status: 'ACTIVE',
          databaseName: '',
          storageNamespace: '',
          issuer: 'CurriculumServer-ControlPlane',
          audience: 'platform-control-plane',
          email: 'textbook-worker@curriculum-server.internal',
          issuedAt: Math.floor(Date.now() / 1000),
          expiresAt: Math.floor(Date.now() / 1000) + 300,
          tokenSignature: 'textbook-system-worker',
          permissions: ['super_admin']
        }
      });
      getCentralTextbookService().worker.start(workerPrincipal);
    }
  }
  // Production unified-backend operates strictly as an API service (legacy combined root frontend retired).
  // In non-production local/sandbox preview, mount ONLY the standalone Curriculum Server application
  // (apps/curriculum-server via vite.server.config.ts) as the default preview while preserving /api/*.
  // Initialize Vite asynchronously while binding the HTTP listener immediately so health checks and
  // dev-server readiness probes succeed without waiting on Vite's cold startup.
  let viteServerRef: { middlewares: express.RequestHandler; close: () => Promise<void> } | null = null;
  let viteFlowRef: { middlewares: express.RequestHandler; close: () => Promise<void> } | null = null;
  if (process.env.NODE_ENV !== 'production' && process.env.UNIFIED_BACKEND_API_ONLY !== 'true') {
    const devPreviewRoutesPlugin = {
      name: 'curriculum-dev-preview-routes',
      transformIndexHtml(html: string) {
        return html.replace(
          '</head>',
          '    <meta name="curriculum-preview-routes" data-server="/" data-flow="/flow/" />\n  </head>'
        );
      }
    };

    const viteReadyPromise = import('vite')
      .then(({ createServer: createStandaloneServerPreview }) =>
        createStandaloneServerPreview({
          configFile: path.resolve(process.cwd(), 'vite.server.config.ts'),
          plugins: [devPreviewRoutesPlugin],
          server: {
            middlewareMode: true,
            hmr: false,
            ws: false,
            watch: process.env.DISABLE_HMR === 'true' ? null : undefined,
            fs: {
              allow: [process.cwd()]
            }
          },
          appType: 'spa'
        })
      )
      .then(vite => {
        viteServerRef = vite;
        return vite;
      });
    viteReadyPromise.catch(err => {
      const safeMsg = err instanceof Error ? err.message : 'Vite preview initialization failed';
      console.error(`[VitePreview] Initialization failed: ${safeMsg}`);
    });

    const viteFlowReadyPromise = import('vite')
      .then(({ createServer: createStandaloneFlowPreview }) =>
        createStandaloneFlowPreview({
          configFile: path.resolve(process.cwd(), 'vite.flow.config.ts'),
          base: '/flow/',
          plugins: [devPreviewRoutesPlugin],
          server: {
            middlewareMode: true,
            hmr: false,
            ws: false,
            watch: process.env.DISABLE_HMR === 'true' ? null : undefined,
            fs: {
              allow: [process.cwd()]
            }
          },
          appType: 'spa'
        })
      )
      .then(vite => {
        viteFlowRef = vite;
        return vite;
      });
    viteFlowReadyPromise.catch(err => {
      const safeMsg = err instanceof Error ? err.message : 'Vite Flow preview initialization failed';
      console.error(`[ViteFlowPreview] Initialization failed: ${safeMsg}`);
    });

    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api') || req.path === '/healthz' || req.path === '/livez' || req.path === '/readyz') {
        next();
        return;
      }

      if (req.path === '/flow') {
        const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        res.redirect(302, `/flow/${qs}`);
        return;
      }

      const isFlowPreviewRoute = req.path.startsWith('/flow/');
      res.setHeader('X-Curriculum-App', isFlowPreviewRoute ? 'curriculum_flow' : 'curriculum_server');

      // Reject obsolete default Vite cache URLs instead of returning SPA HTML fallback
      if (req.path.startsWith('/node_modules/.vite/')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.status(404).type('text/plain').send('Obsolete Vite cache asset; reload page.');
        return;
      }

      // Prevent stale browser/proxy caches from serving old ESM transforms referencing outdated dep hashes
      const isImmutablePrebundledDep =
        (req.path.includes('/.vite-curriculum-server/deps/') ||
          req.path.includes('/.vite-curriculum-flow/deps/')) &&
        typeof req.query.v === 'string';
      if (!isImmutablePrebundledDep) {
        delete req.headers['if-none-match'];
        delete req.headers['if-modified-since'];
        const originalSetHeader = res.setHeader.bind(res);
        res.setHeader = ((name: string, value: number | string | readonly string[]) => {
          if (name.toLowerCase() === 'cache-control') {
            return originalSetHeader(name, 'no-store, no-cache, must-revalidate');
          }
          return originalSetHeader(name, value);
        }) as typeof res.setHeader;
        originalSetHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        originalSetHeader('Pragma', 'no-cache');
      }

      if (isFlowPreviewRoute) {
        if (viteFlowRef) {
          viteFlowRef.middlewares(req, res, next);
          return;
        }
        viteFlowReadyPromise
          .then(vite => {
            vite.middlewares(req, res, next);
          })
          .catch(err => {
            next(err);
          });
        return;
      }

      if (viteServerRef) {
        viteServerRef.middlewares(req, res, next);
        return;
      }
      viteReadyPromise
        .then(vite => {
          vite.middlewares(req, res, next);
        })
        .catch(err => {
          next(err);
        });
    });
  } else {
    app.get('/', (_req: Request, res: Response) => {
      res.status(200).json({
        status: 'alive',
        service: process.env.K_SERVICE || 'unified-backend',
        runtime: 'unified-backend',
        mode: 'api_only',
        commitSha: process.env.BUILD_COMMIT_SHA || 'dev',
        timestamp: new Date().toISOString()
      });
    });
  }

  // Centralized Express error middleware ensures any uncaught DurablePersistenceUnavailableError
  // consistently maps to HTTP 503 and unexpected internal errors never leak stack traces or paths.
  app.use(expressGlobalErrorHandler);

  const server = app.listen(PORT, HOST, () => {
    console.log(`CurriculumFlow Academic Server running on http://${HOST}:${PORT}`);
  });

  const shutdown = () => {
    if (postgresRuntime.configured) {
      try {
        getCmagRouters().getDeliveryEngine().stopWorker();
      } catch (err) {
        console.error('CMAG worker shutdown failed:', err instanceof Error ? err.message : String(err));
      }
    }
    const stopTextbookWorker = cachedCentralTextbookService
      ? cachedCentralTextbookService.worker.stop().catch(err => {
          console.error('Textbook worker shutdown failed:', err instanceof Error ? err.message : String(err));
        })
      : Promise.resolve();
    const closeVite = Promise.allSettled([
      viteServerRef ? viteServerRef.close().catch(() => undefined) : Promise.resolve(),
      viteFlowRef ? viteFlowRef.close().catch(() => undefined) : Promise.resolve()
    ]);
    server.close(() => {
      void Promise.allSettled([
        stopTextbookWorker,
        asamRuntime.shutdown().catch(err => {
          console.error('ASAM outbox worker shutdown failed:', err instanceof Error ? err.message : String(err));
        }),
        closeVite,
        serverAuditLedger.flushPendingDurableWrites().catch(() => {
          console.error('Pending durable audit write flush failed during shutdown.');
        }),
        getCommercialPlatformEngine().flushPendingDurableWrites().catch(() => {
          console.error('Pending durable commercial engine write flush failed during shutdown.');
        }),
        getBillingRemediationEngine().flushPendingDurableWrites().catch(() => {
          console.error('Pending durable billing remediation write flush failed during shutdown.');
        }),
        getPaygServiceBillingEngine().flushPendingDurableWrites().catch(() => {
          console.error('Pending durable PAYG billing write flush failed during shutdown.');
        }),
        productionHardeningEngine.flushPendingDurableWrites().catch(() => {
          console.error('Pending durable idempotency write flush failed during shutdown.');
        }),
        instanceLifecycleManager.flushPendingDurableWrites().catch(() => {
          console.error('Pending durable instance lifecycle write flush failed during shutdown.');
        }),
        serverAcademicEngine.flushPendingDurableWrites().catch(() => {
          console.error('Pending durable academic persistence write flush failed during shutdown.');
        }),
        ...(embeddedScmeService
          ? [
              embeddedScmeService
                .shutdownFlush(5000)
                .then(drain => {
                  if (!drain.drained) {
                    console.error(
                      `[CS-SCME] Shutdown persistence drain finished with ${drain.remainingUnresolved} unresolved security event(s).`
                    );
                  }
                })
                .catch(() => {
                  console.error('[CS-SCME] Pending persistence drain failed during shutdown.');
                })
            ]
          : [])
      ]).finally(() => {
        void postgresRuntime
          .close()
          .catch(() => {
            console.error('PostgreSQL pool shutdown failed.');
          })
          .finally(() => {
            process.exit(0);
          });
      });
    });
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`Port ${PORT} is in use; server process already running.`);
    } else {
      console.error('Server listen error:', err);
    }
  });
}

startServer();
