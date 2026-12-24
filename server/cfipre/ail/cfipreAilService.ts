import { createHash, randomUUID } from 'node:crypto';
import type {
  CampusLogisticsCapabilityId,
  CfipreActivationEvidenceBundle,
  CfipreCanonicalId,
  CfipreReadinessAssessment
} from '../../../packages/shared-types/src/cfipre';
import {
  CANONICAL_FOUNDATION_ID
} from '../../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  CANONICAL_FEATURE_SUITES
} from '../../../src/data/canonicalSchoolFeatureCatalog';
import type {
  CanonicalSuiteId
} from '../../../packages/shared-types/src/commercialBillingArchitecture';
import type { DeploymentTargetOption } from '../../../src/types/iiapEngine';
import type { CommercialPlatformEngine } from '../../commercial/commercialPlatformEngine';
import { classifyExecutionOperation } from '../../csiime/executionPolicyEngine';
import {
  CAMPUS_LOGISTICS_SUB_CAPABILITIES,
  CFIPRE_15_FEATURE_INVENTORY,
  CFIPRE_APPLICATIONS,
  CFIPRE_APPLICATION_SUITES
} from '../canonical15FeatureManifest';
import {
  CfipreProvisioningEngine,
  CfipreProvisioningError
} from '../provisioningEngine';
import {
  evaluateArchitectureWithIIAPE,
  type CfipreReadinessEvaluationOptions
} from '../readinessAndConfigService';
import { calculateAuthoritativeOpexBreakdown } from './billingAndOpexAdvisor';
import {
  VertexAiCfipreIntelligenceAdapter,
  type CfipreAilGeminiClient
} from './geminiIntelligenceAdapter';
import {
  createInitialRequirements,
  detectVoiceApprovalAttempt,
  inspectPromptSecurity
} from './promptSecurityAndExtraction';
import type {
  CfipreAilApprovalDecision,
  CfipreAilAuditEntry,
  CfipreAilCallerIdentity,
  CfipreAilCustomerEntitlementPolicy,
  CfipreAilDiagnosticReport,
  CfipreAilInfrastructureAvailabilitySnapshot,
  CfipreAilInputMode,
  CfipreAilSessionState,
  CfipreAilSubmitExecutionRequest,
  EvaluatedInfrastructureOption,
  ExtractedSchoolRequirements
} from './types';

export class CfipreAilError extends Error {
  constructor(
    public readonly code:
      | 'SESSION_NOT_FOUND'
      | 'CROSS_TENANT_ACCESS_DENIED'
      | 'INVALID_INPUT'
      | 'VOICE_APPROVAL_PROHIBITED'
      | 'STALE_ESTIMATE_SNAPSHOT'
      | 'APPROVAL_BLOCKED'
      | 'CUSTOMER_APPROVAL_REQUIRED'
      | 'COMMERCIAL_ENTITLEMENT_REQUIRED'
      | 'PLATFORM_ADMIN_REQUIRED'
      | 'OPTION_NOT_FOUND'
      | 'PROVISIONING_BLOCKED'
      | 'DIAGNOSIS_UNAVAILABLE'
      | 'DATABASE_UNAVAILABLE',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CfipreAilError';
  }
}

export interface CfipreAilAuditSink {
  record(entry: CfipreAilAuditEntry): void | Promise<void>;
}

export interface CfipreAilOrchestratorSubmissionHook {
  notifyProvisioningRun(params: {
    sessionId: string;
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    contractId: string;
    contractHash: string;
    deploymentTarget: DeploymentTargetOption;
    selectedFeatures: readonly CfipreCanonicalId[];
    selectedSuites?: readonly CanonicalSuiteId[];
    optionalCapabilities?: readonly string[];
    compositionHash?: string;
    priceBookVersion?: string | null;
    commercialEntitlementId?: string | null;
    correlationId?: string;
    actorUserId: string;
    actorEmail?: string;
    actorRole: string;
    isPlatformAdmin: boolean;
  }): Promise<{ orchestratorRunId: string } | null>;
}

export interface CfipreAilCommercialEntitlementVerifier {
  verifyCommercialEntitlement(input: {
    sessionId: string;
    customerId: string;
    tenantId: string;
    schoolId: string;
    commercialEntitlementId: string | null;
    expectedSnapshotHash: string | null;
    opexSnapshotHash: string;
  }): Promise<{
    authorized: boolean;
    code?: string;
    reason?: string;
    httpStatus?: number;
    entitlementId?: string | null;
    invoiceReference?: string | null;
    paymentReference?: string | null;
    snapshotHash?: string | null;
    mode?: 'provider_settlement' | 'authorized_zero_payment' | null;
    verifiedAt?: string | null;
  }>;
}

export interface CfipreAilServiceOptions {
  readonly cfipreEngine?: CfipreProvisioningEngine;
  readonly commercialEngine: CommercialPlatformEngine;
  readonly geminiClient?: CfipreAilGeminiClient;
  readonly readinessOptions?: CfipreReadinessEvaluationOptions;
  readonly defaultAvailability?: CfipreAilInfrastructureAvailabilitySnapshot;
  readonly auditSink?: CfipreAilAuditSink;
  readonly orchestratorHook?: CfipreAilOrchestratorSubmissionHook;
  readonly commercialEntitlementVerifier?: CfipreAilCommercialEntitlementVerifier;
}

const DEFAULT_AVAILABILITY: CfipreAilInfrastructureAvailabilitySnapshot = {
  availableRegions: ['europe-west1', 'europe-west4', 'us-central1'],
  availableDeploymentTargets: [
    'shared_application_infrastructure',
    'dedicated_cloud_run_service',
    'dedicated_gcp_project'
  ]
};

const SUITE_TO_CFIPRE_FEATURES: Readonly<Record<CanonicalSuiteId, readonly CfipreCanonicalId[]>> = Object.freeze(
  Object.fromEntries(
    CANONICAL_FEATURE_SUITES.map(suite => [
      suite.suiteId,
      suite.suiteId === 'administration'
        ? [CANONICAL_FOUNDATION_ID, ...suite.requiredFeatureIds]
        : [...suite.requiredFeatureIds]
    ])
  ) as unknown as Record<CanonicalSuiteId, readonly CfipreCanonicalId[]>
);

