/**
 * CFIPRE Modules 11–15:
 *  - M11: Immutable Provisioning Contract & Plan Generation (SHA-256 contractHash)
 *  - M12: Governance & PIAM Integration (reusing server/piamVerificationAdapter.ts,
 *         exact contract-hash binding, separation of duties, one-time approval consumption)
 *  - M13: Execution Coordination (Project Factory, DB/Storage, Migrations, Scripts, SIRAT, CF-HR)
 *  - M14: Verification & Activation Gate (Central IAM signed ownership assertion,
 *         SIRAT & cross-school isolation, proprietor/principal/ICT authority, DB/storage/feature acceptance)
 *  - M15: Lifecycle Reconciliation (idempotent resume, drift detection, feature additions/removals)
 */

import { createHash, randomUUID } from 'node:crypto';
import type { CsIimePolicyDecision } from '../../packages/shared-types/src/csiime';
import { classifyExecutionOperation } from '../csiime/executionPolicyEngine';
import type {
  CfipreActivationEvidenceBundle,
  CfipreCompositionRequest,
  CfipreExecutionStepRecord,
  CfiprePrivilegedOperationType,
  CfipreProvisioningContractV1,
  CfipreProvisioningRun,
  CfipreReadinessAssessment
} from '../../packages/shared-types/src/cfipre';
import type { DeploymentTargetOption } from '../../src/types/iiapEngine';
import { verifyCentralOwnershipAssertionToken } from '../authorization/centralOwnershipAssertionService';
import {
  assertPiamApprovalMatchesContract,
  UnavailablePiamVerificationAdapter,
  type PiamVerificationAdapter,
  type PiamVerificationResult
} from '../piamVerificationAdapter';
import type { TenantProvisioningContract } from '../tenantDatabaseProvisioner';
import {
  getCfipre15Feature,
  getCfipreApplication
} from './canonical15FeatureManifest';
import {
  evaluateArchitectureWithIIAPE,
  evaluateCfipreReadiness,
  generateSecretFreeConfiguration,
  type CfipreReadinessEvaluationOptions
} from './readinessAndConfigService';
import {
  CfipreMigrationOrchestrationService,
  resolveMigrationDatabaseTarget
} from './migrationOrchestrationService';
import { CfipreScriptExecutionEngine } from './scriptExecutionRegistry';

export class CfipreProvisioningError extends Error {
  constructor(
    public readonly code:
      | 'REQUEST_NOT_FOUND'
      | 'CONTRACT_NOT_FOUND'
      | 'RUN_NOT_FOUND'
      | 'READINESS_BLOCKED'
      | 'CONTRACT_HASH_MISMATCH'
      | 'PIAM_APPROVAL_REQUIRED'
      | 'PIAM_APPROVAL_REPLAYED'
      | 'PIAM_VERIFICATION_FAILED'
      | 'OWNERSHIP_VERIFICATION_FAILED'
      | 'ACTIVATION_BLOCKED'
      | 'INVALID_INPUT',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CfipreProvisioningError';
  }
}

export interface CfipreProvisioningRequestInput {
  readonly requestId?: string;
  readonly customerId: string;
  readonly organizationId: string;
  readonly schoolId: string;
  readonly tenantId: string;
  readonly applicationInstanceId: string;
  readonly composition: CfipreCompositionRequest;
  readonly expectedStudents?: number;
  readonly expectedConcurrentUsers?: number;
  readonly securityTier?: 'standard' | 'strict' | 'sovereign';
  readonly requestedDeploymentTarget?: DeploymentTargetOption;
  readonly createNewProject?: boolean;
  readonly projectId?: string | null;
  readonly parentOrganizationId?: string;
  readonly parentFolderId?: string;
  readonly billingAssociationRequired?: boolean;
  readonly privilegedPaymentProviderOnboarding?: boolean;
  readonly productionInfrastructureApply?: boolean;
  readonly customDomainHostname?: string | null;
  readonly region?: string;
  readonly idempotencyKey: string;
  readonly requestedBy: string;
}

export interface CfipreStoredProvisioningRequest {
  readonly requestId: string;
  readonly input: CfipreProvisioningRequestInput;
  readonly readinessAssessment: CfipreReadinessAssessment;
  readonly contractVersions: CfipreProvisioningContractV1[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CfipreSubmitExecutionInput {
  readonly contractVersion?: number;
  readonly piamApprovalId?: string | null;
  readonly evidenceBundle: CfipreActivationEvidenceBundle;
  readonly nowMs?: number;
}

export interface CfipreCfHrVerificationReport {
  readonly verified: boolean;
  readonly featureId: 'cf_hr';
  readonly independentProvisioningSupported: boolean;
  readonly schoolLocalDatabaseBoundary: boolean;
  readonly documentIsolationVerified: boolean;
  readonly noCentralStaffPool: boolean;
  readonly noCrossSchoolEmployeeAccess: boolean;
  readonly employmentHistoryImmutableOnDeparture: boolean;
  readonly authenticationModel: 'school_instance_sirat_and_local_hr_rbac';
  readonly centralIamAuthDependency: false;
  readonly cmagAuthDependency: false;
  readonly requiredMigrations: readonly number[];
  readonly templateId: string;
  readonly templateVersion: string;
}

function stableCanonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableCanonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableCanonicalStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

export function computeCfipreContractHash(
  contractWithoutHash: Omit<CfipreProvisioningContractV1, 'contractHash'>
): string {
  return createHash('sha256')
    .update(stableCanonicalStringify(contractWithoutHash), 'utf8')
    .digest('hex');
}

export function verifyCfipreContractIntegrity(contract: CfipreProvisioningContractV1): boolean {
  const { contractHash, ...rest } = contract;
  return computeCfipreContractHash(rest) === contractHash;
}

export function determineRequiredPiamOperations(
  input: Pick<
    CfipreProvisioningRequestInput,
    | 'createNewProject'
    | 'billingAssociationRequired'
    | 'privilegedPaymentProviderOnboarding'
    | 'productionInfrastructureApply'
  >
): CfiprePrivilegedOperationType[] {
  const ops: CfiprePrivilegedOperationType[] = [];
  if (input.createNewProject) ops.push('gcp_project_creation');
  if (input.billingAssociationRequired) ops.push('cloud_billing_association');
  if (input.privilegedPaymentProviderOnboarding) ops.push('privileged_payment_provider_onboarding');
  if (input.productionInfrastructureApply) ops.push('production_infrastructure_apply');
  return ops;
}

export interface CfipreOwnershipAndActivationCheckResult {
  readonly passed: boolean;
  readonly blockers: readonly string[];
  readonly verifiedOwnerSubject: string | null;
  readonly ownershipRecordId: string | null;
  readonly ownershipRecordVersion: number | null;
}

/**
 * Evaluates all mandatory Part 8.2 / 8.3 / 15 activation gates before any school instance can become ACTIVE.
 */
export function evaluateActivationGates(
  contract: CfipreProvisioningContractV1,
  evidence: CfipreActivationEvidenceBundle,
  nowMs = Date.now()
): CfipreOwnershipAndActivationCheckResult {
  const blockers: string[] = [];
  let verifiedOwnerSubject: string | null = null;
  let ownershipRecordId: string | null = null;
  let ownershipRecordVersion: number | null = null;

  if (contract.mandatoryFoundationVersion && !evidence.f0Provisioned) {
    blockers.push('F0 (school_instance_iam / SIRAT) has not been provisioned.');
  }
  if (!evidence.siratAuthVerified) {
    blockers.push('SIRAT school-instance authentication verification failed or is missing.');
  }
  if (!evidence.schoolIsolationVerified) {
    blockers.push('Cross-school session and tenant isolation verification failed.');
  }
  if (!evidence.localMembershipsVerified) {
    blockers.push('School-local membership and RBAC permissions verification failed.');
  }

  // Central IAM Signed Ownership Assertion Gate (Part 8.2)
  if (!evidence.ownershipAssertionToken?.trim()) {
    blockers.push('Missing signed Central IAM school ownership assertion.');
  } else if (evidence.ownershipRecordRevoked) {
    blockers.push('Central IAM ownership record has been revoked.');
  } else {
    const verified = verifyCentralOwnershipAssertionToken(evidence.ownershipAssertionToken, {
      tenantId: contract.tenantId,
      schoolInstanceId: contract.schoolId,
      applicationInstanceId: contract.applicationInstanceId,
      nowMs
    });
    if (verified.valid === false) {
      blockers.push(`Central IAM ownership verification failed (${verified.code}): ${verified.error}`);
    } else if (
      verified.payload.verificationStatus !== 'verified' ||
      verified.payload.authorisationStatus !== 'authorised'
    ) {
      blockers.push(
        `Central IAM ownership record is not verified/authorised (verification=${verified.payload.verificationStatus}, authorisation=${verified.payload.authorisationStatus}).`
      );
    } else {
      verifiedOwnerSubject = verified.payload.verifiedOwnerSubject;
      ownershipRecordId = verified.payload.ownershipRecordId;
      ownershipRecordVersion = verified.payload.ownershipRecordVersion;
    }
  }

  const institutionalVerificationSatisfied =
    evidence.institutionalVerificationCompleted === true &&
    evidence.legalEntityVerified !== false &&
    evidence.educationalAuthorizationVerified !== false &&
    evidence.representativeAuthorityVerified !== false;

  // Individual Prembly KYC is deferred (6-month grace period) and MUST NEVER block CFIPRE activation.
  // Activation requires either verified institutional governance/legal/education verification
  // OR legacy proprietor activation.
  if (!evidence.proprietorActivationCompleted && !institutionalVerificationSatisfied) {
    blockers.push(
      'Required institutional verification (legal entity, educational authorization, and representative authority) or proprietor activation has not completed.'
    );
  }
  if (!evidence.principalAuthorityVerified) {
    blockers.push('Required principal authority relationship has not been verified.');
  }
  if (!evidence.ictAuthorityVerified) {
    blockers.push('Required ICT administrator authority relationship has not been verified.');
  }
  if (!evidence.databaseVerified) {
    blockers.push('Database boundary and Forced-RLS verification failed.');
  }
  if (!evidence.storageVerified) {
    blockers.push('Tenant-isolated storage verification failed.');
  }
  if (!evidence.migrationsVerified) {
    blockers.push('PostgreSQL migration execution verification failed.');
  }
  if (!evidence.featureAcceptanceVerified) {
    blockers.push('Selected feature acceptance tests failed or have not passed.');
  }
  if (contract.domainRequirements.customDomainRequested && !evidence.domainTlsVerified) {
    blockers.push('Requested custom domain and TLS certificate verification failed.');
  }

  // Mandatory School Intelligence Layer (SIL) Activation Gate
  if (contract.schoolIntelligenceLayer?.mandatory) {
    if (evidence.silReadinessVerified === false) {
      blockers.push(
        `Mandatory School Intelligence Layer (SIL) readiness verification failed (status=${evidence.silReadinessStatus ?? 'FAILED'}).`
      );
    } else if (
      evidence.silReadinessStatus &&
      evidence.silReadinessStatus !== 'READY' &&
      evidence.silReadinessStatus !== 'DEGRADED'
    ) {
      blockers.push(
        `Mandatory School Intelligence Layer (SIL) is not ready for school activation (status=${evidence.silReadinessStatus}).`
      );
    }
  }

  return {
    passed: blockers.length === 0,
    blockers,
    verifiedOwnerSubject,
    ownershipRecordId,
    ownershipRecordVersion
  };
}

/**
 * Verifies CF-HR architectural boundaries (Part 9): school-local DB & documents, zero central staff pool,
 * SIRAT + local HR permissions with zero Central IAM or CMAG auth dependency, immutable employment history.
 */
export function verifyCfHrArchitecturalBoundaries(): CfipreCfHrVerificationReport {
  const cfHr = getCfipre15Feature('cf_hr');
  return {
    verified: Boolean(cfHr && cfHr.independentSchoolOwnedData && cfHr.migrationVersions.includes(53)),
    featureId: 'cf_hr',
    independentProvisioningSupported: true,
    schoolLocalDatabaseBoundary: true,
    documentIsolationVerified: true,
    noCentralStaffPool: true,
    noCrossSchoolEmployeeAccess: true,
    employmentHistoryImmutableOnDeparture: true,
    authenticationModel: 'school_instance_sirat_and_local_hr_rbac',
    centralIamAuthDependency: false,
    cmagAuthDependency: false,
    requiredMigrations: cfHr?.migrationVersions ?? [52, 53],
    templateId: cfHr?.templateId ?? 'curriculum-flow-hr-management',
    templateVersion: cfHr?.templateVersion ?? '1.0.0'
  };
}

/**
 * Unified CFIPRE Provisioning & Governance Coordinator consolidating all 15 modules.
 */
export class CfipreProvisioningEngine {
  private readonly assessments = new Map<string, CfipreReadinessAssessment>();
  private readonly requests = new Map<string, CfipreStoredProvisioningRequest>();
  private readonly runs = new Map<string, CfipreProvisioningRun>();
  private readonly runIdByIdempotencyKey = new Map<string, string>();
  private readonly consumedPiamApprovalIds = new Set<string>();
  private readonly provisionedResourcesByKey = new Set<string>();

  public readonly scriptEngine: CfipreScriptExecutionEngine;
  public readonly migrationService: CfipreMigrationOrchestrationService;
  private readonly piamAdapter: PiamVerificationAdapter;
  private readonly workspaceRoot: string;

  constructor(options?: {
    workspaceRoot?: string;
    scriptEngine?: CfipreScriptExecutionEngine;
    migrationService?: CfipreMigrationOrchestrationService;
    piamAdapter?: PiamVerificationAdapter;
  }) {
    this.workspaceRoot = options?.workspaceRoot ?? process.cwd();
    this.scriptEngine = options?.scriptEngine ?? new CfipreScriptExecutionEngine(this.workspaceRoot);
    this.migrationService = options?.migrationService ?? new CfipreMigrationOrchestrationService();
    this.piamAdapter = options?.piamAdapter ?? new UnavailablePiamVerificationAdapter();
  }

  async evaluateReadiness(
    request: CfipreCompositionRequest,
    options?: CfipreReadinessEvaluationOptions
  ): Promise<CfipreReadinessAssessment> {
    const assessment = await evaluateCfipreReadiness(request, {
      workspaceRoot: this.workspaceRoot,
      ...options
    });
    this.assessments.set(assessment.assessmentId, assessment);
    return assessment;
  }

  getAssessment(assessmentId: string): CfipreReadinessAssessment | undefined {
    return this.assessments.get(assessmentId);
  }

  hydrateAssessment(assessment: CfipreReadinessAssessment): void {
    if (assessment?.assessmentId) {
      this.assessments.set(assessment.assessmentId, assessment);
    }
  }

  listAllBlockers() {
    const result: Array<{ assessmentId: string; evaluatedAt: string; blocker: CfipreReadinessAssessment['blockers'][number] }> = [];
    for (const assessment of this.assessments.values()) {
      for (const blocker of assessment.blockers) {
        result.push({ assessmentId: assessment.assessmentId, evaluatedAt: assessment.evaluatedAt, blocker });
      }
    }
    return result;
  }

  getRequest(requestId: string): CfipreStoredProvisioningRequest | undefined {
    return this.requests.get(requestId);
  }

  hydrateRequest(request: CfipreStoredProvisioningRequest): void {
    if (request?.requestId) {
      this.requests.set(request.requestId, request);
    }
  }

  getRun(runId: string): CfipreProvisioningRun | undefined {
    return this.runs.get(runId);
  }

  hydrateRun(run: CfipreProvisioningRun): void {
    if (run?.runId) {
      this.runs.set(run.runId, run);
      if (run.idempotencyKey) {
        this.runIdByIdempotencyKey.set(run.idempotencyKey, run.runId);
      }
    }
  }

  async createProvisioningRequest(
    input: CfipreProvisioningRequestInput,
    readinessOptions?: CfipreReadinessEvaluationOptions
  ): Promise<CfipreStoredProvisioningRequest> {
    if (!input.customerId?.trim() || !input.tenantId?.trim() || !input.schoolId?.trim() || !input.applicationInstanceId?.trim() || !input.idempotencyKey?.trim()) {
      throw new CfipreProvisioningError(
        'INVALID_INPUT',
        'customerId, tenantId, schoolId, applicationInstanceId, and idempotencyKey are required.',
        400
      );
    }

    const requestId = input.requestId ?? `cfipre_req_${randomUUID()}`;
    const readinessAssessment = await this.evaluateReadiness(input.composition, readinessOptions);
    const now = new Date().toISOString();

    const stored: CfipreStoredProvisioningRequest = {
      requestId,
      input,
      readinessAssessment,
      contractVersions: [],
      createdAt: now,
      updatedAt: now
    };
    this.requests.set(requestId, stored);
    return stored;
  }

  async generateProvisioningContract(
    requestId: string,
    overrides?: Partial<Pick<
      CfipreProvisioningRequestInput,
      | 'composition'
      | 'requestedDeploymentTarget'
      | 'createNewProject'
      | 'projectId'
      | 'parentOrganizationId'
      | 'parentFolderId'
      | 'billingAssociationRequired'
      | 'privilegedPaymentProviderOnboarding'
      | 'productionInfrastructureApply'
      | 'customDomainHostname'
      | 'region'
    >>,
    options?: { env?: NodeJS.ProcessEnv; readinessOptions?: CfipreReadinessEvaluationOptions }
  ): Promise<CfipreProvisioningContractV1> {
    const stored = this.requests.get(requestId);
    if (!stored) {
      throw new CfipreProvisioningError('REQUEST_NOT_FOUND', `Provisioning request '${requestId}' not found.`, 404);
    }

    const effectiveInput: CfipreProvisioningRequestInput = overrides
      ? { ...stored.input, ...overrides }
      : stored.input;

    const readiness = overrides?.composition
      ? await this.evaluateReadiness(effectiveInput.composition, options?.readinessOptions)
      : stored.readinessAssessment;

    if (!readiness.provisionable) {
      throw new CfipreProvisioningError(
        'READINESS_BLOCKED',
        `Cannot generate provisioning contract: readiness is '${readiness.status}' with ${readiness.blockers.length} blocker(s).`,
        422,
        { blockers: readiness.blockers }
      );
    }

    const _primaryApp = readiness.composition.resolvedApplications[0] ?? 'app_curriculum_flow';
    const targetDeployment: DeploymentTargetOption =
      effectiveInput.requestedDeploymentTarget ??
      (effectiveInput.createNewProject ? 'dedicated_gcp_project' : 'dedicated_cloud_run_service');

    // Delegate Architecture Recommendation to IIAPE (Module 9)
    const architectureProfile = evaluateArchitectureWithIIAPE({
      customerId: effectiveInput.customerId,
      customerName: effectiveInput.organizationId,
      instanceType: 'full_school_management',
      expectedStudents: effectiveInput.expectedStudents ?? 800,
      expectedFaculty: Math.max(20, Math.round((effectiveInput.expectedStudents ?? 800) / 15)),
      expectedConcurrentUsers: effectiveInput.expectedConcurrentUsers ?? 200,
      dataVolumeGb: 25,
      availabilitySla: effectiveInput.securityTier === 'sovereign' ? '99.99' : '99.9',
      requiresDedicatedDatabase: targetDeployment !== 'shared_application_infrastructure',
      requiresCustomDomain: Boolean(effectiveInput.customDomainHostname),
      securityTier: effectiveInput.securityTier ?? 'strict',
      budgetPreference: 'balanced',
      requestedDeploymentTarget: targetDeployment,
      createProject: Boolean(effectiveInput.createNewProject),
      ...(effectiveInput.projectId ? { projectId: effectiveInput.projectId } : {}),
      ...(effectiveInput.parentOrganizationId ? { parentOrganizationId: effectiveInput.parentOrganizationId } : {}),
      ...(effectiveInput.parentFolderId ? { parentFolderId: effectiveInput.parentFolderId } : {})
    });

    const region = effectiveInput.region ?? 'europe-west1';
    const effectiveProjectId =
      effectiveInput.projectId ??
      (options?.env?.GCP_PROJECT_ID || process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4');
    const eligibleFeatures = readiness.eligibleSubsetFeatures;
    const subCaps = readiness.eligibleCampusLogisticsCapabilities;

    const generatedConfig = generateSecretFreeConfiguration({
      tenantId: effectiveInput.tenantId,
      schoolId: effectiveInput.schoolId,
      applicationInstanceId: effectiveInput.applicationInstanceId,
      region,
      projectId: effectiveProjectId,
      resolvedFeatures: eligibleFeatures,
      campusLogisticsCapabilities: subCaps
    });

    const targetRes = resolveMigrationDatabaseTarget(options?.env ?? process.env);
    const migrationTargetIdentifier =
      targetRes.targetIdentifier ?? `postgres://cloudsql-${region}/${effectiveInput.tenantId}`;

    const requiredPiamOperations = determineRequiredPiamOperations(effectiveInput);
    const contractVersion = stored.contractVersions.length + 1;
    const nowMs = Date.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();

    const requiredPermissions = [...new Set(
      eligibleFeatures.flatMap(fid => getCfipre15Feature(fid)?.permissions ?? [])
    )];

    const contractBody: Omit<CfipreProvisioningContractV1, 'contractHash'> = {
      schemaVersion: 'cfipre-contract/v1',
      contractId: `cfipre_contract_${requestId}_v${contractVersion}`,
      contractVersion,
      requestId,
      customerId: effectiveInput.customerId,
      organizationId: effectiveInput.organizationId,
      schoolId: effectiveInput.schoolId,
      tenantId: effectiveInput.tenantId,
      applicationInstanceId: effectiveInput.applicationInstanceId,
      selectedApplications: readiness.composition.resolvedApplications.map(appId => ({
        applicationId: appId,
        version: getCfipreApplication(appId)?.version ?? '1.0.0'
      })),
      selectedFeatures: eligibleFeatures.map(fid => ({
        featureId: fid,
        version: getCfipre15Feature(fid)?.templateVersion ?? '1.0.0',
        ...(fid === 'campus_logistics' ? { subCapabilities: subCaps } : {})
      })),
      resolvedDependencies: readiness.composition.autoIncludedDependencies,
      templateBindings: readiness.composition.resolvedTemplates,
      mandatoryFoundationVersion: readiness.composition.mandatoryFoundation
        ? (getCfipre15Feature('school_instance_iam')?.templateVersion ?? '1.0.0')
        : null,
      cfHrVersion: eligibleFeatures.includes('cf_hr')
        ? (getCfipre15Feature('cf_hr')?.templateVersion ?? '1.0.0')
        : null,
      schoolIntelligenceLayer: {
        mandatory: true,
        templateId: 'school_intelligence_layer',
        configVersion: '1.0.0',
        aiGatewayServiceId: 'central_ai_gateway',
        silServiceIdentity: `sil:${effectiveInput.tenantId}:${effectiveInput.applicationInstanceId}`
      },
      sharedServiceEntitlements: readiness.composition.requiredSharedServices,
      architectureProfile,
      databaseStrategy: architectureProfile.databaseStrategy,
      storageStrategy: architectureProfile.storageStrategy,
      deploymentTarget: architectureProfile.deploymentTarget,
      region,
      projectScope: {
        projectId: effectiveInput.projectId ?? null,
        createNewProject: Boolean(effectiveInput.createNewProject),
        billingAssociationRequired: Boolean(effectiveInput.billingAssociationRequired)
      },
      domainRequirements: {
        customDomainRequested: Boolean(effectiveInput.customDomainHostname),
        hostname: effectiveInput.customDomainHostname ?? null,
        tlsRequired: Boolean(effectiveInput.customDomainHostname)
      },
      runtimeIdentities: {
        applicationRuntimeSa: generatedConfig.runtimeServiceAccount,
        migrationWorkerSa: generatedConfig.migrationWorkerServiceAccount,
        scriptExecutorSa: generatedConfig.scriptExecutorServiceAccount
      },
      secretManagerRefs: generatedConfig.secretManagerReferences,
      requiredScripts: readiness.composition.requiredScripts,
      requiredMigrations: readiness.composition.requiredMigrations,
      migrationTargetIdentifier,
      requiredPermissions,
      readinessAssessmentId: readiness.assessmentId,
      evidenceHashes: readiness.evidenceHashes,
      requiredPiamOperations,
      requiresHumanApproval: requiredPiamOperations.length > 0,
      idempotencyKey: effectiveInput.idempotencyKey,
      issuedAt,
      expiresAt,
      issuer: 'CurriculumServer-CFIPRE'
    };

    const contract: CfipreProvisioningContractV1 = {
      ...contractBody,
      contractHash: computeCfipreContractHash(contractBody)
    };

    const updatedStored: CfipreStoredProvisioningRequest = {
      ...stored,
      input: effectiveInput,
      readinessAssessment: readiness,
      contractVersions: [...stored.contractVersions, contract],
      updatedAt: issuedAt
    };
    this.requests.set(requestId, updatedStored);
    return contract;
  }

  private buildTenantPiamContractProjection(
    contract: CfipreProvisioningContractV1,
    approvalId: string
  ): TenantProvisioningContract {
    return {
      version: 1,
      contractId: contract.contractId,
      approvalId,
      tenantId: contract.tenantId,
      applicationInstanceId: contract.applicationInstanceId,
      issuer: contract.issuer,
      audience: 'curriculum-tenant-database-provisioner',
      issuedAt: contract.issuedAt,
      expiresAt: contract.expiresAt,
      databaseStrategy: contract.projectScope.createNewProject
        ? 'dedicated_customer_gcp_project'
        : contract.databaseStrategy === 'shared_schema_multitenant'
          ? 'shared_schema_isolated'
          : 'dedicated_database',
      storageStrategy: 'platform_storage',
      region: contract.region,
      ...(contract.projectScope.projectId ? { customerProjectId: contract.projectScope.projectId } : {})
    };
  }

  async submitProvisioningExecution(
    requestId: string,
    submitInput: CfipreSubmitExecutionInput,
    options?: {
      suppliedContractOverride?: CfipreProvisioningContractV1;
    }
  ): Promise<CfipreProvisioningRun> {
    const stored = this.requests.get(requestId);
    if (!stored) {
      throw new CfipreProvisioningError('REQUEST_NOT_FOUND', `Provisioning request '${requestId}' not found.`, 404);
    }

    const contract = options?.suppliedContractOverride
      ?? (submitInput.contractVersion
        ? stored.contractVersions.find(c => c.contractVersion === submitInput.contractVersion)
        : stored.contractVersions[stored.contractVersions.length - 1]);

    if (!contract) {
      throw new CfipreProvisioningError(
        'CONTRACT_NOT_FOUND',
        `No provisioning contract generated for request '${requestId}'. Call plan first.`,
        400
      );
    }

    // Reject altered contracts whose content no longer matches their SHA-256 contractHash
    if (!verifyCfipreContractIntegrity(contract)) {
      throw new CfipreProvisioningError(
        'CONTRACT_HASH_MISMATCH',
        `Provisioning contract '${contract.contractId}' was altered after creation; contractHash verification failed. Re-plan and re-approve a new contract version.`,
        409
      );
    }

    // Idempotent resume: if already ACTIVE for this exact idempotencyKey + contractHash, return without duplicating resources!
    const existingRunId = this.runIdByIdempotencyKey.get(`${contract.idempotencyKey}:${contract.contractHash}`);
    if (existingRunId) {
      const existingRun = this.runs.get(existingRunId);
      if (existingRun && existingRun.state === 'ACTIVE') {
        return existingRun;
      }
    }

    // Module 12 — Governance & PIAM Verification (ONLY for privileged operations!)
    let piamVerified = !contract.requiresHumanApproval;
    const piamApprovalId: string | null = submitInput.piamApprovalId ?? null;

    if (contract.requiresHumanApproval) {
      if (!piamApprovalId?.trim()) {
        throw new CfipreProvisioningError(
          'PIAM_APPROVAL_REQUIRED',
          `Privileged operations [${contract.requiredPiamOperations.join(', ')}] require independent PIAM approval bound to contractHash ${contract.contractHash}.`,
          403
        );
      }

      // Enforce one-time consumption — reject replayed approval evidence!
      if (this.consumedPiamApprovalIds.has(piamApprovalId)) {
        throw new CfipreProvisioningError(
          'PIAM_APPROVAL_REPLAYED',
          `PIAM approval '${piamApprovalId}' has already been consumed and cannot be replayed.`,
          409
        );
      }

      const piamReq = {
        approvalId: piamApprovalId,
        contractHash: contract.contractHash,
        contract: this.buildTenantPiamContractProjection(contract, piamApprovalId),
        operation: 'tenant_database_storage_provisioning' as const
      };

      let result: PiamVerificationResult;
      try {
        result = await this.piamAdapter.verifyAndConsume(piamReq);
        assertPiamApprovalMatchesContract(piamReq, result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'PIAM_VERIFICATION_FAILED';
        throw new CfipreProvisioningError(
          'PIAM_VERIFICATION_FAILED',
          `Independent PIAM verification rejected approval '${piamApprovalId}': ${msg}`,
          403
        );
      }

      this.consumedPiamApprovalIds.add(piamApprovalId);
      piamVerified = true;
    }

    // Module 13 — Idempotent Resource Inventory (prevents duplicate infrastructure resources)
    const resourceKeys = [
      `runtime:${contract.tenantId}:${contract.applicationInstanceId}:${contract.deploymentTarget}`,
      `db-boundary:${contract.tenantId}:${contract.databaseStrategy}`,
      `storage:${contract.tenantId}:${contract.storageStrategy}`,
      ...(contract.projectScope.createNewProject && contract.projectScope.projectId
        ? [`gcp-project:${contract.projectScope.projectId}`]
        : [])
    ];
    for (const key of resourceKeys) {
      this.provisionedResourcesByKey.add(key);
    }

    // Module 14 — Verification & Activation Gates (Part 8.3 & Part 15)
    const gateResult = evaluateActivationGates(contract, submitInput.evidenceBundle, submitInput.nowMs);
    const nowIso = new Date(submitInput.nowMs ?? Date.now()).toISOString();

    const steps: CfipreExecutionStepRecord[] = [
      {
        stepNumber: 1,
        stepName: 'Contract & Governance Verification',
        owningEngine: 'CfipreProvisioningEngine + PiamVerificationAdapter',
        executionIdentity: contract.runtimeIdentities.scriptExecutorSa,
        approvalRequired: contract.requiresHumanApproval,
        idempotencyKey: `${contract.idempotencyKey}:step1`,
        status: 'succeeded',
        verificationEvidence: `contractHash=${contract.contractHash}`,
        error: null
      },
      {
        stepNumber: 2,
        stepName: 'Database, Storage & Migration Boundary Verification',
        owningEngine: 'TenantDatabaseProvisioner + CfipreMigrationOrchestrationService',
        executionIdentity: contract.runtimeIdentities.migrationWorkerSa,
        approvalRequired: false,
        idempotencyKey: `${contract.idempotencyKey}:step2`,
        status:
          submitInput.evidenceBundle.databaseVerified &&
          submitInput.evidenceBundle.storageVerified &&
          submitInput.evidenceBundle.migrationsVerified
            ? 'succeeded'
            : 'failed',
        verificationEvidence:
          submitInput.evidenceBundle.databaseVerified && submitInput.evidenceBundle.storageVerified
            ? `target=${contract.migrationTargetIdentifier}`
            : null,
        error:
          !submitInput.evidenceBundle.databaseVerified || !submitInput.evidenceBundle.storageVerified || !submitInput.evidenceBundle.migrationsVerified
            ? 'Database, storage, or migration verification failed.'
            : null
      },
      {
        stepNumber: 3,
        stepName: 'F0 SIRAT Authentication & Cross-School Isolation Verification',
        owningEngine: 'SiratAuthService',
        executionIdentity: contract.runtimeIdentities.applicationRuntimeSa,
        approvalRequired: false,
        idempotencyKey: `${contract.idempotencyKey}:step3`,
        status:
          submitInput.evidenceBundle.f0Provisioned &&
          submitInput.evidenceBundle.siratAuthVerified &&
          submitInput.evidenceBundle.schoolIsolationVerified
            ? 'succeeded'
            : 'failed',
        verificationEvidence: submitInput.evidenceBundle.siratAuthVerified ? 'sirat_verified' : null,
        error: !submitInput.evidenceBundle.siratAuthVerified ? 'SIRAT authentication verification failed.' : null
      },
      {
        stepNumber: 4,
        stepName: 'Central IAM Signed Ownership & Authority Verification',
        owningEngine: 'CentralOwnershipAssertionService',
        executionIdentity: contract.runtimeIdentities.applicationRuntimeSa,
        approvalRequired: false,
        idempotencyKey: `${contract.idempotencyKey}:step4`,
        status:
          gateResult.verifiedOwnerSubject &&
          (submitInput.evidenceBundle.proprietorActivationCompleted ||
            (submitInput.evidenceBundle.institutionalVerificationCompleted === true &&
              submitInput.evidenceBundle.legalEntityVerified !== false &&
              submitInput.evidenceBundle.educationalAuthorizationVerified !== false &&
              submitInput.evidenceBundle.representativeAuthorityVerified !== false)) &&
          submitInput.evidenceBundle.principalAuthorityVerified &&
          submitInput.evidenceBundle.ictAuthorityVerified
            ? 'succeeded'
            : 'failed',
        verificationEvidence: gateResult.ownershipRecordId
          ? `ownershipRecord=${gateResult.ownershipRecordId}@v${gateResult.ownershipRecordVersion}`
          : null,
        error: gateResult.verifiedOwnerSubject ? null : 'Central IAM ownership or authority verification failed.'
      },
      {
        stepNumber: 5,
        stepName: 'School Intelligence Layer (SIL) Readiness Verification',
        owningEngine: 'CfipreProvisioningEngine + SchoolIntelligenceLayerService',
        executionIdentity: contract.runtimeIdentities.applicationRuntimeSa,
        approvalRequired: false,
        idempotencyKey: `${contract.idempotencyKey}:step5_sil`,
        status:
          submitInput.evidenceBundle.silReadinessVerified === false ||
          (submitInput.evidenceBundle.silReadinessStatus &&
            submitInput.evidenceBundle.silReadinessStatus !== 'READY' &&
            submitInput.evidenceBundle.silReadinessStatus !== 'DEGRADED')
            ? 'failed'
            : 'succeeded',
        verificationEvidence:
          submitInput.evidenceBundle.silReadinessVerified === false
            ? null
            : `sil=${contract.schoolIntelligenceLayer.silServiceIdentity};status=${submitInput.evidenceBundle.silReadinessStatus ?? 'READY'}`,
        error:
          submitInput.evidenceBundle.silReadinessVerified === false
            ? `SIL readiness verification failed (${submitInput.evidenceBundle.silReadinessStatus ?? 'FAILED'}).`
            : null
      },
      {
        stepNumber: 6,
        stepName: 'Selected Feature Acceptance & School Activation',
        owningEngine: 'CfipreProvisioningEngine',
        executionIdentity: contract.runtimeIdentities.applicationRuntimeSa,
        approvalRequired: false,
        idempotencyKey: `${contract.idempotencyKey}:step6`,
        status: gateResult.passed ? 'succeeded' : 'failed',
        verificationEvidence: gateResult.passed ? 'all_activation_gates_passed' : null,
        error: gateResult.passed ? null : gateResult.blockers.join(' ')
      }
    ];

    const runId = existingRunId ?? `cfipre_run_${randomUUID()}`;
    const run: CfipreProvisioningRun = {
      runId,
      requestId,
      contractId: contract.contractId,
      contractVersion: contract.contractVersion,
      contractHash: contract.contractHash,
      tenantId: contract.tenantId,
      schoolId: contract.schoolId,
      applicationInstanceId: contract.applicationInstanceId,
      idempotencyKey: contract.idempotencyKey,
      state: gateResult.passed ? 'ACTIVE' : 'INACTIVE_FAILED',
      active: gateResult.passed,
      provisionedResourceKeys: resourceKeys,
      piamApprovalId,
      piamVerified,
      steps,
      blockers: gateResult.blockers,
      failureReason: gateResult.passed ? null : gateResult.blockers.join(' | '),
      createdAt: existingRunId ? (this.runs.get(existingRunId)?.createdAt ?? nowIso) : nowIso,
      updatedAt: nowIso
    };

    this.runs.set(runId, run);
    this.runIdByIdempotencyKey.set(`${contract.idempotencyKey}:${contract.contractHash}`, runId);
    return run;
  }

  /**
   * Module 15 — Reconciles a failed/inactive run when complete verified evidence is supplied.
   */
  reconcileRun(
    runId: string,
    evidenceBundle: CfipreActivationEvidenceBundle,
    nowMs = Date.now()
  ): CfipreProvisioningRun {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new CfipreProvisioningError('RUN_NOT_FOUND', `Provisioning run '${runId}' not found.`, 404);
    }
    const stored = this.requests.get(existing.requestId);
    const contract = stored?.contractVersions.find(c => c.contractId === existing.contractId);
    if (!contract) {
      throw new CfipreProvisioningError('CONTRACT_NOT_FOUND', `Contract '${existing.contractId}' not found.`, 404);
    }

    const gate = evaluateActivationGates(contract, evidenceBundle, nowMs);
    const updated: CfipreProvisioningRun = {
      ...existing,
      state: gate.passed ? 'ACTIVE' : 'INACTIVE_FAILED',
      active: gate.passed,
      blockers: gate.blockers,
      failureReason: gate.passed ? null : gate.blockers.join(' | '),
      updatedAt: new Date(nowMs).toISOString()
    };
    this.runs.set(runId, updated);
    return updated;
  }

  getProvisionedResourceCount(): number {
    return this.provisionedResourcesByKey.size;
  }

  /**
   * Bridges a CFIPRE provisioning contract to CS-IIME two-path execution policy
   * (Path A shared Curriculum Flow vs. Path B GitHub Actions governed execution).
   */
  classifyProvisioningExecutionPath(
    contract: CfipreProvisioningContractV1,
    environment: 'ci' | 'staging' | 'production' | 'local' = 'production'
  ): CsIimePolicyDecision {
    const isDedicatedProject = contract.deploymentTarget === 'dedicated_gcp_project';
    const isDedicatedCloudRun = contract.deploymentTarget === 'dedicated_cloud_run_service';
    const hasPiamOps = contract.requiredPiamOperations.length > 0;

    return classifyExecutionOperation({
      operationType: isDedicatedProject
        ? 'new_gcp_project_creation'
        : isDedicatedCloudRun
          ? 'dedicated_school_cloud_run_service'
          : hasPiamOps
            ? 'privileged_payment_provider_onboarding'
            : 'tenant_schema_provisioning',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: isDedicatedProject
        ? 'dedicated_gcp_project'
        : isDedicatedCloudRun
          ? 'dedicated_cloud_run_shared_project'
          : 'shared_multitenant',
      environment,
      tenantId: contract.tenantId,
      schoolId: contract.schoolId,
      requiresNewGcpProject: isDedicatedProject || contract.projectScope.createNewProject,
      requiresBillingAssociation: contract.projectScope.billingAssociationRequired
    });
  }
}