function stableSha256(payload: unknown): string {
  const canonicalize = (val: unknown): string => {
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    if (Array.isArray(val)) return `[${val.map(canonicalize).join(',')}]`;
    const obj = val as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map(k => `${JSON.stringify(k)}:${canonicalize(obj[k])}`)
      .join(',')}}`;
  };
  return createHash('sha256').update(canonicalize(payload), 'utf8').digest('hex');
}

function buildOptionMetadata(target: DeploymentTargetOption): {
  optionId: string;
  label: string;
  securityIsolationSummary: string;
  upgradePath: string;
  requiresInternalHumanApproval: boolean;
  internalApprovalReason: string | null;
} {
  if (target === 'dedicated_gcp_project') {
    return {
      optionId: 'opt_dedicated_gcp_project',
      label: 'Dedicated Sovereign GCP Project',
      securityIsolationSummary:
        'Single-tenant Google Cloud project, dedicated Cloud SQL PostgreSQL, dedicated Cloud Run, isolated KMS & VPC perimeter.',
      upgradePath: 'Highest isolation tier; supports custom enterprise compliance SLAs and regional expansion.',
      requiresInternalHumanApproval: true,
      internalApprovalReason:
        'Standalone dedicated Google Cloud project creation and Cloud Billing association strictly require independent internal human/PIAM approval.'
    };
  }
  if (target === 'dedicated_cloud_run_service') {
    return {
      optionId: 'opt_dedicated_cloud_run',
      label: 'Dedicated Cloud Run & Isolated Cloud SQL',
      securityIsolationSummary:
        'Dedicated Cloud Run compute service with isolated Cloud SQL PostgreSQL database, Forced RLS, and dedicated backup window.',
      upgradePath: 'Can upgrade to a Dedicated Sovereign GCP Project with zero schema migration breakage.',
      requiresInternalHumanApproval: true,
      internalApprovalReason:
        'Standalone dedicated school infrastructure (Cloud Run + Cloud SQL) strictly requires separate internal human/PIAM approval before execution.'
    };
  }
  return {
    optionId: 'opt_shared_multitenant',
    label: 'Shared Multi-Tenant Cloud (Supabase RLS)',
    securityIsolationSummary:
      'Shared Curriculum Flow Cloud Run runtime with PostgreSQL Forced Row-Level Security (RLS) and SIRAT F0 per-school auth isolation.',
    upgradePath:
      'Seamless upgrade path to Dedicated Cloud Run + Cloud SQL or Dedicated GCP Project as enrollment grows.',
    requiresInternalHumanApproval: false,
    internalApprovalReason: null
  };
}

export class CfipreAiIntelligenceService {
  private readonly sessions = new Map<string, CfipreAilSessionState>();
  private readonly cfipreEngine: CfipreProvisioningEngine;
  private readonly commercialEngine: CommercialPlatformEngine;
  private readonly geminiClient: CfipreAilGeminiClient;
  private readonly defaultAvailability: CfipreAilInfrastructureAvailabilitySnapshot;
  private readonly readinessOptions?: CfipreReadinessEvaluationOptions;
  private readonly auditSink?: CfipreAilAuditSink;
  private readonly orchestratorHook?: CfipreAilOrchestratorSubmissionHook;
  private readonly commercialEntitlementVerifier?: CfipreAilCommercialEntitlementVerifier;

  constructor(options: CfipreAilServiceOptions) {
    this.cfipreEngine = options.cfipreEngine ?? new CfipreProvisioningEngine();
    this.commercialEngine = options.commercialEngine;
    this.geminiClient = options.geminiClient ?? new VertexAiCfipreIntelligenceAdapter();
    this.defaultAvailability = options.defaultAvailability ?? DEFAULT_AVAILABILITY;
    this.readinessOptions = options.readinessOptions;
    this.auditSink = options.auditSink;
    this.orchestratorHook = options.orchestratorHook;
    this.commercialEntitlementVerifier = options.commercialEntitlementVerifier;
  }

  getCatalog() {
    const publicCatalog = this.commercialEngine.getPublicCommercialCatalog();
    const book = this.commercialEngine.getActivePriceBook();
    const suites = book.items
      .filter(i => i.itemCategory === 'application_suite' && i.isActive)
      .map(i => ({
        suiteId: i.canonicalSuiteId,
        serviceId: i.serviceId,
        displayName: i.displayName,
        description: i.description,
        // Never leak unpublished draft prices via the public catalog discovery endpoint
        threeTermPriceNgn: publicCatalog.available ? (i.threeTermPriceNgn ?? i.amountNgn) : null,
        currency: i.currency,
        includedFeatures: i.canonicalSuiteId ? SUITE_TO_CFIPRE_FEATURES[i.canonicalSuiteId] : []
      }));

    return {
      applications: CFIPRE_APPLICATIONS,
      applicationSuites: CFIPRE_APPLICATION_SUITES,
      canonicalFeatures: CFIPRE_15_FEATURE_INVENTORY,
      campusLogisticsCapabilities: CAMPUS_LOGISTICS_SUB_CAPABILITIES,
      commercialSuites: suites,
      priceBookVersionCode: publicCatalog.available ? publicCatalog.versionCode : null,
      priceBookStatus: publicCatalog.available ? 'PUBLISHED' : 'UNPUBLISHED_FAIL_CLOSED',
      publishedPricingAvailable: publicCatalog.available,
      availability: this.defaultAvailability
    };
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  hydrateSession(session: CfipreAilSessionState): void {
    if (!session?.sessionId) return;
    const normalized: CfipreAilSessionState = {
      ...session,
      commercialStages: session.commercialStages ?? {
        infrastructureAssessment: session.evaluatedOptions.length > 0 ? 'completed' : 'not_started',
        customerOpexApproval: session.customerApproval?.status ?? 'not_requested',
        commercialAgreement: 'not_issued',
        invoice: 'not_issued',
        paymentInitialization: 'not_started',
        paymentSettlement: 'unpaid',
        internalPlatformAdminApproval: session.internalApproval?.status ?? 'not_required',
        provisioningAuthorization: 'blocked'
      },
      commercialEntitlement: session.commercialEntitlement ?? {
        entitlementId: null,
        invoiceReference: null,
        paymentReference: null,
        snapshotHash: null,
        mode: null,
        active: false,
        verifiedAt: null
      }
    };
    this.sessions.set(normalized.sessionId, normalized);
  }

  private emitAudit(
    session: CfipreAilSessionState,
    actorUserId: string,
    eventType: CfipreAilAuditEntry['eventType'],
    summary: string,
    metadata: Record<string, unknown> = {}
  ): CfipreAilAuditEntry {
    const entry: CfipreAilAuditEntry = {
      eventId: `ail_aud_${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      sessionId: session.sessionId,
      tenantId: session.tenantId,
      schoolId: session.schoolId,
      actorUserId,
      eventType,
      summary,
      metadata
    };
    session.auditTrail.push(entry);
    if (this.auditSink) {
      Promise.resolve(this.auditSink.record(entry)).catch(() => {
        // Non-fatal in-memory mirror already retained on session.auditTrail
      });
    }
    return entry;
  }

  private assertSessionAccess(sessionId: string, caller: CfipreAilCallerIdentity): CfipreAilSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new CfipreAilError('SESSION_NOT_FOUND', `CFIPRE-AIL session '${sessionId}' was not found.`, 404);
    }
    const isOwner =
      session.ownerCustomerId === caller.customerId &&
      session.tenantId === caller.tenantId &&
      session.schoolId === caller.schoolId;

    if (!caller.isPlatformAdmin && !isOwner) {
      this.emitAudit(
        session,
        caller.userId,
        'CROSS_TENANT_ACCESS_BLOCKED',
        `Blocked unauthorized cross-school/cross-customer access attempt by '${caller.userId}' (tenant=${caller.tenantId}, school=${caller.schoolId}).`,
        {
          attemptedCustomerId: caller.customerId,
          attemptedTenantId: caller.tenantId,
          attemptedSchoolId: caller.schoolId
        }
      );
      throw new CfipreAilError(
        'CROSS_TENANT_ACCESS_DENIED',
        'Access denied: you can only view or manage provisioning sessions belonging to your authenticated school account.',
        403
      );
    }
    return session;
  }

  createSession(
    caller: CfipreAilCallerIdentity,
    input?: {
      schoolName?: string;
      applicationInstanceId?: string;
      targetCustomerId?: string;
      targetTenantId?: string;
      targetSchoolId?: string;
      entitlementPolicy?: CfipreAilCustomerEntitlementPolicy;
      availabilitySnapshot?: CfipreAilInfrastructureAvailabilitySnapshot;
    }
  ): CfipreAilSessionState {
    // Only platform admins may create sessions on behalf of another tenant/school; customers are strictly bound to their own verified identity
    const ownerCustomerId =
      caller.isPlatformAdmin && input?.targetCustomerId?.trim()
        ? input.targetCustomerId.trim()
        : caller.customerId;
    const tenantId =
      caller.isPlatformAdmin && input?.targetTenantId?.trim()
        ? input.targetTenantId.trim()
        : caller.tenantId;
    const schoolId =
      caller.isPlatformAdmin && input?.targetSchoolId?.trim()
        ? input.targetSchoolId.trim()
        : caller.schoolId;

    if (!ownerCustomerId || !tenantId || !schoolId) {
      throw new CfipreAilError(
        'INVALID_INPUT',
        'Authenticated customerId, tenantId, and schoolId are required to start a provisioning session.',
        400
      );
    }

    const now = new Date().toISOString();
    const sessionId = `cfipre_ail_${randomUUID()}`;
    const applicationInstanceId = input?.applicationInstanceId?.trim() || `appinst_${randomUUID().slice(0, 12)}`;

    const session: CfipreAilSessionState = {
      sessionId,
      ownerCustomerId,
      ownerUserId: caller.userId,
      tenantId,
      schoolId,
      applicationInstanceId,
      lifecycleState: 'DISCOVERY',
      entitlementPolicy: input?.entitlementPolicy ?? {},
      availabilitySnapshot: input?.availabilitySnapshot ?? this.defaultAvailability,
      requirements: createInitialRequirements(input?.schoolName ?? null),
      readinessAssessment: null,
      evaluatedOptions: [],
      selectedOptionId: null,
      activeSnapshotHash: null,
      customerApproval: {
        status: 'not_requested',
        decision: null,
        snapshotHash: null,
        optionId: null,
        priceBookVersionId: null,
        approvedGrossTotalNgn: null,
        approvedMonthlyRecurringNgn: null,
        approvedByUserId: null,
        approvedByEmail: null,
        interactionChannel: null,
        note: null,
        recordedAt: null,
        invalidatedAt: null,
        invalidationReason: null
      },
      commercialStages: {
        infrastructureAssessment: 'not_started',
        customerOpexApproval: 'not_requested',
        commercialAgreement: 'not_issued',
        invoice: 'not_issued',
        paymentInitialization: 'not_started',
        paymentSettlement: 'unpaid',
        internalPlatformAdminApproval: 'not_required',
        provisioningAuthorization: 'blocked'
      },
      commercialEntitlement: {
        entitlementId: null,
        invoiceReference: null,
        paymentReference: null,
        snapshotHash: null,
        mode: null,
        active: false,
        verifiedAt: null
      },
      internalApproval: {
        required: false,
        status: 'not_required',
        reason: null,
        approverUserId: null,
        approverEmail: null,
        piamApprovalId: null,
        note: null,
        recordedAt: null
      },
      execution: {
        cfipreRequestId: null,
        contract: null,
        run: null,
        orchestratorRunId: null,
        activated: false,
        firstAdminOnboardingGuidance: [],
        submittedAt: null,
        lastUpdatedAt: null
      },
      diagnostics: [],
      conversation: [
        {
          turnId: `turn_${randomUUID().slice(0, 10)}`,
          role: 'assistant',
          inputMode: 'text',
          content:
            'Welcome to the Curriculum Server CFIPRE Provisioning Intelligence Assistant. Describe your school size, required suites (Administration, Teaching, Assessment/CBT, Accounts & Billing, Campus Logistics), and hosting preference by typing or speaking — I will validate readiness with CFIPRE and calculate an authoritative OPEX breakdown.',
          timestamp: now,
          voiceSpokenSummary:
            'Welcome to the Curriculum Server Provisioning Assistant. Tell me your student count, required suites, and whether you prefer shared or dedicated hosting.'
        }
      ],
      auditTrail: [],
      createdAt: now,
      updatedAt: now
    };

    this.emitAudit(session, caller.userId, 'SESSION_CREATED', 'Initialized tenant-isolated CFIPRE-AIL session.', {
      ownerCustomerId,
      tenantId,
      schoolId,
      applicationInstanceId
    });
    this.sessions.set(sessionId, session);
    return session;
  }

  getSession(sessionId: string, caller: CfipreAilCallerIdentity): CfipreAilSessionState {
    return this.assertSessionAccess(sessionId, caller);
  }

  private resolveCfipreFeaturesForRequirements(req: ExtractedSchoolRequirements): {
    features: CfipreCanonicalId[];
    campusLogisticsCapabilities: CampusLogisticsCapabilityId[];
  } {
    const featureSet = new Set<CfipreCanonicalId>(['school_instance_iam']);
    const suites: CanonicalSuiteId[] =
      req.selectedSuites.length > 0 ? req.selectedSuites : ['administration'];

    for (const suite of suites) {
      for (const fid of SUITE_TO_CFIPRE_FEATURES[suite] || []) {
        featureSet.add(fid);
      }
    }
    for (const fid of req.requestedFeatures) {
      featureSet.add(fid);
    }

    let logisticsCaps = [...req.campusLogisticsCapabilities];
    if (featureSet.has('campus_logistics') && logisticsCaps.length === 0) {
      // Safe default provisionable sub-capabilities (excludes readiness-gated vehicle tracking unless explicitly requested)
      logisticsCaps = ['digital_library', 'boarding_hostel', 'school_transport'];
    }

    return {
      features: Array.from(featureSet),
      campusLogisticsCapabilities: logisticsCaps
    };
  }

  private checkEntitlements(
    policy: CfipreAilCustomerEntitlementPolicy,
    req: ExtractedSchoolRequirements,
    resolvedFeatures: readonly CfipreCanonicalId[],
    deploymentTarget: DeploymentTargetOption
  ): string[] {
    const violations: string[] = [];

    if (typeof policy.maxStudents === 'number' && req.expectedStudents && req.expectedStudents > policy.maxStudents) {
      violations.push(
        `Requested student capacity (${req.expectedStudents.toLocaleString('en-NG')}) exceeds account entitlement limit (${policy.maxStudents.toLocaleString('en-NG')} students).`
      );
    }
    if (policy.allowedSuites && policy.allowedSuites.length > 0) {
      const allowed = new Set(policy.allowedSuites);
      const unauthorizedSuites = req.selectedSuites.filter(s => !allowed.has(s));
      if (unauthorizedSuites.length > 0) {
        violations.push(
          `Requested suite(s) [${unauthorizedSuites.join(', ')}] are outside your current entitlement (${policy.planName || 'account policy'}).`
        );
      }
    }
    if (policy.allowedFeatures && policy.allowedFeatures.length > 0) {
      const allowedF = new Set(policy.allowedFeatures);
      const unauthorizedFeatures = resolvedFeatures.filter(f => f !== 'school_instance_iam' && !allowedF.has(f));
      if (unauthorizedFeatures.length > 0) {
        violations.push(
          `Requested feature(s) [${unauthorizedFeatures.join(', ')}] exceed your account feature entitlement.`
        );
      }
    }
    if (policy.allowedDeploymentTargets && policy.allowedDeploymentTargets.length > 0) {
      if (!policy.allowedDeploymentTargets.includes(deploymentTarget)) {
        violations.push(
          `Deployment topology '${deploymentTarget}' is not included in your current entitlement tier (${policy.planName || 'account policy'}).`
        );
      }
    }
    if (policy.allowCustomDomain === false && req.customDomainRequested) {
      violations.push('Custom domain white-labelling is not enabled under your current account entitlement.');
    }

    return violations;
  }

  private checkInfrastructureAvailability(
    availability: CfipreAilInfrastructureAvailabilitySnapshot,
    region: string,
    deploymentTarget: DeploymentTargetOption,
    unrecognizedRequests: readonly string[]
  ): { available: boolean; reason: string | null } {
    if (unrecognizedRequests.length > 0) {
      return {
        available: false,
        reason: unrecognizedRequests.join(' ')
      };
    }
    if (availability.unavailableRegions?.[region]) {
      return {
        available: false,
        reason: `Region '${region}' is currently unavailable: ${availability.unavailableRegions[region]}`
      };
    }
    if (availability.availableRegions.length > 0 && !availability.availableRegions.includes(region)) {
      return {
        available: false,
        reason: `Region '${region}' is not an available Curriculum Server deployment region. Available regions: ${availability.availableRegions.join(', ')}.`
      };
    }
    if (availability.unavailableDeploymentTargets?.[deploymentTarget]) {
      return {
        available: false,
        reason: availability.unavailableDeploymentTargets[deploymentTarget]
      };
    }
    if (!availability.availableDeploymentTargets.includes(deploymentTarget)) {
      return {
        available: false,
        reason: `Infrastructure option '${deploymentTarget}' is currently unavailable in this environment.`
      };
    }
    return { available: true, reason: null };
  }

  private async evaluateAllOptions(
    session: CfipreAilSessionState,
    requirements: ExtractedSchoolRequirements
  ): Promise<{
    readiness: CfipreReadinessAssessment;
    options: EvaluatedInfrastructureOption[];
    recommendedOptionId: string;
  }> {
    const { features, campusLogisticsCapabilities } = this.resolveCfipreFeaturesForRequirements(requirements);
    const readiness = await this.cfipreEngine.evaluateReadiness(
      {
        applicationId: 'app_curriculum_flow',
        features,
        ...(features.includes('campus_logistics') ? { campusLogisticsCapabilities } : {})
      },
      {
        ...this.readinessOptions,
        ...(session.availabilitySnapshot.unavailableSharedServices?.length
          ? {
              unavailableSharedServices:
                session.availabilitySnapshot.unavailableSharedServices as CfipreReadinessEvaluationOptions['unavailableSharedServices']
            }
          : {})
      }
    );

    const targets: DeploymentTargetOption[] = [
      'shared_application_infrastructure',
      'dedicated_cloud_run_service',
      'dedicated_gcp_project'
    ];

    const expectedStudents = requirements.expectedStudents ?? 200;
    const expectedConcurrentUsers =
      requirements.expectedConcurrentUsers ?? Math.max(25, Math.round(expectedStudents * 0.25));

    const evaluated: EvaluatedInfrastructureOption[] = [];

    for (const target of targets) {
      const meta = buildOptionMetadata(target);
      const avail = this.checkInfrastructureAvailability(
        session.availabilitySnapshot,
        requirements.region,
        target,
        requirements.unrecognizedRequests
      );
      const entitlementViolations = this.checkEntitlements(
        session.entitlementPolicy,
        requirements,
        features,
        target
      );
      const financialBreakdown = calculateAuthoritativeOpexBreakdown(
        this.commercialEngine,
        requirements,
        target
      );

      // Build IIAPE architecture profile safely (supply placeholder valid project fields only for preview when target is dedicated_gcp_project)
      const architectureProfile = evaluateArchitectureWithIIAPE({
        customerId: session.ownerCustomerId,
        customerName: requirements.schoolName || session.schoolId,
        instanceType: 'full_school_management',
        expectedStudents,
        expectedFaculty: requirements.expectedStaff ?? Math.max(15, Math.round(expectedStudents / 18)),
        expectedConcurrentUsers,
        dataVolumeGb: target === 'shared_application_infrastructure' ? 20 : 100,
        availabilitySla: target === 'dedicated_gcp_project' ? '99.99' : '99.9',
        requiresDedicatedDatabase: target !== 'shared_application_infrastructure',
        requiresCustomDomain: requirements.customDomainRequested,
        securityTier:
          target === 'dedicated_gcp_project'
            ? 'sovereign'
            : target === 'dedicated_cloud_run_service'
              ? 'strict'
              : 'standard',
        budgetPreference:
          requirements.budgetPreference === 'enterprise'
            ? 'performance_unbounded'
            : requirements.budgetPreference,
        requestedDeploymentTarget: target,
        createProject: target === 'dedicated_gcp_project',
        ...(target === 'dedicated_gcp_project'
          ? {
              projectId: requirements.requestedProjectId || `school-${session.schoolId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 16) || 'tenant'}-01`,
              parentOrganizationId: requirements.parentOrganizationId || '797788066041'
            }
          : {})
      });

      const executionPolicy = classifyExecutionOperation({
        operationType:
          target === 'dedicated_gcp_project'
            ? 'new_gcp_project_creation'
            : target === 'dedicated_cloud_run_service'
              ? 'dedicated_school_cloud_run_service'
              : 'tenant_schema_provisioning',
        targetApplication: 'curriculum_flow',
        infrastructureArchitecture:
          target === 'dedicated_gcp_project'
            ? 'dedicated_gcp_project'
            : target === 'dedicated_cloud_run_service'
              ? 'dedicated_cloud_run_shared_project'
              : 'shared_multitenant',
        environment: 'production',
        tenantId: session.tenantId,
        schoolId: session.schoolId,
        requiresNewGcpProject: target === 'dedicated_gcp_project',
        requiresBillingAssociation: target === 'dedicated_gcp_project'
      });

      const readinessBlockers = readiness.blockers
        .filter(b => b.severity === 'blocking')
        .map(b => `[${b.code}] ${b.message}`);

      const snapshotHash = stableSha256({
        tenantId: session.tenantId,
        schoolId: session.schoolId,
        optionId: meta.optionId,
        deploymentTarget: target,
        region: requirements.region,
        expectedStudents,
        selectedSuites: [...requirements.selectedSuites].sort(),
        resolvedFeatures: [...readiness.composition.resolvedFeatures].sort(),
        campusLogisticsCapabilities: [...campusLogisticsCapabilities].sort(),
        customDomainRequested: requirements.customDomainRequested,
        customDomainHostname: requirements.customDomainHostname,
        acquisitionModel: requirements.acquisitionModel,
        subscriptionSchedule: requirements.subscriptionSchedule,
        priceBookVersionId: financialBreakdown.priceBookVersionId,
        recurringTotalMonthlyNgn: financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn,
        initialPayableGrossTotalNgn: financialBreakdown.customerBillableCharges.initialPayableGrossTotalNgn
      });

      evaluated.push({
        optionId: meta.optionId,
        label: meta.label,
        deploymentTarget: target,
        recommended: false,
        cheaperAlternative: false,
        available: avail.available,
        availabilityReason: avail.reason,
        entitled: entitlementViolations.length === 0,
        entitlementViolations,
        requiresInternalHumanApproval: Boolean(
          meta.requiresInternalHumanApproval ||
            executionPolicy.approvalPolicy.requiresPiam ||
            executionPolicy.approvalPolicy.requiresGitHubEnvironmentApproval
        ),
        internalApprovalReason: meta.internalApprovalReason,
        executionPath: executionPolicy.classification,
        architectureProfile,
        financialBreakdown,
        readinessStatus: readiness.status,
        readinessProvisionable: readiness.provisionable,
        readinessBlockers,
        resolvedFeatures: [...readiness.composition.resolvedFeatures],
        autoAddedDependencies: [...(readiness.composition.autoIncludedDependencies ?? [])],
        infrastructureSpecs: {
          computeAllocation: `${architectureProfile.resourceAllocation.cpu} / ${architectureProfile.resourceAllocation.memory}`,
          scalingBounds: `${architectureProfile.resourceAllocation.minInstances}–${architectureProfile.resourceAllocation.maxInstances} Cloud Run instances`,
          databaseTopology:
            target === 'dedicated_gcp_project'
              ? 'Dedicated Cloud SQL PostgreSQL instance in isolated school GCP project'
              : target === 'dedicated_cloud_run_service'
                ? 'Dedicated school PostgreSQL database with strict tenant isolation'
                : 'Isolated school PostgreSQL schema & RLS boundary on managed Cloud SQL',
          storageAllocation:
            target === 'dedicated_gcp_project'
              ? 'Dedicated school Cloud Storage bucket (CMEK/isolated project IAM)'
              : target === 'dedicated_cloud_run_service'
                ? 'Dedicated school Cloud Storage bucket with school-scoped IAM'
                : 'School-isolated Cloud Storage prefix & access boundary',
          securityProfile: architectureProfile.securityProfile,
          region: requirements.region
        },
        upgradePath: meta.upgradePath,
        securityIsolationSummary: meta.securityIsolationSummary,
        capacitySummary: `${expectedStudents.toLocaleString('en-NG')} students (${financialBreakdown.studentCapacityTierName}) • ${architectureProfile.resourceAllocation.cpu} / ${architectureProfile.resourceAllocation.memory}`,
        snapshotHash
      });
    }

    // Determine primary target matching customer's explicit preference or workload sizing
    let preferredTarget: DeploymentTargetOption;
    if (requirements.preferredDeploymentTarget) {
      preferredTarget = requirements.preferredDeploymentTarget;
    } else if (requirements.budgetPreference === 'economy' || expectedStudents <= 1200) {
      preferredTarget = 'shared_application_infrastructure';
    } else if (expectedStudents > 4000 || requirements.securityTier === 'sovereign') {
      preferredTarget = 'dedicated_gcp_project';
    } else {
      preferredTarget = 'dedicated_cloud_run_service';
    }

    const primaryOption = evaluated.find(o => o.deploymentTarget === preferredTarget) ?? evaluated[0];
    const primaryMonthly = primaryOption.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn;

    const finalOptions = evaluated.map(opt => ({
      ...opt,
      recommended: opt.optionId === primaryOption.optionId,
      cheaperAlternative:
        opt.optionId !== primaryOption.optionId &&
        opt.available &&
        opt.entitled &&
        opt.financialBreakdown.pricingAvailable &&
        opt.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn < primaryMonthly
    }));

    return {
      readiness,
      options: finalOptions,
      recommendedOptionId: primaryOption.optionId
    };
  }

  private invalidateApprovalIfHashChanged(
    session: CfipreAilSessionState,
    newSnapshotHash: string,
    actorUserId: string,
    reason: string
  ): boolean {
    if (
      session.customerApproval.status === 'approved' &&
      session.customerApproval.snapshotHash &&
      session.customerApproval.snapshotHash !== newSnapshotHash
    ) {
      const now = new Date().toISOString();
      (session as { customerApproval: CfipreAilSessionState['customerApproval'] }).customerApproval = {
        ...session.customerApproval,
        status: 'invalidated_by_change',
        invalidatedAt: now,
        invalidationReason: reason
      };
      // Also reset pending internal approval and commercial entitlement binding because configuration/price changed
      if (session.internalApproval.status !== 'not_required') {
        (session as { internalApproval: CfipreAilSessionState['internalApproval'] }).internalApproval = {
          required: session.internalApproval.required,
          status: session.internalApproval.required ? 'pending_internal_approval' : 'not_required',
          reason: session.internalApproval.reason,
          approverUserId: null,
          approverEmail: null,
          piamApprovalId: null,
          note: null,
          recordedAt: null
        };
      }
      (session as { commercialEntitlement: CfipreAilSessionState['commercialEntitlement'] }).commercialEntitlement = {
        ...session.commercialEntitlement,
        active: false
      };
      (session as { commercialStages: CfipreAilSessionState['commercialStages'] }).commercialStages = {
        ...session.commercialStages,
        customerOpexApproval: 'invalidated_by_change',
        commercialAgreement:
          session.commercialStages.commercialAgreement === 'accepted' ? 'superseded' : session.commercialStages.commercialAgreement,
        internalPlatformAdminApproval: session.internalApproval.status,
        provisioningAuthorization: 'blocked'
      };
      this.emitAudit(
        session,
        actorUserId,
        'CUSTOMER_APPROVAL_INVALIDATED',
        'Prior customer billing approval invalidated due to material configuration or price change.',
        {
          previousSnapshotHash: session.customerApproval.snapshotHash,
          newSnapshotHash,
          reason
        }
      );
      return true;
    }
    return false;
  }

  async processMessage(
    sessionId: string,
    caller: CfipreAilCallerIdentity,
    input: {
      message: string;
      inputMode?: CfipreAilInputMode;
    }
  ): Promise<{
    session: CfipreAilSessionState;
    blockedBySecurityPolicy: boolean;
    voiceApprovalBlocked: boolean;
    approvalInvalidated: boolean;
  }> {
    const session = this.assertSessionAccess(sessionId, caller);
    const rawMessage = typeof input.message === 'string' ? input.message.trim() : '';
    if (!rawMessage || rawMessage.length > 4000) {
      throw new CfipreAilError(
        'INVALID_INPUT',
        'Message must be between 1 and 4000 characters.',
        400
      );
    }

    const inputMode: CfipreAilInputMode = input.inputMode === 'voice' ? 'voice' : 'text';
    const now = new Date().toISOString();

    session.conversation.push({
      turnId: `turn_${randomUUID().slice(0, 10)}`,
      role: 'customer',
      inputMode,
      content: rawMessage,
      timestamp: now
    });

    // 1. Prompt-injection, policy-bypass, billing-bypass, privilege-escalation, cross-tenant exfiltration guard
    const securityCheck = inspectPromptSecurity(rawMessage);
    if (securityCheck.blocked) {
      const refusal =
        `Request blocked by Curriculum Server security policy (${securityCheck.ruleCode}): ${securityCheck.matchedReason} ` +
        'CFIPRE readiness validation, tenant isolation, authoritative billing approval, and PIAM/internal governance rules cannot be bypassed via conversation.';

      session.conversation.push({
        turnId: `turn_${randomUUID().slice(0, 10)}`,
        role: 'assistant',
        inputMode: 'text',
        content: refusal,
        timestamp: new Date().toISOString(),
        securityEventCode: securityCheck.ruleCode ?? 'POLICY_BYPASS_ATTEMPT',
        voiceSpokenSummary:
          'This request was blocked because Curriculum Server security, billing, and governance rules cannot be bypassed.'
      });
      (session as { updatedAt: string }).updatedAt = new Date().toISOString();

      this.emitAudit(session, caller.userId, 'PROMPT_INJECTION_BLOCKED', refusal, {
        ruleCode: securityCheck.ruleCode,
        inputMode
      });

      return {
        session,
        blockedBySecurityPolicy: true,
        voiceApprovalBlocked: false,
        approvalInvalidated: false
      };
    }

    // 2. Voice approval guard — voice NEVER authorizes billing or provisioning
    const voiceApprovalBlocked = inputMode === 'voice' && detectVoiceApprovalAttempt(rawMessage);
    if (voiceApprovalBlocked) {
      this.emitAudit(
        session,
        caller.userId,
        'VOICE_APPROVAL_REJECTED',
        'Blocked attempt to authorize billing or provisioning via voice speech; explicit authenticated UI confirmation is mandatory.',
        { transcriptLength: rawMessage.length }
      );
    }

    // 3. Extract structured requirements via Gemini (or deterministic fallback)
    const extracted = await this.geminiClient.extractStructuredRequirements({
      customerMessage: rawMessage,
      currentRequirements: session.requirements
    });

    // 4. Authoritative CFIPRE readiness + entitlement + availability + CommercialPlatformEngine OPEX evaluation
    const evaluated = await this.evaluateAllOptions(session, extracted.requirements);
    const selectedOption =
      evaluated.options.find(o => o.optionId === evaluated.recommendedOptionId) ?? evaluated.options[0] ?? null;

    // 5. Material change invalidation check
    const approvalInvalidated = selectedOption
      ? this.invalidateApprovalIfHashChanged(
          session,
          selectedOption.snapshotHash,
          caller.userId,
          'School configuration, capacity, feature set, or authoritative OPEX quote changed after prior approval.'
        )
      : false;

    const mutable = session as {
      requirements: ExtractedSchoolRequirements;
      readinessAssessment: CfipreReadinessAssessment | null;
      evaluatedOptions: EvaluatedInfrastructureOption[];
      selectedOptionId: string | null;
      activeSnapshotHash: string | null;
      lifecycleState: CfipreAilSessionState['lifecycleState'];
      internalApproval: CfipreAilSessionState['internalApproval'];
      updatedAt: string;
    };

    mutable.requirements = extracted.requirements;
    mutable.readinessAssessment = evaluated.readiness;
    mutable.evaluatedOptions = evaluated.options;
    mutable.selectedOptionId = selectedOption?.optionId ?? null;
    mutable.activeSnapshotHash = selectedOption?.snapshotHash ?? null;

    const canRequestApproval = Boolean(
      selectedOption &&
        selectedOption.available &&
        selectedOption.entitled &&
        selectedOption.readinessProvisionable &&
        selectedOption.financialBreakdown.pricingAvailable
    );

    if (approvalInvalidated) {
      mutable.lifecycleState = canRequestApproval ? 'AWAITING_CUSTOMER_APPROVAL' : 'RECOMMENDATION_READY';
    } else if (session.customerApproval.status !== 'approved') {
      mutable.lifecycleState = canRequestApproval ? 'AWAITING_CUSTOMER_APPROVAL' : 'RECOMMENDATION_READY';
    }

    if (selectedOption) {
      mutable.internalApproval = {
        ...session.internalApproval,
        required: selectedOption.requiresInternalHumanApproval,
        status: selectedOption.requiresInternalHumanApproval
          ? session.internalApproval.status === 'approved' && !approvalInvalidated
            ? 'approved'
            : 'pending_internal_approval'
          : 'not_required',
        reason: selectedOption.internalApprovalReason
      };
    }

    // 6. Compose grounded conversational response
    const composed = await this.geminiClient.composeConversationalResponse({
      customerMessage: rawMessage,
      inputMode,
      voiceApprovalBlocked,
      requirements: extracted.requirements,
      options: evaluated.options,
      selectedOption,
      approvalInvalidated
    });

    session.conversation.push({
      turnId: `turn_${randomUUID().slice(0, 10)}`,
      role: 'assistant',
      inputMode: 'text',
      content: composed.assistantMessage,
      timestamp: new Date().toISOString(),
      clarifyingQuestions: composed.clarifyingQuestions,
      voiceSpokenSummary: composed.spokenSummary
    });

    // Generate helpful diagnosis immediately if selected option is blocked
    if (selectedOption && !canRequestApproval) {
      const failureCategory: CfipreAilDiagnosticReport['failureCategory'] = !selectedOption.available
        ? 'infrastructure_unavailable'
        : !selectedOption.entitled
          ? 'entitlement_exceeded'
          : !selectedOption.readinessProvisionable
            ? 'cfipre_readiness_blocked'
            : 'pricing_unavailable';

      const reasons = [
        ...(selectedOption.availabilityReason ? [selectedOption.availabilityReason] : []),
        ...selectedOption.entitlementViolations,
        ...selectedOption.readinessBlockers,
        ...(selectedOption.financialBreakdown.pricingUnavailableReason
          ? [selectedOption.financialBreakdown.pricingUnavailableReason]
          : [])
      ];

      const diagnosis = await this.geminiClient.diagnoseFailure({
        failureCategory,
        failureReasons: reasons,
        selectedOption,
        alternativeOptions: evaluated.options,
        requirements: extracted.requirements
      });
      session.diagnostics.push(diagnosis);
      this.emitAudit(session, caller.userId, 'FAILURE_DIAGNOSIS_GENERATED', diagnosis.plainLanguageSummary, {
        failureCategory,
        source: diagnosis.source
      });
    }

    mutable.updatedAt = new Date().toISOString();

    this.emitAudit(session, caller.userId, 'MESSAGE_PROCESSED', 'Processed conversational provisioning turn.', {
      inputMode,
      extractionSource: extracted.source,
      selectedOptionId: selectedOption?.optionId ?? null,
      snapshotHash: selectedOption?.snapshotHash ?? null,
      pricingAvailable: selectedOption?.financialBreakdown.pricingAvailable ?? false
    });
    if (selectedOption?.financialBreakdown.pricingAvailable) {
      this.emitAudit(session, caller.userId, 'ESTIMATE_GENERATED', 'Generated authoritative OPEX financial estimate.', {
        optionId: selectedOption.optionId,
        priceBookVersionId: selectedOption.financialBreakdown.priceBookVersionId,
        monthlyRecurringNgn: selectedOption.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn,
        initialPayableGrossTotalNgn: selectedOption.financialBreakdown.customerBillableCharges.initialPayableGrossTotalNgn
      });
    }

    return {
      session,
      blockedBySecurityPolicy: false,
      voiceApprovalBlocked,
      approvalInvalidated
    };
  }

  selectOption(
    sessionId: string,
    caller: CfipreAilCallerIdentity,
    optionId: string
  ): { session: CfipreAilSessionState; approvalInvalidated: boolean } {
    const session = this.assertSessionAccess(sessionId, caller);
    const chosen = session.evaluatedOptions.find(o => o.optionId === optionId);
    if (!chosen) {
      throw new CfipreAilError('OPTION_NOT_FOUND', `Infrastructure option '${optionId}' is not in this session.`, 404);
    }

    const approvalInvalidated = this.invalidateApprovalIfHashChanged(
      session,
      chosen.snapshotHash,
      caller.userId,
      `Customer switched selected infrastructure option to '${chosen.label}'.`
    );

    const mutable = session as {
      selectedOptionId: string | null;
      activeSnapshotHash: string | null;
      lifecycleState: CfipreAilSessionState['lifecycleState'];
      internalApproval: CfipreAilSessionState['internalApproval'];
      requirements: ExtractedSchoolRequirements;
      updatedAt: string;
    };

    mutable.selectedOptionId = chosen.optionId;
    mutable.activeSnapshotHash = chosen.snapshotHash;
    mutable.requirements = {
      ...session.requirements,
      preferredDeploymentTarget: chosen.deploymentTarget,
      requiresDedicatedDatabase: chosen.deploymentTarget !== 'shared_application_infrastructure',
      createNewGcpProject: chosen.deploymentTarget === 'dedicated_gcp_project'
    };

    const readyForApproval =
      chosen.available &&
      chosen.entitled &&
      chosen.readinessProvisionable &&
      chosen.financialBreakdown.pricingAvailable;

    if (approvalInvalidated || session.customerApproval.status !== 'approved') {
      mutable.lifecycleState = readyForApproval ? 'AWAITING_CUSTOMER_APPROVAL' : 'RECOMMENDATION_READY';
    }
    mutable.internalApproval = {
      ...session.internalApproval,
      required: chosen.requiresInternalHumanApproval,
      status: chosen.requiresInternalHumanApproval ? 'pending_internal_approval' : 'not_required',
      reason: chosen.internalApprovalReason
    };
    mutable.updatedAt = new Date().toISOString();

    this.emitAudit(session, caller.userId, 'OPTION_SELECTED', `Selected option '${chosen.label}'.`, {
      optionId: chosen.optionId,
      deploymentTarget: chosen.deploymentTarget,
      snapshotHash: chosen.snapshotHash,
      approvalInvalidated
    });

    return { session, approvalInvalidated };
  }

  recordCustomerApproval(
    sessionId: string,
    caller: CfipreAilCallerIdentity,
    input: {
      decision: CfipreAilApprovalDecision;
      expectedSnapshotHash: string;
      interactionChannel: string;
      note?: string;
    }
  ): CfipreAilSessionState {
    const session = this.assertSessionAccess(sessionId, caller);

    // Strictly forbid voice or non-interactive approval
    if (input.interactionChannel !== 'authenticated_ui_action') {
      this.emitAudit(
        session,
        caller.userId,
        'VOICE_APPROVAL_REJECTED',
        `Rejected billing approval attempted via non-interactive channel '${String(input.interactionChannel)}'.`,
        { interactionChannel: input.interactionChannel }
      );
      throw new CfipreAilError(
        'VOICE_APPROVAL_PROHIBITED',
        'Voice input or non-interactive channels cannot authorize billing or provisioning. Explicit authenticated customer confirmation is required.',
        400
      );
    }

    const selectedOption = session.evaluatedOptions.find(o => o.optionId === session.selectedOptionId);
    if (!selectedOption || !session.activeSnapshotHash) {
      throw new CfipreAilError(
        'APPROVAL_BLOCKED',
        'No evaluated provisioning recommendation is available to approve.',
        422
      );
    }

    if (input.expectedSnapshotHash !== session.activeSnapshotHash) {
      throw new CfipreAilError(
        'STALE_ESTIMATE_SNAPSHOT',
        'The configuration or financial estimate has changed since it was last reviewed. Please review the updated estimate before confirming.',
        409,
        {
          expectedSnapshotHash: input.expectedSnapshotHash,
          activeSnapshotHash: session.activeSnapshotHash
        }
      );
    }

    const now = new Date().toISOString();
    const mutable = session as {
      customerApproval: CfipreAilSessionState['customerApproval'];
      lifecycleState: CfipreAilSessionState['lifecycleState'];
      updatedAt: string;
    };

    if (input.decision === 'DECLINE') {
      mutable.customerApproval = {
        ...session.customerApproval,
        status: 'declined',
        decision: 'DECLINE',
        snapshotHash: selectedOption.snapshotHash,
        optionId: selectedOption.optionId,
        priceBookVersionId: selectedOption.financialBreakdown.priceBookVersionId,
        approvedGrossTotalNgn: null,
        approvedMonthlyRecurringNgn: null,
        approvedByUserId: caller.userId,
        approvedByEmail: caller.email ?? null,
        interactionChannel: 'authenticated_ui_action',
        note: input.note?.trim() || 'Customer declined the billing estimate.',
        recordedAt: now
      };
      mutable.lifecycleState = 'DECLINED';
      mutable.updatedAt = now;
      this.emitAudit(session, caller.userId, 'CUSTOMER_APPROVAL_RECORDED', 'Customer declined billing estimate; provisioning will not proceed.', {
        decision: 'DECLINE',
        optionId: selectedOption.optionId
      });
      return session;
    }

    if (input.decision === 'REQUEST_CONFIGURATION_CHANGES') {
      mutable.customerApproval = {
        ...session.customerApproval,
        status: 'changes_requested',
        decision: 'REQUEST_CONFIGURATION_CHANGES',
        snapshotHash: selectedOption.snapshotHash,
        optionId: selectedOption.optionId,
        priceBookVersionId: selectedOption.financialBreakdown.priceBookVersionId,
        approvedGrossTotalNgn: null,
        approvedMonthlyRecurringNgn: null,
        approvedByUserId: caller.userId,
        approvedByEmail: caller.email ?? null,
        interactionChannel: 'authenticated_ui_action',
        note: input.note?.trim() || 'Customer requested configuration changes before approval.',
        recordedAt: now
      };
      mutable.lifecycleState = 'REVISION_REQUESTED';
      mutable.updatedAt = now;
      this.emitAudit(session, caller.userId, 'CUSTOMER_APPROVAL_RECORDED', 'Customer requested configuration changes prior to approval.', {
        decision: 'REQUEST_CONFIGURATION_CHANGES',
        note: input.note ?? null
      });
      return session;
    }

    // APPROVE_AND_PROCEED — strictly verify all gates BEFORE accepting approval
    const blockReasons: string[] = [];
    if (!selectedOption.available) {
      blockReasons.push(selectedOption.availabilityReason || 'Selected infrastructure option is unavailable.');
    }
    if (!selectedOption.entitled) {
      blockReasons.push(...selectedOption.entitlementViolations);
    }
    if (!selectedOption.readinessProvisionable) {
      blockReasons.push(...selectedOption.readinessBlockers);
    }
    if (!selectedOption.financialBreakdown.pricingAvailable) {
      blockReasons.push(
        selectedOption.financialBreakdown.pricingUnavailableReason || 'Authoritative pricing is incomplete.'
      );
    }

    if (blockReasons.length > 0) {
      throw new CfipreAilError(
        'APPROVAL_BLOCKED',
        `Cannot approve configuration while authoritative blockers remain: ${blockReasons.join(' ')}`,
        422,
        { blockReasons }
      );
    }

    mutable.customerApproval = {
      status: 'approved',
      decision: 'APPROVE_AND_PROCEED',
      snapshotHash: selectedOption.snapshotHash,
      optionId: selectedOption.optionId,
      priceBookVersionId: selectedOption.financialBreakdown.priceBookVersionId,
      approvedGrossTotalNgn: selectedOption.financialBreakdown.customerBillableCharges.initialPayableGrossTotalNgn,
      approvedMonthlyRecurringNgn: selectedOption.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn,
      approvedByUserId: caller.userId,
      approvedByEmail: caller.email ?? null,
      interactionChannel: 'authenticated_ui_action',
      note: input.note?.trim() || 'Customer explicitly approved authoritative OPEX quote and configuration.',
      recordedAt: now,
      invalidatedAt: null,
      invalidationReason: null
    };
    mutable.lifecycleState = 'CUSTOMER_APPROVED';
    // Customer OPEX estimate approval is strictly distinct from commercial agreement, invoice,
    // payment settlement, commercial entitlement, and internal Platform Admin approval.
    (session as { commercialStages: CfipreAilSessionState['commercialStages'] }).commercialStages = {
      ...session.commercialStages,
      infrastructureAssessment: 'completed',
      customerOpexApproval: 'approved',
      provisioningAuthorization: session.commercialEntitlement.active
        ? 'authorized'
        : 'awaiting_payment_or_entitlement'
    };
    mutable.updatedAt = now;

    this.emitAudit(
      session,
      caller.userId,
      'CUSTOMER_APPROVAL_RECORDED',
      `Customer explicitly approved OPEX estimate for '${selectedOption.label}' at ₦${Math.round(
        selectedOption.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn
      ).toLocaleString('en-NG')}/month (payment settlement and active commercial entitlement remain separately required before provisioning).`,
      {
        decision: 'APPROVE_AND_PROCEED',
        optionId: selectedOption.optionId,
        snapshotHash: selectedOption.snapshotHash,
        priceBookVersionId: selectedOption.financialBreakdown.priceBookVersionId,
        initialPayableGrossTotalNgn: selectedOption.financialBreakdown.customerBillableCharges.initialPayableGrossTotalNgn
      }
    );

    return session;
  }

  /**
   * Binds an independently verified commercial entitlement (settled payment or Platform-Admin
   * authorized zero-payment) to this CFIPRE-AIL session for the active configuration snapshot.
   */
  bindVerifiedCommercialEntitlement(
    sessionId: string,
    caller: CfipreAilCallerIdentity,
    binding: {
      entitlementId: string;
      invoiceReference: string | null;
      paymentReference: string | null;
      snapshotHash: string;
      mode: 'provider_settlement' | 'authorized_zero_payment';
      verifiedAt?: string;
    }
  ): CfipreAilSessionState {
    const session = this.assertSessionAccess(sessionId, caller);
    if (!session.activeSnapshotHash || binding.snapshotHash !== session.activeSnapshotHash) {
      throw new CfipreAilError(
        'STALE_ESTIMATE_SNAPSHOT',
        'Commercial entitlement snapshot does not match the active CFIPRE configuration snapshot.',
        409
      );
    }
    const now = binding.verifiedAt ?? new Date().toISOString();
    (session as { commercialEntitlement: CfipreAilSessionState['commercialEntitlement'] }).commercialEntitlement = {
      entitlementId: binding.entitlementId,
      invoiceReference: binding.invoiceReference,
      paymentReference: binding.paymentReference,
      snapshotHash: binding.snapshotHash,
      mode: binding.mode,
      active: true,
      verifiedAt: now
    };
    (session as { commercialStages: CfipreAilSessionState['commercialStages'] }).commercialStages = {
      ...session.commercialStages,
      commercialAgreement: 'accepted',
      invoice: binding.mode === 'provider_settlement' ? 'paid' : session.commercialStages.invoice,
      paymentInitialization: binding.mode === 'provider_settlement' ? 'initialized' : session.commercialStages.paymentInitialization,
      paymentSettlement: binding.mode === 'authorized_zero_payment' ? 'zero_payment_authorized' : 'verified',
      provisioningAuthorization:
        session.internalApproval.required && session.internalApproval.status !== 'approved'
          ? 'awaiting_internal_approval'
          : 'authorized'
    };
    (session as { updatedAt: string }).updatedAt = now;
    this.emitAudit(
      session,
      caller.userId,
      'COMMERCIAL_ENTITLEMENT_VERIFIED',
      `Bound verified commercial entitlement '${binding.entitlementId}' (${binding.mode}) to CFIPRE-AIL session.`,
      {
        entitlementId: binding.entitlementId,
        invoiceReference: binding.invoiceReference,
        paymentReference: binding.paymentReference,
        mode: binding.mode
      }
    );
    return session;
  }

  recordInternalHumanApproval(
    sessionId: string,
    caller: CfipreAilCallerIdentity,
    input: {
      decision: 'approved' | 'rejected';
      piamApprovalId?: string | null;
      note?: string;
    }
  ): CfipreAilSessionState {
    if (!caller.isPlatformAdmin) {
      throw new CfipreAilError(
        'PLATFORM_ADMIN_REQUIRED',
        'Internal human-in-the-loop approval for standalone dedicated infrastructure requires platform administrator authority.',
        403
      );
    }
    const session = this.assertSessionAccess(sessionId, caller);
    const now = new Date().toISOString();

    const mutable = session as {
      internalApproval: CfipreAilSessionState['internalApproval'];
      commercialStages: CfipreAilSessionState['commercialStages'];
      lifecycleState: CfipreAilSessionState['lifecycleState'];
      updatedAt: string;
    };

    mutable.internalApproval = {
      ...session.internalApproval,
      required: true,
      status: input.decision,
      approverUserId: caller.userId,
      approverEmail: caller.email ?? null,
      piamApprovalId: input.piamApprovalId ?? null,
      note: input.note?.trim() || null,
      recordedAt: now
    };
    mutable.commercialStages = {
      ...session.commercialStages,
      internalPlatformAdminApproval: input.decision,
      provisioningAuthorization:
        input.decision === 'rejected'
          ? 'blocked'
          : session.commercialEntitlement.active
            ? 'authorized'
            : 'awaiting_payment_or_entitlement'
    };
    if (input.decision === 'rejected') {
      mutable.lifecycleState = 'PROVISIONING_FAILED';
    }
    mutable.updatedAt = now;

    this.emitAudit(
      session,
      caller.userId,
      'INTERNAL_APPROVAL_RECORDED',
      `Internal human governance reviewer ${input.decision} standalone dedicated provisioning.`,
      {
        decision: input.decision,
        piamApprovalId: input.piamApprovalId ?? null,
        note: input.note ?? null
      }
    );

    return session;
  }

  async submitApprovedProvisioning(
    sessionId: string,
    caller: CfipreAilCallerIdentity,
    submitInput?: CfipreAilSubmitExecutionRequest
  ): Promise<CfipreAilSessionState> {
    const session = this.assertSessionAccess(sessionId, caller);

    const selectedOption = session.evaluatedOptions.find(o => o.optionId === session.selectedOptionId);
    if (!selectedOption || !session.activeSnapshotHash) {
      throw new CfipreAilError('PROVISIONING_BLOCKED', 'No selected recommendation exists for submission.', 422);
    }

    // 1. Enforce valid, non-invalidated explicit customer OPEX estimate approval
    if (
      session.customerApproval.status !== 'approved' ||
      session.customerApproval.snapshotHash !== session.activeSnapshotHash
    ) {
      throw new CfipreAilError(
        'CUSTOMER_APPROVAL_REQUIRED',
        session.customerApproval.status === 'invalidated_by_change'
          ? 'Prior customer OPEX approval was invalidated after configuration changes. Fresh explicit customer approval is required before provisioning.'
          : 'Explicit authenticated customer OPEX estimate approval is required before initiating provisioning.',
        409
      );
    }

    // 1b. Mandatory Commercial Entitlement & Verified Payment Settlement / Zero-Payment Gate:
    // Customer OPEX estimate approval NEVER constitutes payment settlement or provisioning authority.
    const requestedEntitlementId =
      submitInput?.commercialEntitlementId?.trim() || session.commercialEntitlement.entitlementId || null;
    const requestedCommercialSnapshotHash =
      submitInput?.commercialSnapshotHash?.trim() || session.commercialEntitlement.snapshotHash || null;

    if (this.commercialEntitlementVerifier) {
      const check = await this.commercialEntitlementVerifier.verifyCommercialEntitlement({
        sessionId: session.sessionId,
        customerId: session.ownerCustomerId,
        tenantId: session.tenantId,
        schoolId: session.schoolId,
        commercialEntitlementId: requestedEntitlementId,
        expectedSnapshotHash: requestedCommercialSnapshotHash,
        opexSnapshotHash: session.activeSnapshotHash
      });
      if (!check.authorized) {
        (session as { commercialStages: CfipreAilSessionState['commercialStages'] }).commercialStages = {
          ...session.commercialStages,
          provisioningAuthorization: 'awaiting_payment_or_entitlement'
        };
        this.emitAudit(
          session,
          caller.userId,
          'COMMERCIAL_ENTITLEMENT_BLOCKED',
          check.reason ||
            'Provisioning blocked: customer OPEX approval alone does not authorize provisioning without accepted commercial agreement, verified payment settlement (or authorized zero-payment), and active commercial entitlement.',
          {
            code: check.code || 'COMMERCIAL_ENTITLEMENT_REQUIRED',
            commercialEntitlementId: requestedEntitlementId
          }
        );
        throw new CfipreAilError(
          'COMMERCIAL_ENTITLEMENT_REQUIRED',
          check.reason ||
            'Customer OPEX estimate approval does not authorize provisioning. Accepted commercial agreement, verified payment settlement (or authorized zero-payment), and an active commercial entitlement are required.',
          check.httpStatus ?? 402,
          { code: check.code || 'COMMERCIAL_ENTITLEMENT_REQUIRED' }
        );
      }
      (session as { commercialEntitlement: CfipreAilSessionState['commercialEntitlement'] }).commercialEntitlement = {
        entitlementId: check.entitlementId ?? requestedEntitlementId,
        invoiceReference: check.invoiceReference ?? session.commercialEntitlement.invoiceReference,
        paymentReference: check.paymentReference ?? session.commercialEntitlement.paymentReference,
        snapshotHash: check.snapshotHash ?? session.activeSnapshotHash,
        mode: check.mode ?? 'provider_settlement',
        active: true,
        verifiedAt: check.verifiedAt ?? new Date().toISOString()
      };
      (session as { commercialStages: CfipreAilSessionState['commercialStages'] }).commercialStages = {
        ...session.commercialStages,
        infrastructureAssessment: 'completed',
        customerOpexApproval: 'approved',
        commercialAgreement: 'accepted',
        invoice: check.mode === 'authorized_zero_payment' ? session.commercialStages.invoice : 'paid',
        paymentInitialization:
          check.mode === 'authorized_zero_payment' ? session.commercialStages.paymentInitialization : 'initialized',
        paymentSettlement: check.mode === 'authorized_zero_payment' ? 'zero_payment_authorized' : 'verified',
        provisioningAuthorization:
          selectedOption.requiresInternalHumanApproval && session.internalApproval.status !== 'approved'
            ? session.internalApproval.status === 'rejected'
              ? 'blocked'
              : 'awaiting_internal_approval'
            : 'authorized'
      };
    } else if (
      !session.commercialEntitlement.active ||
      !session.commercialEntitlement.entitlementId ||
      session.commercialEntitlement.snapshotHash !== session.activeSnapshotHash
    ) {
      (session as { commercialStages: CfipreAilSessionState['commercialStages'] }).commercialStages = {
        ...session.commercialStages,
        provisioningAuthorization: 'awaiting_payment_or_entitlement'
      };
      this.emitAudit(
        session,
        caller.userId,
        'COMMERCIAL_ENTITLEMENT_BLOCKED',
        'Provisioning blocked fail-closed: customer OPEX estimate approval alone cannot authorize provisioning without a verified commercial entitlement.',
        {
          commercialEntitlementId: requestedEntitlementId
        }
      );
      throw new CfipreAilError(
        'COMMERCIAL_ENTITLEMENT_REQUIRED',
        'Customer OPEX estimate approval does not authorize provisioning. Accepted commercial agreement, verified payment settlement (or Platform-Admin-authorized zero-payment), and an active commercial entitlement are mandatory.',
        402
      );
    }

    // 2. Re-verify CFIPRE readiness & entitlements right before contract creation
    if (!selectedOption.available || !selectedOption.entitled || !selectedOption.readinessProvisionable || !selectedOption.financialBreakdown.pricingAvailable) {
      throw new CfipreAilError(
        'PROVISIONING_BLOCKED',
        'Authoritative CFIPRE readiness, entitlement, availability, or pricing gate blocked submission.',
        422
      );
    }

    const { features, campusLogisticsCapabilities } = this.resolveCfipreFeaturesForRequirements(session.requirements);
    const isDedicatedProject = selectedOption.deploymentTarget === 'dedicated_gcp_project';
    const isDedicatedCloudRun = selectedOption.deploymentTarget === 'dedicated_cloud_run_service';
    const idempotencyKey = `cfipre-ail:${session.sessionId}:${selectedOption.snapshotHash.slice(0, 16)}`;

    // 3. Reuse locked CFIPRE contract if resuming after internal human approval, or create immutable contract via CfipreProvisioningEngine
    const reuseLockedContract = Boolean(
      session.execution.cfipreRequestId &&
      session.execution.contract &&
      session.execution.contract.requestId === session.execution.cfipreRequestId &&
      session.customerApproval.snapshotHash === session.activeSnapshotHash
    );

    const requestId = reuseLockedContract
      ? session.execution.cfipreRequestId!
      : (
          await this.cfipreEngine.createProvisioningRequest(
            {
              customerId: session.ownerCustomerId,
              organizationId: session.requirements.schoolName || session.schoolId,
              schoolId: session.schoolId,
              tenantId: session.tenantId,
              applicationInstanceId: session.applicationInstanceId,
              composition: {
                applicationId: 'app_curriculum_flow',
                features,
                ...(features.includes('campus_logistics') ? { campusLogisticsCapabilities } : {})
              },
              expectedStudents: session.requirements.expectedStudents ?? 200,
              expectedConcurrentUsers: session.requirements.expectedConcurrentUsers ?? 60,
              securityTier: session.requirements.securityTier,
              requestedDeploymentTarget: selectedOption.deploymentTarget,
              createNewProject: isDedicatedProject,
              projectId: isDedicatedProject
                ? session.requirements.requestedProjectId || `school-${session.schoolId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 16) || 'tenant'}-01`
                : null,
              parentOrganizationId: isDedicatedProject
                ? session.requirements.parentOrganizationId || '797788066041'
                : undefined,
              billingAssociationRequired: isDedicatedProject,
              productionInfrastructureApply: isDedicatedCloudRun || isDedicatedProject,
              customDomainHostname: session.requirements.customDomainHostname,
              region: session.requirements.region,
              idempotencyKey,
              requestedBy: session.ownerUserId
            },
            this.readinessOptions
          )
        ).requestId;

    const contract = reuseLockedContract
      ? session.execution.contract!
      : await this.cfipreEngine.generateProvisioningContract(
          requestId,
          undefined,
          { readinessOptions: this.readinessOptions }
        );

    const now = new Date().toISOString();
    const mutable = session as {
      lifecycleState: CfipreAilSessionState['lifecycleState'];
      execution: CfipreAilSessionState['execution'];
      internalApproval: CfipreAilSessionState['internalApproval'];
      commercialStages: CfipreAilSessionState['commercialStages'];
      updatedAt: string;
    };

    mutable.execution = {
      ...session.execution,
      cfipreRequestId: requestId,
      contract,
      submittedAt: session.execution.submittedAt ?? now,
      lastUpdatedAt: now
    };

    // 4. Dual-Approval Separation: Dedicated standalone school infrastructure ALWAYS requires separate internal human approval!
    const needsInternalHumanApproval =
      selectedOption.requiresInternalHumanApproval || contract.requiresHumanApproval;

    if (needsInternalHumanApproval && session.internalApproval.status === 'rejected') {
      mutable.commercialStages = {
        ...session.commercialStages,
        internalPlatformAdminApproval: 'rejected',
        provisioningAuthorization: 'blocked'
      };
      mutable.lifecycleState = 'PROVISIONING_FAILED';
      mutable.updatedAt = now;
      this.emitAudit(
        session,
        caller.userId,
        'PROVISIONING_OR_VERIFICATION_FAILED',
        'Provisioning blocked: mandatory independent internal Platform Administrator / PIAM approval was rejected.',
        {
          contractId: contract.contractId,
          contractHash: contract.contractHash,
          deploymentTarget: selectedOption.deploymentTarget
        }
      );
      throw new CfipreAilError(
        'PROVISIONING_BLOCKED',
        'Standalone dedicated infrastructure provisioning was rejected during internal Platform Administrator / PIAM governance review.',
        403
      );
    }

    if (needsInternalHumanApproval && session.internalApproval.status !== 'approved') {
      mutable.internalApproval = {
        ...session.internalApproval,
        required: true,
        status: 'pending_internal_approval',
        reason:
          selectedOption.internalApprovalReason ||
          'Standalone dedicated infrastructure requires independent internal human/PIAM approval.'
      };
      mutable.commercialStages = {
        ...session.commercialStages,
        internalPlatformAdminApproval: 'pending_internal_approval',
        provisioningAuthorization: 'awaiting_internal_approval'
      };
      mutable.lifecycleState = 'AWAITING_INTERNAL_HUMAN_APPROVAL';
      mutable.updatedAt = now;

      this.emitAudit(
        session,
        caller.userId,
        'INTERNAL_APPROVAL_REQUESTED',
        'Customer commercial entitlement verified; standalone dedicated infrastructure queued for mandatory independent internal human/PIAM approval.',
        {
          contractId: contract.contractId,
          contractHash: contract.contractHash,
          deploymentTarget: selectedOption.deploymentTarget
        }
      );

      session.conversation.push({
        turnId: `turn_${randomUUID().slice(0, 10)}`,
        role: 'assistant',
        inputMode: 'text',
        content:
          `Your commercial entitlement is verified and CFIPRE contract ${contract.contractId} is locked. ` +
          `Because ${selectedOption.label} provisions standalone dedicated infrastructure, it is now awaiting independent internal human/PIAM approval before execution begins. Customer billing approval does not bypass internal infrastructure governance.`,
        timestamp: now
      });

      return session;
    }

    mutable.commercialStages = {
      ...session.commercialStages,
      internalPlatformAdminApproval: needsInternalHumanApproval ? 'approved' : 'not_required',
      provisioningAuthorization: 'authorized'
    };

    // 5. Mandatory handoff to the authoritative Feature Provisioning Orchestrator (WP3 invariant).
    // Direct CFIPRE execution without an authoritative Orchestrator run ID is strictly prohibited.
    if (!this.orchestratorHook) {
      mutable.execution = {
        ...mutable.execution,
        orchestratorRunId: null,
        activated: false,
        lastUpdatedAt: new Date().toISOString()
      };
      mutable.lifecycleState = 'PROVISIONING_FAILED';
      mutable.updatedAt = new Date().toISOString();
      this.emitAudit(
        session,
        caller.userId,
        'PROVISIONING_OR_VERIFICATION_FAILED',
        'Blocked provisioning execution: Feature Provisioning Orchestrator is not configured; silent direct CFIPRE fallback is prohibited.',
        { contractId: contract.contractId, contractHash: contract.contractHash }
      );
      throw new CfipreAilError(
        'PROVISIONING_BLOCKED',
        'Feature Provisioning Orchestrator is mandatory for execution and is not configured. Direct CFIPRE fallback is prohibited.',
        503
      );
    }

    mutable.lifecycleState = 'PROVISIONING_IN_PROGRESS';
    this.emitAudit(
      session,
      caller.userId,
      'ORCHESTRATOR_SUBMISSION_STARTED',
      `Submitted approved CFIPRE contract ${contract.contractId} to the authoritative Feature Provisioning Orchestrator.`,
      {
        contractId: contract.contractId,
        contractHash: contract.contractHash,
        deploymentTarget: selectedOption.deploymentTarget
      }
    );

    let orchestratorRunId: string | null = null;
    let orchestratorFailureReason: string | null = null;
    try {
      const hookResult = await this.orchestratorHook.notifyProvisioningRun({
        sessionId: session.sessionId,
        tenantId: session.tenantId,
        schoolId: session.schoolId,
        applicationInstanceId: session.applicationInstanceId,
        contractId: contract.contractId,
        contractHash: contract.contractHash,
        deploymentTarget: selectedOption.deploymentTarget,
        selectedFeatures: contract.selectedFeatures.map(f => f.featureId),
        selectedSuites: session.requirements.selectedSuites.length > 0
          ? [...session.requirements.selectedSuites]
          : ['administration'],
        optionalCapabilities: [...campusLogisticsCapabilities],
        compositionHash: selectedOption.snapshotHash,
        priceBookVersion: selectedOption.financialBreakdown.priceBookVersionCode ?? null,
        commercialEntitlementId: session.commercialEntitlement.entitlementId,
        correlationId: `corr_${session.sessionId}_${contract.contractHash.slice(0, 12)}`,
        actorUserId: caller.userId,
        actorEmail: caller.email,
        actorRole: caller.role,
        isPlatformAdmin: caller.isPlatformAdmin
      });
      orchestratorRunId = hookResult?.orchestratorRunId?.trim() || null;
      if (!orchestratorRunId) {
        orchestratorFailureReason =
          'Feature Provisioning Orchestrator returned no authoritative orchestratorRunId; direct CFIPRE fallback is prohibited.';
      }
    } catch (err) {
      orchestratorFailureReason =
        err instanceof Error
          ? `Feature Provisioning Orchestrator submission failed: ${err.message}`
          : 'Feature Provisioning Orchestrator submission failed unexpectedly.';
    }

    if (orchestratorFailureReason || !orchestratorRunId) {
      const reason =
        orchestratorFailureReason ??
        'Feature Provisioning Orchestrator did not issue an authoritative run ID.';
      mutable.execution = {
        ...mutable.execution,
        orchestratorRunId: null,
        activated: false,
        lastUpdatedAt: new Date().toISOString()
      };
      mutable.lifecycleState = 'PROVISIONING_FAILED';
      mutable.updatedAt = new Date().toISOString();

      const diagnosis = await this.geminiClient.diagnoseFailure({
        failureCategory: 'execution_failed',
        failureReasons: [reason],
        selectedOption,
        alternativeOptions: session.evaluatedOptions,
        requirements: session.requirements
      });
      session.diagnostics.push(diagnosis);

      this.emitAudit(
        session,
        caller.userId,
        'PROVISIONING_OR_VERIFICATION_FAILED',
        `Orchestrator handoff failed closed: ${reason}. Direct CFIPRE fallback was blocked and school instance remains inactive.`,
        {
          contractId: contract.contractId,
          contractHash: contract.contractHash,
          diagnosisId: diagnosis.diagnosisId
        }
      );
      return session;
    }

    // Handle simulated or real execution failures strictly fail-closed (NEVER false activation!)
    if (submitInput?.simulateExecutionFailureReason) {
      const reason = submitInput.simulateExecutionFailureReason.trim();
      mutable.execution = {
        ...mutable.execution,
        orchestratorRunId,
        activated: false,
        lastUpdatedAt: new Date().toISOString()
      };
      mutable.lifecycleState = 'PROVISIONING_FAILED';
      mutable.updatedAt = new Date().toISOString();

      const diagnosis = await this.geminiClient.diagnoseFailure({
        failureCategory: 'execution_failed',
        failureReasons: [reason],
        selectedOption,
        alternativeOptions: session.evaluatedOptions,
        requirements: session.requirements
      });
      session.diagnostics.push(diagnosis);

      this.emitAudit(
        session,
        caller.userId,
        'PROVISIONING_OR_VERIFICATION_FAILED',
        `Provisioning execution failed: ${reason}. School instance remains inactive.`,
        { contractId: contract.contractId, diagnosisId: diagnosis.diagnosisId }
      );
      return session;
    }

    const evidenceBundle: CfipreActivationEvidenceBundle = submitInput?.evidenceBundle ?? {
      f0Provisioned: false,
      siratAuthVerified: false,
      schoolIsolationVerified: false,
      localMembershipsVerified: false,
      ownershipAssertionToken: '',
      proprietorActivationCompleted: false,
      principalAuthorityVerified: false,
      ictAuthorityVerified: false,
      databaseVerified: false,
      storageVerified: false,
      migrationsVerified: false,
      featureAcceptanceVerified: false,
      domainTlsVerified: false
    };

    try {
      const run = await this.cfipreEngine.submitProvisioningExecution(requestId, {
        contractVersion: contract.contractVersion,
        piamApprovalId: submitInput?.piamApprovalId ?? session.internalApproval.piamApprovalId ?? null,
        evidenceBundle
      });

      const activated = run.active === true && run.state === 'ACTIVE';
      mutable.execution = {
        ...mutable.execution,
        run,
        orchestratorRunId,
        activated,
        firstAdminOnboardingGuidance: activated
          ? [
              'Sign in to your isolated Curriculum Flow school instance via SIRAT F0 authentication.',
              'Verify your school academic calendar, terms, and class arms under School Administration.',
              'Invite teaching staff, bursar, and ICT personnel with school-local role assignments.'
            ]
          : [],
        lastUpdatedAt: new Date().toISOString()
      };

      if (activated) {
        mutable.lifecycleState = 'ACTIVATED';
        this.emitAudit(
          session,
          caller.userId,
          'PROVISIONING_VERIFIED_ACTIVATED',
          `Provisioning run ${run.runId} passed all verification gates and activated school instance '${session.schoolId}'.`,
          { runId: run.runId, contractHash: run.contractHash }
        );
      } else {
        mutable.lifecycleState = 'VERIFICATION_FAILED';
        const diagnosis = await this.geminiClient.diagnoseFailure({
          failureCategory: 'verification_failed',
          failureReasons: run.blockers.length > 0 ? run.blockers : ['Verification gates did not pass.'],
          selectedOption,
          alternativeOptions: session.evaluatedOptions,
          requirements: session.requirements
        });
        session.diagnostics.push(diagnosis);
        this.emitAudit(
          session,
          caller.userId,
          'PROVISIONING_OR_VERIFICATION_FAILED',
          `Provisioning run ${run.runId} failed verification gates; activation blocked.`,
          { runId: run.runId, blockers: run.blockers, diagnosisId: diagnosis.diagnosisId }
        );
      }

      mutable.updatedAt = new Date().toISOString();
      return session;
    } catch (err: unknown) {
      const msg =
        err instanceof CfipreProvisioningError || err instanceof Error
          ? err.message
          : 'Provisioning execution failed.';
      mutable.execution = {
        ...mutable.execution,
        orchestratorRunId,
        activated: false,
        lastUpdatedAt: new Date().toISOString()
      };
      mutable.lifecycleState = 'PROVISIONING_FAILED';
      mutable.updatedAt = new Date().toISOString();

      const diagnosis = await this.geminiClient.diagnoseFailure({
        failureCategory: 'execution_failed',
        failureReasons: [msg],
        selectedOption,
        alternativeOptions: session.evaluatedOptions,
        requirements: session.requirements
      });
      session.diagnostics.push(diagnosis);

      this.emitAudit(
        session,
        caller.userId,
        'PROVISIONING_OR_VERIFICATION_FAILED',
        `Provisioning execution error: ${msg}. School remains inactive.`,
        { error: msg, diagnosisId: diagnosis.diagnosisId }
      );
      return session;
    }
  }

  async diagnoseCurrentSession(
    sessionId: string,
    caller: CfipreAilCallerIdentity
  ): Promise<CfipreAilDiagnosticReport> {
    const session = this.assertSessionAccess(sessionId, caller);
    const selectedOption = session.evaluatedOptions.find(o => o.optionId === session.selectedOptionId) ?? null;

    let failureCategory: CfipreAilDiagnosticReport['failureCategory'] = 'execution_failed';
    const reasons: string[] = [];

    if (session.lifecycleState === 'AWAITING_INTERNAL_HUMAN_APPROVAL') {
      failureCategory = 'internal_approval_pending';
      reasons.push(
        session.internalApproval.reason ||
          'Standalone dedicated infrastructure is awaiting separate internal human/PIAM approval.'
      );
    } else if (session.lifecycleState === 'VERIFICATION_FAILED' && session.execution.run) {
      failureCategory = 'verification_failed';
      reasons.push(...session.execution.run.blockers);
    } else if (selectedOption && !selectedOption.available) {
      failureCategory = 'infrastructure_unavailable';
      if (selectedOption.availabilityReason) reasons.push(selectedOption.availabilityReason);
    } else if (selectedOption && !selectedOption.entitled) {
      failureCategory = 'entitlement_exceeded';
      reasons.push(...selectedOption.entitlementViolations);
    } else if (selectedOption && !selectedOption.readinessProvisionable) {
      failureCategory = 'cfipre_readiness_blocked';
      reasons.push(...selectedOption.readinessBlockers);
    } else if (selectedOption && !selectedOption.financialBreakdown.pricingAvailable) {
      failureCategory = 'pricing_unavailable';
      if (selectedOption.financialBreakdown.pricingUnavailableReason) {
        reasons.push(selectedOption.financialBreakdown.pricingUnavailableReason);
      }
    } else if (session.diagnostics.length > 0) {
      return session.diagnostics[session.diagnostics.length - 1];
    } else {
      throw new CfipreAilError(
        'DIAGNOSIS_UNAVAILABLE',
        'No provisioning blocker or failure is currently present on this session.',
        409
      );
    }

    const report = await this.geminiClient.diagnoseFailure({
      failureCategory,
      failureReasons: reasons,
      selectedOption,
      alternativeOptions: session.evaluatedOptions,
      requirements: session.requirements
    });
    session.diagnostics.push(report);
    (session as { updatedAt: string }).updatedAt = new Date().toISOString();

    this.emitAudit(session, caller.userId, 'FAILURE_DIAGNOSIS_GENERATED', report.plainLanguageSummary, {
      failureCategory,
      diagnosisId: report.diagnosisId
    });
    return report;
  }

  getProvisioningStatus(sessionId: string, caller: CfipreAilCallerIdentity) {
    const session = this.assertSessionAccess(sessionId, caller);
    return {
      sessionId: session.sessionId,
      tenantId: session.tenantId,
      schoolId: session.schoolId,
      lifecycleState: session.lifecycleState,
      customerApproval: session.customerApproval,
      commercialStages: session.commercialStages,
      commercialEntitlement: session.commercialEntitlement,
      internalApproval: session.internalApproval,
      activated: session.execution.activated,
      cfipreRequestId: session.execution.cfipreRequestId,
      contractId: session.execution.contract?.contractId ?? null,
      contractHash: session.execution.contract?.contractHash ?? null,
      orchestratorRunId: session.execution.orchestratorRunId,
      runState: session.execution.run?.state ?? null,
      steps: session.execution.run?.steps ?? [],
      blockers: session.execution.run?.blockers ?? [],
      firstAdminOnboardingGuidance: session.execution.firstAdminOnboardingGuidance,
      latestDiagnosis: session.diagnostics.length > 0 ? session.diagnostics[session.diagnostics.length - 1] : null,
      updatedAt: session.updatedAt
    };
  }
}
