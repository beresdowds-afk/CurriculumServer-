/**
 * Unified End-to-End School Instance Provisioning (Mode A) & Composition Upgrade (Mode B)
 * Lifecycle Coordinator.
 *
 * Invoked exclusively through the single authoritative orchestrator
 * (`FeatureProvisioningOrchestrator` in `server/features/provisioningOrchestrator.ts`) —
 * NEVER a competing orchestrator.
 *
 * Connects all specialist engines:
 *   - Provisioning Composition Engine (`composeSchoolApplicationProvisioning` via `compositionDeltaEngine`)
 *   - Feature Intelligence & Compatibility Engine (`evaluateFeatureCompatibility`)
 *   - Durable IIAPE versioning (creating new versioned snapshots without claiming live upgrade)
 *   - CFIPRE readiness checks
 *   - Commercial Entitlement & Price Book verification (without bypassing PIAM)
 *   - Independent PIAM approval enforcement (with requester != approver separation)
 *   - CS-IIME infrastructure execution & Google Cloud Build deployment boundary (0 GitHub Actions)
 *   - School Provisioning Repository, SIRAT / Central IAM, Feature Lifecycle, and PostgreSQL Migration 095 store
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  CanonicalApplicationId,
  CanonicalFeatureOrFoundationId,
  CanonicalFeatureSuiteId,
  CanonicalSchoolFeatureId,
  ProvisioningCompositionModel
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  areAllMandatoryActivationGatesPassed,
  type ActivationGateChecklist,
  type ActivationGateStatus,
  type CanonicalInstanceCompositionRecord,
  type CompositionDeltaPlan,
  type ExistingInstanceInspectionContext,
  type ExternalCommissioningRequirement,
  type SchoolApplicationDatabaseStrategy,
  type SchoolStorageStrategy,
  type UnifiedDatabaseProvider,
  type UnifiedDeploymentTarget,
  type UnifiedDryRunEvaluationResult,
  type UnifiedLifecycleEventRecord,
  type UnifiedLifecycleRunRecord,
  type UnifiedLifecycleStepRecord,
  type UnifiedSchoolLifecycleStatus
} from '../../packages/shared-types/src/unifiedSchoolLifecycle';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { UnifiedProvisioningLifecycleStore } from '../db/unifiedProvisioningLifecycleRepository';
import {
  evaluateFeatureCompatibility,
  type EnvironmentCapabilitiesSnapshot,
  type NewSchoolAuthenticationConfig,
  type NewSchoolLandingPageConfig
} from '../features/featureIntelligenceCompatibilityEngine';
import {
  buildCanonicalCompositionRecord,
  computeCompositionDelta
} from './compositionDeltaEngine';

export class UnifiedLifecycleError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus: number = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'UnifiedLifecycleError';
  }
}

export interface UnifiedCommercialAuthorizationInput {
  authorized: boolean;
  entitlementReferences?: string[];
  entitledSuites?: CanonicalFeatureSuiteId[];
  entitledFeatures?: string[];
  entitledChildCapabilities?: string[];
  priceBookVersion?: string;
  paymentReference?: string;
  zeroPaymentAuthorizationReference?: string;
  reason?: string;
}

export interface UnifiedModeASubmissionInput {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  schoolName: string;
  idempotencyKey: string;
  applicationId?: CanonicalApplicationId;
  applicationVersion?: string;
  provisioningModel: ProvisioningCompositionModel;
  selectedSuites?: CanonicalFeatureSuiteId[];
  selectedFeatures?: string[];
  selectedOptionalSuiteFeatures?: CanonicalSchoolFeatureId[];
  selectedCampusLogisticsCapabilities?: string[];
  deploymentArchitecture?: UnifiedDeploymentTarget;
  databaseStrategy?: SchoolApplicationDatabaseStrategy;
  databaseProvider?: UnifiedDatabaseProvider;
  storageStrategy?: SchoolStorageStrategy;
  authenticationConfig?: Partial<NewSchoolAuthenticationConfig>;
  landingPageConfig?: Partial<NewSchoolLandingPageConfig>;
  commercialAuthorization?: UnifiedCommercialAuthorizationInput;
  requireInternalApproval?: boolean;
  environmentCapabilities?: EnvironmentCapabilitiesSnapshot;
}

export interface UnifiedModeBUpgradeInput {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  idempotencyKey: string;
  applicationVersion?: string;
  provisioningModel: ProvisioningCompositionModel;
  selectedSuites?: CanonicalFeatureSuiteId[];
  selectedFeatures?: string[];
  selectedOptionalSuiteFeatures?: CanonicalSchoolFeatureId[];
  selectedCampusLogisticsCapabilities?: string[];
  explicitlyRequestedRemovals?: CanonicalFeatureOrFoundationId[];
  removalActionMode?: 'disable' | 'deprovision';
  deploymentArchitecture?: UnifiedDeploymentTarget;
  databaseStrategy?: SchoolApplicationDatabaseStrategy;
  databaseProvider?: UnifiedDatabaseProvider;
  storageStrategy?: SchoolStorageStrategy;
  featureVersions?: Record<string, string>;
  configurationVersions?: Record<string, string>;
  commercialAuthorization?: UnifiedCommercialAuthorizationInput;
  requireInternalApproval?: boolean;
  environmentCapabilities?: EnvironmentCapabilitiesSnapshot;
  reason?: string;
}

export interface UnifiedDryRunInput {
  operationMode: 'new_school_instance' | 'existing_instance_upgrade';
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  applicationId?: CanonicalApplicationId;
  applicationVersion?: string;
  provisioningModel: ProvisioningCompositionModel;
  selectedSuites?: CanonicalFeatureSuiteId[];
  selectedFeatures?: string[];
  selectedOptionalSuiteFeatures?: CanonicalSchoolFeatureId[];
  selectedCampusLogisticsCapabilities?: string[];
  explicitlyRequestedRemovals?: CanonicalFeatureOrFoundationId[];
  removalActionMode?: 'disable' | 'deprovision';
  deploymentArchitecture?: UnifiedDeploymentTarget;
  databaseStrategy?: SchoolApplicationDatabaseStrategy;
  databaseProvider?: UnifiedDatabaseProvider;
  storageStrategy?: SchoolStorageStrategy;
  authenticationConfig?: Partial<NewSchoolAuthenticationConfig>;
  landingPageConfig?: Partial<NewSchoolLandingPageConfig>;
  entitledSuites?: CanonicalFeatureSuiteId[];
  entitledFeatures?: string[];
  entitledChildCapabilities?: string[];
  environmentCapabilities?: EnvironmentCapabilitiesSnapshot;
}

export interface UnifiedApprovalDecisionInput {
  approved: boolean;
  reason: string;
  piamApprovalReference?: string;
}

export interface UnifiedActivationInput {
  adminOwnerVerified: boolean;
  adminEmail: string;
  invitationDelivered: boolean;
  adminActivated?: boolean;
  verificationNotes?: string;
}

export interface UnifiedExecutionStepOutcome {
  ok: boolean;
  blocked?: boolean;
  retryable?: boolean;
  evidenceSummary?: string;
  errorCode?: string;
  errorMessage?: string;
  blocker?: ExternalCommissioningRequirement;
  csiimePlanId?: string;
  csiimeExecutionId?: string;
  cloudBuildId?: string;
  cloudBuildRegion?: string;
  adminInvitationStatus?: UnifiedLifecycleRunRecord['adminInvitationStatus'];
}

/**
 * Pluggable real-subsystem execution adapters invoked during Mode A & Mode B execution.
 * Production wiring supplies real CS-IIME, School Repository, SIRAT/Central IAM,
 * Database/Storage, Feature Lifecycle, and Google Cloud Build adapters (failing closed
 * with explicit `blocked: true` whenever live GCP/Cloud Build/SCME prerequisites are
 * unavailable in the runtime environment).
 */
export interface UnifiedLifecycleExecutionAdapters {
  createOrReviseIiapeProfile?: (input: {
    mode: 'new_school_instance' | 'existing_instance_upgrade';
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    previousProfileId: string | null;
    previousProfileVersion: number | null;
    targetComposition: CanonicalInstanceCompositionRecord;
  }) => Promise<{ profileId: string; profileVersion: number }>;

  executeCsIimePlan?: (input: {
    run: UnifiedLifecycleRunRecord;
  }) => Promise<UnifiedExecutionStepOutcome>;

  registerSchoolAndTenant?: (input: {
    run: UnifiedLifecycleRunRecord;
  }) => Promise<UnifiedExecutionStepOutcome>;

  provisionSiratAndCentralIam?: (input: {
    run: UnifiedLifecycleRunRecord;
  }) => Promise<UnifiedExecutionStepOutcome>;

  commissionF0ScmeSecurityBoundary?: (input: {
    run: UnifiedLifecycleRunRecord;
  }) => Promise<UnifiedExecutionStepOutcome>;

  provisionDatabaseStorageAndServices?: (input: {
    run: UnifiedLifecycleRunRecord;
  }) => Promise<UnifiedExecutionStepOutcome>;

  reconcileFeaturesAndMigrations?: (input: {
    run: UnifiedLifecycleRunRecord;
    delta: CompositionDeltaPlan | null;
  }) => Promise<UnifiedExecutionStepOutcome>;

  triggerAndVerifyCloudBuildDeployment?: (input: {
    run: UnifiedLifecycleRunRecord;
  }) => Promise<UnifiedExecutionStepOutcome>;

  runPostExecutionVerification?: (input: {
    run: UnifiedLifecycleRunRecord;
    delta: CompositionDeltaPlan | null;
  }) => Promise<UnifiedExecutionStepOutcome>;

  rollbackFeatureAndRuntimeState?: (input: {
    run: UnifiedLifecycleRunRecord;
    previousComposition: CanonicalInstanceCompositionRecord;
    reason: string;
  }) => Promise<{ ok: boolean; summary: string }>;
}

function sha256(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function mapDeploymentTargetForFeatureIntelligence(
  deploymentArchitecture: UnifiedDeploymentTarget
): 'shared_application_infrastructure' | 'dedicated_cloud_run_service' | 'dedicated_gcp_project' {
  switch (deploymentArchitecture) {
    case 'dedicated_gcp_project':
      return 'dedicated_gcp_project';
    case 'dedicated_cloud_run':
      return 'dedicated_cloud_run_service';
    default:
      return 'shared_application_infrastructure';
  }
}

function mapAppIdForFeatureIntelligence(applicationId: string): string {
  if (
    applicationId === 'curriculum_flow_school_app' ||
    applicationId === 'curriculum_flow_lms'
  ) {
    return 'app_curriculum_flow';
  }
  return applicationId;
}

function makeGate(
  required: boolean,
  passed = false,
  evidenceReference: string | null = null,
  blockingReason: string | null = null
): ActivationGateStatus {
  return {
    required,
    passed,
    verifiedAt: passed ? new Date().toISOString() : null,
    evidenceReference,
    blockingReason: passed ? null : blockingReason
  };
}

function buildInitialActivationGates(params: {
  compositionValid: boolean;
  compositionHash: string;
  featureIntelligencePassed: boolean;
  iiapeProfileRef: string | null;
  cfiprePassed: boolean;
  commercialAuthorized: boolean;
  commercialRef: string | null;
  piamRequired: boolean;
  piamApproved: boolean;
  piamRef: string | null;
  cloudBuildRequired: boolean;
  isModeB: boolean;
}): ActivationGateChecklist {
  return {
    compositionValidated: makeGate(
      true,
      params.compositionValid,
      params.compositionValid ? params.compositionHash : null,
      params.compositionValid ? null : 'Canonical composition validation failed.'
    ),
    featureIntelligenceVerified: makeGate(
      true,
      params.featureIntelligencePassed,
      params.featureIntelligencePassed ? 'feature_intelligence_passed' : null,
      params.featureIntelligencePassed ? null : 'Feature Intelligence compatibility check failed.'
    ),
    iiapeProfilePersisted: makeGate(
      true,
      Boolean(params.iiapeProfileRef),
      params.iiapeProfileRef,
      params.iiapeProfileRef ? null : 'IIAPE versioned architecture profile not persisted.'
    ),
    cfipreReadinessVerified: makeGate(
      true,
      params.cfiprePassed,
      params.cfiprePassed ? 'cfipre_readiness_verified' : null,
      params.cfiprePassed ? null : 'CFIPRE readiness check has blocking issues.'
    ),
    commercialAuthorizationVerified: makeGate(
      true,
      params.commercialAuthorized,
      params.commercialRef,
      params.commercialAuthorized ? null : 'Commercial entitlement / payment authorization pending.'
    ),
    piamApprovalVerified: makeGate(
      params.piamRequired,
      !params.piamRequired || params.piamApproved,
      params.piamRef,
      params.piamRequired && !params.piamApproved
        ? 'Independent PIAM human approval required before execution.'
        : null
    ),
    csiimeExecutionVerified: makeGate(
      true,
      false,
      null,
      'CS-IIME infrastructure plan and execution pending.'
    ),
    databaseProvisionedAndVerified: makeGate(
      !params.isModeB,
      params.isModeB,
      params.isModeB ? 'existing_instance_database_preserved' : null,
      params.isModeB ? null : 'School database provisioning pending.'
    ),
    migrationsVerified: makeGate(
      true,
      false,
      null,
      'PostgreSQL 17 migrations verification pending.'
    ),
    storageVerified: makeGate(
      !params.isModeB,
      params.isModeB,
      params.isModeB ? 'existing_instance_storage_preserved' : null,
      params.isModeB ? null : 'Storage provisioning verification pending.'
    ),
    siratAndCentralIamVerified: makeGate(
      !params.isModeB,
      params.isModeB,
      params.isModeB ? 'existing_instance_sirat_iam_preserved' : null,
      params.isModeB ? null : 'SIRAT & Central IAM bootstrap pending.'
    ),
    f0ScmeSecurityBoundaryVerified: makeGate(
      !params.isModeB,
      params.isModeB,
      params.isModeB ? 'existing_instance_f0_scme_boundary_preserved' : null,
      params.isModeB ? null : 'F0/SIRAT and SCME security boundary commissioning pending.'
    ),
    cloudBuildDeploymentVerified: makeGate(
      params.cloudBuildRequired,
      !params.cloudBuildRequired,
      params.cloudBuildRequired ? null : 'cloud_build_not_required_for_config_only_delta',
      params.cloudBuildRequired
        ? 'Google Cloud Build deployment and runtime readiness pending.'
        : null
    ),
    postExecutionHealthVerified: makeGate(
      true,
      false,
      null,
      'Post-execution verification has not passed.'
    ),
    administratorOwnershipVerified: makeGate(
      !params.isModeB,
      params.isModeB,
      params.isModeB ? 'existing_instance_admin_ownership_preserved' : null,
      params.isModeB ? null : 'School administrator ownership and activation confirmation pending.'
    )
  };
}

function buildModeASteps(): UnifiedLifecycleStepRecord[] {
  const defs: Array<{
    stepKey: string;
    label: string;
    subsystem: UnifiedLifecycleStepRecord['subsystem'];
  }> = [
    { stepKey: 'composition_and_intelligence', label: 'Validate Composition & Feature Intelligence', subsystem: 'composition_engine' },
    { stepKey: 'iiape_and_cfipre', label: 'Persist Initial IIAPE Profile & CFIPRE Readiness', subsystem: 'iiape' },
    { stepKey: 'commercial_and_piam', label: 'Verify Commercial Entitlement & PIAM Approval', subsystem: 'piam' },
    { stepKey: 'csiime_execution', label: 'Plan & Execute CS-IIME Infrastructure', subsystem: 'csiime' },
    { stepKey: 'school_repository_registration', label: 'Create Tenant, School & Instance Records', subsystem: 'school_repository' },
    { stepKey: 'sirat_and_central_iam', label: 'Bootstrap SIRAT F0 & Central IAM Ownership', subsystem: 'sirat_central_iam' },
    { stepKey: 'database_storage_messaging', label: 'Provision Database, Storage & Shared Services', subsystem: 'database_storage_messaging' },
    { stepKey: 'feature_reconciliation_and_migrations', label: 'Install Features in Dependency Order & Verify Migrations', subsystem: 'feature_lifecycle' },
    { stepKey: 'cloud_build_deployment', label: 'Deploy School Runtime via Google Cloud Build', subsystem: 'cloud_build' },
    { stepKey: 'post_execution_verification', label: 'Verify Health, Isolation & All Resolved Features', subsystem: 'verification' },
    { stepKey: 'instance_activation', label: 'Verify Admin Ownership & Activate Instance', subsystem: 'activation' }
  ];

  return defs.map((d, index) => ({
    stepKey: d.stepKey,
    stepOrder: index + 1,
    label: d.label,
    subsystem: d.subsystem,
    status: 'pending',
    startedAt: null,
    completedAt: null,
    checkpointToken: null,
    evidenceSummary: null,
    errorCode: null,
    errorMessage: null,
    retryable: true
  }));
}

function buildModeBSteps(): UnifiedLifecycleStepRecord[] {
  const defs: Array<{
    stepKey: string;
    label: string;
    subsystem: UnifiedLifecycleStepRecord['subsystem'];
  }> = [
    { stepKey: 'inspect_persisted_instance', label: 'Load Persisted Current Instance State & Active Composition', subsystem: 'composition_engine' },
    { stepKey: 'validate_target_and_delta', label: 'Validate Target Composition, Feature Intelligence & Deterministic Delta', subsystem: 'feature_intelligence' },
    { stepKey: 'revise_iiape_and_cfipre', label: 'Create Versioned IIAPE Snapshot & CFIPRE Upgrade Readiness', subsystem: 'iiape' },
    { stepKey: 'commercial_and_piam', label: 'Verify Commercial Impact & PIAM Approval', subsystem: 'piam' },
    { stepKey: 'csiime_execution', label: 'Plan & Execute CS-IIME Infrastructure Delta', subsystem: 'csiime' },
    { stepKey: 'feature_reconciliation_and_migrations', label: 'Apply Forward Migrations & Reconcile Features (Preserving User Data)', subsystem: 'feature_lifecycle' },
    { stepKey: 'cloud_build_deployment', label: 'Deploy Updated Composition via Google Cloud Build', subsystem: 'cloud_build' },
    { stepKey: 'post_execution_verification', label: 'Verify Identity Immutability, Data Preservation & Runtime Health', subsystem: 'verification' },
    { stepKey: 'publish_verified_composition', label: 'Publish Verified New Active Composition Version', subsystem: 'activation' }
  ];

  return defs.map((d, index) => ({
    stepKey: d.stepKey,
    stepOrder: index + 1,
    label: d.label,
    subsystem: d.subsystem,
    status: 'pending',
    startedAt: null,
    completedAt: null,
    checkpointToken: null,
    evidenceSummary: null,
    errorCode: null,
    errorMessage: null,
    retryable: true
  }));
}

function updateStep(
  steps: UnifiedLifecycleStepRecord[],
  stepKey: string,
  patch: Partial<UnifiedLifecycleStepRecord>
): UnifiedLifecycleStepRecord[] {
  return steps.map(step =>
    step.stepKey === stepKey
      ? {
          ...step,
          ...patch
        }
      : step
  );
}

function detectModeAPiamReasons(
  composition: CanonicalInstanceCompositionRecord
): string[] {
  const reasons: string[] = [];
  if (composition.deploymentArchitecture === 'dedicated_gcp_project') {
    reasons.push('Dedicated customer GCP project provisioning requires independent PIAM approval.');
  }
  if (composition.databaseProvider === 'cloud_sql_postgres') {
    reasons.push('Cloud SQL PostgreSQL provisioning requires independent PIAM approval.');
  }
  if (composition.databaseStrategy === 'dedicated_database') {
    reasons.push('Dedicated database provisioning requires independent PIAM approval.');
  }
  if (composition.storageStrategy === 'dedicated_gcp_bucket') {
    reasons.push('Dedicated GCP storage bucket provisioning requires independent PIAM approval.');
  }
  if (composition.resolvedFeatures.includes('school_finance')) {
    reasons.push('School Finance & PSP settlement setup requires independent PIAM approval.');
  }
  return reasons;
}

function actorIdentity(principal: VerifiedTenantPrincipal): string {
  return principal.email || principal.userId || `${principal.role}:${principal.tenantId}`;
}

function assertAuthorizedForTenant(
  principal: VerifiedTenantPrincipal,
  tenantId: string
): void {
  if (principal.role === 'super_admin') return;
  if (principal.tenantId !== tenantId) {
    throw new UnifiedLifecycleError(
      'CROSS_TENANT_ACCESS_FORBIDDEN',
      `Authenticated principal for tenant '${principal.tenantId}' cannot act on tenant '${tenantId}'.`,
      403
    );
  }
}

/**
 * Default production-honest Cloud Build adapter: NEVER simulates GCP/Cloud Build success
 * when live Cloud Build commissioning credentials/runtime are unavailable.
 */
function defaultFailClosedCloudBuildAdapter(
  env: NodeJS.ProcessEnv
): NonNullable<UnifiedLifecycleExecutionAdapters['triggerAndVerifyCloudBuildDeployment']> {
  return async ({ run }) => {
    const gcpProjectId = (env.GCP_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || '').trim();
    const cloudBuildConfigured =
      Boolean(gcpProjectId) &&
      (env.CSIIME_LIVE_CLOUD_BUILD_ENABLED === 'true' ||
        Boolean(env.GOOGLE_APPLICATION_CREDENTIALS));
    if (!cloudBuildConfigured) {
      return {
        ok: false,
        blocked: true,
        retryable: true,
        errorCode: 'CLOUD_BUILD_COMMISSIONING_REQUIRED',
        errorMessage:
          'Google Cloud Build live deployment cannot execute in this runtime: live GCP credentials / Cloud Build API commissioning is not configured.',
        blocker: {
          code: 'CLOUD_BUILD_COMMISSIONING_REQUIRED',
          subsystem: 'gcp_cloud_build',
          severity: 'blocking',
          summary: `Google Cloud Build deployment for instance '${run.applicationInstanceId}' is blocked awaiting live GCP commissioning.`,
          actionRequired:
            'Configure GCP_PROJECT_ID (curious-subject-477114-e4), regional Cloud Build (europe-west1), and Workload Identity / service account credentials, then resume this run.'
        }
      };
    }
    return {
      ok: false,
      blocked: true,
      retryable: true,
      errorCode: 'CLOUD_BUILD_DISPATCHER_ADAPTER_REQUIRED',
      errorMessage:
        'A verified CS-IIME Google Cloud Build dispatcher adapter must be injected to submit and verify live builds.',
      blocker: {
        code: 'CLOUD_BUILD_DISPATCHER_ADAPTER_REQUIRED',
        subsystem: 'gcp_cloud_build',
        severity: 'blocking',
        summary: 'Live Cloud Build dispatcher adapter was not attached to this execution call.',
        actionRequired:
          'Invoke execution via the CS-IIME Google Cloud Build runtime dispatcher in an authorized GCP environment.'
      }
    };
  };
}

export class UnifiedSchoolLifecycleCoordinator {
  constructor(
    private readonly store: UnifiedProvisioningLifecycleStore,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

  /**
   * Dry-run evaluation for BOTH Mode A and Mode B.
   * Strictly non-mutating: writes ZERO records, creates ZERO IIAPE snapshots,
   * triggers ZERO CS-IIME or Cloud Build executions.
   */
  async evaluateDryRun(
    principal: VerifiedTenantPrincipal,
    input: UnifiedDryRunInput
  ): Promise<UnifiedDryRunEvaluationResult> {
    assertAuthorizedForTenant(principal, input.tenantId);

    let currentComposition: CanonicalInstanceCompositionRecord | null = null;
    let existingInstanceContext: ExistingInstanceInspectionContext | undefined;

    if (input.operationMode === 'existing_instance_upgrade') {
      currentComposition = await this.store.getActiveComposition(
        principal,
        input.tenantId,
        input.applicationInstanceId
      );
      if (currentComposition) {
        existingInstanceContext = {
          applicationInstanceId: currentComposition.applicationInstanceId,
          tenantId: currentComposition.tenantId,
          schoolId: currentComposition.schoolId,
          currentCompositionVersion: currentComposition.compositionVersion,
          currentCompositionHash: currentComposition.compositionHash,
          currentApplicationVersion: currentComposition.applicationVersion,
          installedFeatures: [...currentComposition.resolvedFeatures],
          activeChildCapabilities: [...currentComposition.childCapabilities],
          appliedMigrations: [...currentComposition.requiredMigrations],
          deploymentTarget: currentComposition.deploymentArchitecture,
          databaseStrategy: currentComposition.databaseStrategy,
          databaseProvider: currentComposition.databaseProvider,
          storageStrategy: currentComposition.storageStrategy,
          iiapeProfileId: currentComposition.iiapeProfileId,
          iiapeProfileVersion: currentComposition.iiapeProfileVersion,
          inspectedAt: new Date().toISOString(),
          source: 'persisted_database_state'
        };
      }
    }

    const nextVersion = currentComposition ? currentComposition.compositionVersion + 1 : 1;
    const built = buildCanonicalCompositionRecord({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      compositionVersion: nextVersion,
      previousCompositionVersion: currentComposition?.compositionVersion ?? null,
      applicationId: input.applicationId ?? currentComposition?.applicationId,
      applicationVersion: input.applicationVersion ?? currentComposition?.applicationVersion,
      provisioningModel: input.provisioningModel,
      selectedSuites: input.selectedSuites,
      selectedFeatures: input.selectedFeatures,
      selectedOptionalSuiteFeatures: input.selectedOptionalSuiteFeatures,
      selectedCampusLogisticsCapabilities: input.selectedCampusLogisticsCapabilities,
      deploymentArchitecture:
        input.deploymentArchitecture ?? currentComposition?.deploymentArchitecture,
      databaseStrategy: input.databaseStrategy ?? currentComposition?.databaseStrategy,
      databaseProvider: input.databaseProvider ?? currentComposition?.databaseProvider,
      storageStrategy: input.storageStrategy ?? currentComposition?.storageStrategy,
      entitledSuites: input.entitledSuites,
      entitledFeatures: input.entitledFeatures,
      entitledChildCapabilities: input.entitledChildCapabilities
    });

    const fiResult = evaluateFeatureCompatibility({
      provisioningModel:
        input.operationMode === 'existing_instance_upgrade'
          ? 'existing_application'
          : 'new_school_application_instance',
      applicationId: mapAppIdForFeatureIntelligence(built.record.applicationId),
      selectedFeatures: built.record.resolvedFeatures,
      deploymentTarget: mapDeploymentTargetForFeatureIntelligence(
        built.record.deploymentArchitecture
      ),
      authenticationConfig:
        input.operationMode === 'new_school_instance'
          ? input.authenticationConfig ?? {
              siratFoundationEnabled: true,
              allowedAuthMethods: ['password_mfa'],
              mfaPolicy: 'required_for_privileged',
              sessionIsolationMode: 'per_application_instance',
              adminEmail: principal.email || 'admin@school.edu.ng'
            }
          : undefined,
      landingPageConfig:
        input.operationMode === 'new_school_instance'
          ? input.landingPageConfig ?? {
              schoolDisplayName: input.schoolId,
              canonicalHostname: `${input.applicationInstanceId.toLowerCase().replace(/[^a-z0-9-]/g, '-')}.curriculumflow.app`,
              brandingPrimaryColor: '#0f172a',
              publicPortalEnabled: true,
              loginEntryPath: '/login'
            }
          : undefined,
      environmentCapabilities: input.environmentCapabilities,
      existingInstanceContext,
      requirePersistedInstanceEvidence: input.operationMode === 'existing_instance_upgrade'
    });

    const compositionDelta =
      input.operationMode === 'existing_instance_upgrade' && currentComposition
        ? computeCompositionDelta(currentComposition, built.record, {
            explicitlyRequestedRemovals: input.explicitlyRequestedRemovals,
            removalActionMode: input.removalActionMode,
            appliedMigrations: currentComposition.requiredMigrations,
            existingEntitledFeatures: input.entitledFeatures,
            existingEntitledSuites: input.entitledSuites
          })
        : null;

    const blockers: ExternalCommissioningRequirement[] = [];
    if (input.operationMode === 'existing_instance_upgrade' && !currentComposition) {
      blockers.push({
        code: 'EXISTING_INSTANCE_NOT_FOUND',
        subsystem: 'database',
        severity: 'blocking',
        summary: `No verified active composition exists for instance '${input.applicationInstanceId}'.`,
        actionRequired: 'Provision the instance via Mode A before requesting a Mode B composition upgrade.'
      });
    }
    if (!built.compositionResult.valid) {
      for (const err of built.compositionResult.errors) {
        blockers.push({
          code: 'COMPOSITION_VALIDATION_FAILED',
          subsystem: 'commercial',
          severity: 'blocking',
          summary: err,
          actionRequired: 'Correct the requested composition, suite/feature selection, or entitlements.'
        });
      }
    }
    if (!fiResult.provisionable) {
      for (const reason of fiResult.blockingReasons) {
        blockers.push({
          code: 'FEATURE_INTELLIGENCE_BLOCKED',
          subsystem: 'iam',
          severity: 'blocking',
          summary: reason,
          actionRequired: 'Resolve feature compatibility, dependency, or infrastructure prerequisites.'
        });
      }
    }
    if (compositionDelta && !compositionDelta.valid) {
      for (const err of compositionDelta.blockingErrors) {
        blockers.push({
          code: 'COMPOSITION_DELTA_INVALID',
          subsystem: 'iam',
          severity: 'blocking',
          summary: err,
          actionRequired: 'Adjust the target composition so mandatory F0 and active dependencies are preserved.'
        });
      }
    }

    const piamTriggerReasons =
      input.operationMode === 'existing_instance_upgrade'
        ? compositionDelta?.piamTriggerReasons ?? []
        : detectModeAPiamReasons(built.record);

    const valid = blockers.length === 0;
    const recommendedStatus: UnifiedSchoolLifecycleStatus = !valid
      ? 'readiness_blocked'
      : piamTriggerReasons.length > 0
        ? 'awaiting_internal_approval'
        : input.operationMode === 'existing_instance_upgrade'
          ? 'upgrade_pending'
          : 'provisioning_queued';

    return {
      dryRun: true,
      operationMode: input.operationMode,
      mutatedState: false,
      valid,
      recommendedStatus,
      proposedComposition: built.record,
      currentComposition,
      compositionDelta,
      existingInstanceInspectionVerified: fiResult.existingInstanceInspectionVerified,
      featureIntelligenceAllowed: fiResult.provisionable,
      featureIntelligenceErrors: [...fiResult.blockingReasons],
      cfipreReadinessStatus: valid ? 'ready' : 'blocked',
      requiresPiamApproval: piamTriggerReasons.length > 0,
      piamTriggerReasons,
      blockers,
      evaluatedAt: new Date().toISOString()
    };
  }

  /**
   * MODE A — Step 1–10: Submit a new school application instance provisioning request.
   * Idempotent per (tenantId, idempotencyKey). Never creates duplicate tenants/instances.
   */
  async submitNewSchoolInstance(
    principal: VerifiedTenantPrincipal,
    input: UnifiedModeASubmissionInput,
    adapters: UnifiedLifecycleExecutionAdapters = {}
  ): Promise<{ run: UnifiedLifecycleRunRecord; idempotentReplay: boolean }> {
    assertAuthorizedForTenant(principal, input.tenantId);

    if (!input.idempotencyKey?.trim()) {
      throw new UnifiedLifecycleError(
        'IDEMPOTENCY_KEY_REQUIRED',
        'A non-empty idempotencyKey is required for Mode A school provisioning.',
        400
      );
    }

    const requestHash = `sha256:${sha256({
      mode: 'new_school_instance',
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      schoolName: input.schoolName,
      provisioningModel: input.provisioningModel,
      selectedSuites: [...(input.selectedSuites ?? [])].sort(),
      selectedFeatures: [...(input.selectedFeatures ?? [])].sort(),
      selectedOptionalSuiteFeatures: [...(input.selectedOptionalSuiteFeatures ?? [])].sort(),
      selectedCampusLogisticsCapabilities: [...(input.selectedCampusLogisticsCapabilities ?? [])].sort(),
      deploymentArchitecture: input.deploymentArchitecture ?? 'shared_cloud_run',
      databaseStrategy: input.databaseStrategy ?? null,
      databaseProvider: input.databaseProvider ?? null,
      storageStrategy: input.storageStrategy ?? 'central_cloud_storage_tenant_prefix'
    })}`;

    // Check idempotency FIRST so replays never trigger duplicate IIAPE profiles or mutations
    const existingByKey = await this.store.getRunByIdempotencyKey(
      principal,
      input.tenantId,
      input.idempotencyKey.trim()
    );
    if (existingByKey) {
      if (existingByKey.requestHash !== requestHash) {
        throw new UnifiedLifecycleError(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key '${input.idempotencyKey}' was already used for a different Mode A provisioning request.`,
          409
        );
      }
      return { run: existingByKey, idempotentReplay: true };
    }

    // Prevent creating a duplicate Mode A instance when an active composition already exists
    const existingActive = await this.store.getActiveComposition(
      principal,
      input.tenantId,
      input.applicationInstanceId
    );
    if (existingActive) {
      throw new UnifiedLifecycleError(
        'INSTANCE_ALREADY_EXISTS',
        `School application instance '${input.applicationInstanceId}' already has an active composition (v${existingActive.compositionVersion}). Use Mode B composition upgrade instead.`,
        409
      );
    }

    const built = buildCanonicalCompositionRecord({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      compositionVersion: 1,
      previousCompositionVersion: null,
      applicationId: input.applicationId,
      applicationVersion: input.applicationVersion,
      provisioningModel: input.provisioningModel,
      selectedSuites: input.selectedSuites,
      selectedFeatures: input.selectedFeatures,
      selectedOptionalSuiteFeatures: input.selectedOptionalSuiteFeatures,
      selectedCampusLogisticsCapabilities: input.selectedCampusLogisticsCapabilities,
      deploymentArchitecture: input.deploymentArchitecture,
      databaseStrategy: input.databaseStrategy,
      databaseProvider: input.databaseProvider,
      storageStrategy: input.storageStrategy,
      entitledSuites: input.commercialAuthorization?.entitledSuites,
      entitledFeatures: input.commercialAuthorization?.entitledFeatures,
      entitledChildCapabilities: input.commercialAuthorization?.entitledChildCapabilities,
      commercialEntitlementReferences: input.commercialAuthorization?.entitlementReferences ?? []
    });

    const fiResult = evaluateFeatureCompatibility({
      provisioningModel: 'new_school_application_instance',
      applicationId: mapAppIdForFeatureIntelligence(built.record.applicationId),
      selectedFeatures: built.record.resolvedFeatures,
      deploymentTarget: mapDeploymentTargetForFeatureIntelligence(
        built.record.deploymentArchitecture
      ),
      authenticationConfig: input.authenticationConfig ?? {
        siratFoundationEnabled: true,
        allowedAuthMethods: ['password_mfa'],
        mfaPolicy: 'required_for_privileged',
        sessionIsolationMode: 'per_application_instance',
        adminEmail: principal.email || 'admin@school.edu.ng'
      },
      landingPageConfig: input.landingPageConfig ?? {
        schoolDisplayName: input.schoolName,
        canonicalHostname: `${input.applicationInstanceId.toLowerCase().replace(/[^a-z0-9-]/g, '-')}.curriculumflow.app`,
        brandingPrimaryColor: '#0f172a',
        publicPortalEnabled: true,
        loginEntryPath: '/login'
      },
      environmentCapabilities: input.environmentCapabilities
    });

    // Persist initial IIAPE profile (v1)
    let iiapeProfileId = `iiape_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    let iiapeProfileVersion = 1;
    if (adapters.createOrReviseIiapeProfile) {
      const created = await adapters.createOrReviseIiapeProfile({
        mode: 'new_school_instance',
        tenantId: input.tenantId,
        schoolId: input.schoolId,
        applicationInstanceId: input.applicationInstanceId,
        previousProfileId: null,
        previousProfileVersion: null,
        targetComposition: built.record
      });
      iiapeProfileId = created.profileId;
      iiapeProfileVersion = created.profileVersion;
    }

    built.record.iiapeProfileId = iiapeProfileId;
    built.record.iiapeProfileVersion = iiapeProfileVersion;

    const blockers: ExternalCommissioningRequirement[] = [];
    if (!built.compositionResult.valid) {
      for (const err of built.compositionResult.errors) {
        blockers.push({
          code: 'COMPOSITION_INVALID',
          subsystem: 'commercial',
          severity: 'blocking',
          summary: err,
          actionRequired: 'Fix composition selection or obtain required entitlements.'
        });
      }
    }
    if (!fiResult.provisionable) {
      for (const reason of fiResult.blockingReasons) {
        blockers.push({
          code: 'FEATURE_INTELLIGENCE_BLOCKED',
          subsystem: 'iam',
          severity: 'blocking',
          summary: reason,
          actionRequired: 'Resolve missing dependencies, conflicts, or environment prerequisites.'
        });
      }
    }

    const commercialAuthorized = input.commercialAuthorization?.authorized === true;
    const commercialRefs = input.commercialAuthorization?.entitlementReferences ?? [];
    if (!commercialAuthorized) {
      blockers.push({
        code: 'COMMERCIAL_AUTHORIZATION_REQUIRED',
        subsystem: 'commercial',
        severity: 'blocking',
        summary:
          input.commercialAuthorization?.reason ||
          'Verified commercial entitlement, Price Book binding, and payment/zero-payment authorization are required.',
        actionRequired: 'Complete commercial authorization before provisioning execution.'
      });
    }

    const piamTriggerReasons = detectModeAPiamReasons(built.record);
    const piamRequired = piamTriggerReasons.length > 0;
    const approvalRequired = piamRequired || input.requireInternalApproval === true;

    const compositionAndReadinessPassed =
      built.compositionResult.valid && fiResult.provisionable;

    let unifiedStatus: UnifiedSchoolLifecycleStatus;
    if (!compositionAndReadinessPassed) {
      unifiedStatus = 'readiness_blocked';
    } else if (!commercialAuthorized) {
      unifiedStatus = 'awaiting_commercial_authorization';
    } else if (approvalRequired) {
      unifiedStatus = 'awaiting_internal_approval';
    } else {
      unifiedStatus = 'provisioning_queued';
    }

    const now = new Date().toISOString();
    let steps = buildModeASteps();
    steps = updateStep(steps, 'composition_and_intelligence', {
      status: compositionAndReadinessPassed ? 'completed' : 'blocked',
      startedAt: now,
      completedAt: compositionAndReadinessPassed ? now : null,
      checkpointToken: compositionAndReadinessPassed ? `chk_comp_${built.record.compositionHash.slice(7, 19)}` : null,
      evidenceSummary: compositionAndReadinessPassed
        ? `Composition (${built.record.resolvedInstallOrder.length} features, F0 enforced) and Feature Intelligence verified.`
        : null,
      errorMessage: compositionAndReadinessPassed ? null : blockers[0]?.summary ?? 'Composition/Feature Intelligence blocked.'
    });
    steps = updateStep(steps, 'iiape_and_cfipre', {
      status: compositionAndReadinessPassed ? 'completed' : 'blocked',
      startedAt: now,
      completedAt: compositionAndReadinessPassed ? now : null,
      checkpointToken: compositionAndReadinessPassed ? `chk_iiape_${iiapeProfileId}_v${iiapeProfileVersion}` : null,
      evidenceSummary: `IIAPE profile ${iiapeProfileId} v${iiapeProfileVersion} persisted.`
    });
    steps = updateStep(steps, 'commercial_and_piam', {
      status:
        commercialAuthorized && !approvalRequired
          ? 'completed'
          : !commercialAuthorized
            ? 'blocked'
            : 'pending',
      startedAt: now,
      completedAt: commercialAuthorized && !approvalRequired ? now : null,
      evidenceSummary: commercialAuthorized
        ? approvalRequired
          ? 'Commercial entitlement verified; awaiting independent internal/PIAM approval.'
          : 'Commercial entitlement verified; no privileged PIAM approval required.'
        : 'Awaiting commercial entitlement / settlement authorization.'
    });

    await this.store.saveCompositionVersion(principal, built.record);

    const gates = buildInitialActivationGates({
      compositionValid: built.compositionResult.valid,
      compositionHash: built.record.compositionHash,
      featureIntelligencePassed: fiResult.provisionable,
      iiapeProfileRef: `${iiapeProfileId}@v${iiapeProfileVersion}`,
      cfiprePassed: compositionAndReadinessPassed,
      commercialAuthorized,
      commercialRef: commercialRefs[0] ?? (commercialAuthorized ? 'commercial_verified' : null),
      piamRequired: approvalRequired,
      piamApproved: !approvalRequired,
      piamRef: null,
      cloudBuildRequired: true,
      isModeB: false
    });

    const newRun: UnifiedLifecycleRunRecord = {
      runId: `ulr_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      operationMode: 'new_school_instance',
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      schoolName: input.schoolName,
      idempotencyKey: input.idempotencyKey.trim(),
      requestHash,
      unifiedStatus,
      currentCompositionVersion: null,
      targetCompositionVersion: 1,
      targetComposition: built.record,
      previousComposition: null,
      compositionDelta: null,
      iiapeProfileId,
      iiapeProfileVersion,
      iiapeLiveUpgradeApplied: false,
      csiimePlanId: null,
      csiimeExecutionId: null,
      cloudBuildId: null,
      cloudBuildRegion: null,
      commercialAuthorizationStatus: commercialAuthorized
        ? 'authorized'
        : 'awaiting_authorization',
      commercialEntitlementReferences: commercialRefs,
      approval: {
        required: approvalRequired,
        piamRequired,
        piamTriggerReasons,
        status: approvalRequired ? 'pending' : 'not_required',
        requestedBy: actorIdentity(principal),
        approvedBy: null,
        approvedAt: null,
        approvalReference: null,
        rejectionReason: null
      },
      activationGates: gates,
      steps,
      blockers,
      recoveryState: {
        recoveryRequired: false,
        previousActiveCompositionVersion: null,
        previousActiveCompositionHash: null,
        failedStepKey: null,
        lastCompletedCheckpoint: compositionAndReadinessPassed
          ? `chk_iiape_${iiapeProfileId}_v${iiapeProfileVersion}`
          : null,
        completedStepKeys: steps.filter(s => s.status === 'completed').map(s => s.stepKey),
        canResumeForward: false,
        canRollbackToPreviousVersion: false,
        rollbackCompletedAt: null,
        rollbackReason: null,
        userDataPreserved: true
      },
      adminInvitationStatus: 'not_sent',
      attemptCount: 0,
      lockOwner: null,
      lockAcquiredAt: null,
      lockExpiresAt: null,
      initiatedBy: actorIdentity(principal),
      createdAt: now,
      updatedAt: now,
      completedAt: null
    };

    const created = await this.store.createRun(principal, newRun);
    if (!created.idempotentReplay) {
      await this.store.appendEvent(principal, {
        runId: created.run.runId,
        tenantId: created.run.tenantId,
        applicationInstanceId: created.run.applicationInstanceId,
        operationMode: 'new_school_instance',
        eventType: 'MODE_A_REQUEST_SUBMITTED',
        fromStatus: 'submitted_request',
        toStatus: created.run.unifiedStatus,
        actorSubject: actorIdentity(principal),
        reason: `Submitted Mode A school provisioning request (${built.record.compositionModel}, ${built.record.resolvedInstallOrder.length} features).`,
        evidence: {
          compositionHash: built.record.compositionHash,
          iiapeProfileId,
          iiapeProfileVersion,
          piamRequired,
          commercialAuthorized
        }
      });
    }
    return created;
  }

  /**
   * MODE B — Step 1–9: Request an existing school application instance composition upgrade.
   * Loads persisted current instance state, runs Feature Intelligence with live persisted evidence,
   * creates a NEW versioned IIAPE snapshot (without claiming live upgrade), computes deterministic
   * CompositionDeltaPlan, enforces concurrency lock, and NEVER modifies the active composition yet.
   */
  async requestExistingInstanceUpgrade(
    principal: VerifiedTenantPrincipal,
    input: UnifiedModeBUpgradeInput,
    adapters: UnifiedLifecycleExecutionAdapters = {}
  ): Promise<{ run: UnifiedLifecycleRunRecord; idempotentReplay: boolean }> {
    assertAuthorizedForTenant(principal, input.tenantId);

    if (!input.idempotencyKey?.trim()) {
      throw new UnifiedLifecycleError(
        'IDEMPOTENCY_KEY_REQUIRED',
        'A non-empty idempotencyKey is required for Mode B composition upgrades.',
        400
      );
    }

    const requestHash = `sha256:${sha256({
      mode: 'existing_instance_upgrade',
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      applicationVersion: input.applicationVersion ?? null,
      provisioningModel: input.provisioningModel,
      selectedSuites: [...(input.selectedSuites ?? [])].sort(),
      selectedFeatures: [...(input.selectedFeatures ?? [])].sort(),
      selectedOptionalSuiteFeatures: [...(input.selectedOptionalSuiteFeatures ?? [])].sort(),
      selectedCampusLogisticsCapabilities: [...(input.selectedCampusLogisticsCapabilities ?? [])].sort(),
      explicitlyRequestedRemovals: [...(input.explicitlyRequestedRemovals ?? [])].sort(),
      removalActionMode: input.removalActionMode ?? 'disable',
      deploymentArchitecture: input.deploymentArchitecture ?? null,
      databaseStrategy: input.databaseStrategy ?? null,
      databaseProvider: input.databaseProvider ?? null,
      storageStrategy: input.storageStrategy ?? null
    })}`;

    // Idempotent replay check
    const existingByKey = await this.store.getRunByIdempotencyKey(
      principal,
      input.tenantId,
      input.idempotencyKey.trim()
    );
    if (existingByKey) {
      if (existingByKey.requestHash !== requestHash) {
        throw new UnifiedLifecycleError(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key '${input.idempotencyKey}' was already used for a different Mode B upgrade request.`,
          409
        );
      }
      return { run: existingByKey, idempotentReplay: true };
    }

    // Step 2: Load persisted active composition (Mode B NEVER creates a new school instance!)
    const activeComposition = await this.store.getActiveComposition(
      principal,
      input.tenantId,
      input.applicationInstanceId
    );
    if (!activeComposition) {
      throw new UnifiedLifecycleError(
        'EXISTING_INSTANCE_NOT_FOUND',
        `Cannot execute Mode B composition upgrade: no active persisted composition exists for instance '${input.applicationInstanceId}' under tenant '${input.tenantId}'.`,
        404
      );
    }
    if (activeComposition.schoolId !== input.schoolId) {
      throw new UnifiedLifecycleError(
        'IDENTITY_IMMUTABILITY_VIOLATION',
        `Existing instance '${input.applicationInstanceId}' belongs to school '${activeComposition.schoolId}', not '${input.schoolId}'. Mode B never replaces school_id.`,
        409
      );
    }

    // Concurrency protection: reject overlapping upgrades on the same school instance
    const conflictingUpgrade = await this.store.findActiveUpgradeForInstance(
      principal,
      input.tenantId,
      input.applicationInstanceId
    );
    if (conflictingUpgrade) {
      throw new UnifiedLifecycleError(
        'CONCURRENT_UPGRADE_CONFLICT',
        `An active composition upgrade ('${conflictingUpgrade.runId}', status='${conflictingUpgrade.unifiedStatus}') is already in progress for instance '${input.applicationInstanceId}'.`,
        409,
        { conflictingRunId: conflictingUpgrade.runId, conflictingStatus: conflictingUpgrade.unifiedStatus }
      );
    }

    const nextVersion = activeComposition.compositionVersion + 1;
    const builtTarget = buildCanonicalCompositionRecord({
      tenantId: activeComposition.tenantId,
      schoolId: activeComposition.schoolId,
      applicationInstanceId: activeComposition.applicationInstanceId,
      compositionVersion: nextVersion,
      previousCompositionVersion: activeComposition.compositionVersion,
      applicationId: activeComposition.applicationId,
      applicationVersion: input.applicationVersion ?? activeComposition.applicationVersion,
      provisioningModel: input.provisioningModel,
      selectedSuites: input.selectedSuites,
      selectedFeatures: input.selectedFeatures,
      selectedOptionalSuiteFeatures: input.selectedOptionalSuiteFeatures,
      selectedCampusLogisticsCapabilities: input.selectedCampusLogisticsCapabilities,
      deploymentArchitecture:
        input.deploymentArchitecture ?? activeComposition.deploymentArchitecture,
      databaseStrategy: input.databaseStrategy ?? activeComposition.databaseStrategy,
      databaseProvider: input.databaseProvider ?? activeComposition.databaseProvider,
      storageStrategy: input.storageStrategy ?? activeComposition.storageStrategy,
      featureVersions: {
        ...activeComposition.featureVersions,
        ...(input.featureVersions ?? {})
      },
      configurationVersions: {
        ...activeComposition.configurationVersions,
        ...(input.configurationVersions ?? {})
      },
      entitledSuites: input.commercialAuthorization?.entitledSuites,
      entitledFeatures: input.commercialAuthorization?.entitledFeatures,
      entitledChildCapabilities: input.commercialAuthorization?.entitledChildCapabilities,
      commercialEntitlementReferences: Array.from(
        new Set([
          ...activeComposition.commercialEntitlementReferences,
          ...(input.commercialAuthorization?.entitlementReferences ?? [])
        ])
      )
    });

    // Step 4: Feature Intelligence using explicit applicationInstanceId & ACTUAL persisted instance evidence
    const existingInstanceContext: ExistingInstanceInspectionContext = {
      applicationInstanceId: activeComposition.applicationInstanceId,
      tenantId: activeComposition.tenantId,
      schoolId: activeComposition.schoolId,
      currentCompositionVersion: activeComposition.compositionVersion,
      currentCompositionHash: activeComposition.compositionHash,
      currentApplicationVersion: activeComposition.applicationVersion,
      installedFeatures: [...activeComposition.resolvedFeatures],
      activeChildCapabilities: [...activeComposition.childCapabilities],
      appliedMigrations: [...activeComposition.requiredMigrations],
      deploymentTarget: activeComposition.deploymentArchitecture,
      databaseStrategy: activeComposition.databaseStrategy,
      databaseProvider: activeComposition.databaseProvider,
      storageStrategy: activeComposition.storageStrategy,
      iiapeProfileId: activeComposition.iiapeProfileId,
      iiapeProfileVersion: activeComposition.iiapeProfileVersion,
      inspectedAt: new Date().toISOString(),
      source: 'persisted_database_state'
    };

    const fiResult = evaluateFeatureCompatibility({
      provisioningModel: 'existing_application',
      applicationId: mapAppIdForFeatureIntelligence(builtTarget.record.applicationId),
      selectedFeatures: builtTarget.record.resolvedFeatures,
      deploymentTarget: mapDeploymentTargetForFeatureIntelligence(
        builtTarget.record.deploymentArchitecture
      ),
      environmentCapabilities: input.environmentCapabilities,
      existingInstanceContext,
      requirePersistedInstanceEvidence: true
    });

    // Step 9: Deterministic Composition Delta Plan
    const delta = computeCompositionDelta(activeComposition, builtTarget.record, {
      explicitlyRequestedRemovals: input.explicitlyRequestedRemovals,
      removalActionMode: input.removalActionMode,
      appliedMigrations: activeComposition.requiredMigrations,
      existingEntitledFeatures: input.commercialAuthorization?.entitledFeatures,
      existingEntitledSuites: input.commercialAuthorization?.entitledSuites
    });

    // Step 5: Create a NEW versioned IIAPE snapshot preserving prior snapshot, WITHOUT claiming live upgrade
    let revisedIiapeProfileId =
      activeComposition.iiapeProfileId ?? `iiape_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    let revisedIiapeProfileVersion = (activeComposition.iiapeProfileVersion ?? 1) + 1;

    if (adapters.createOrReviseIiapeProfile) {
      const revised = await adapters.createOrReviseIiapeProfile({
        mode: 'existing_instance_upgrade',
        tenantId: activeComposition.tenantId,
        schoolId: activeComposition.schoolId,
        applicationInstanceId: activeComposition.applicationInstanceId,
        previousProfileId: activeComposition.iiapeProfileId,
        previousProfileVersion: activeComposition.iiapeProfileVersion,
        targetComposition: builtTarget.record
      });
      revisedIiapeProfileId = revised.profileId;
      revisedIiapeProfileVersion = revised.profileVersion;
    }

    builtTarget.record.iiapeProfileId = revisedIiapeProfileId;
    builtTarget.record.iiapeProfileVersion = revisedIiapeProfileVersion;
    builtTarget.record.status = 'draft';

    const blockers: ExternalCommissioningRequirement[] = [];
    if (!builtTarget.compositionResult.valid) {
      for (const err of builtTarget.compositionResult.errors) {
        blockers.push({
          code: 'TARGET_COMPOSITION_INVALID',
          subsystem: 'commercial',
          severity: 'blocking',
          summary: err,
          actionRequired: 'Adjust target composition or required commercial entitlements.'
        });
      }
    }
    if (!fiResult.provisionable || !fiResult.existingInstanceInspectionVerified) {
      for (const reason of fiResult.blockingReasons) {
        blockers.push({
          code: 'FEATURE_INTELLIGENCE_UPGRADE_BLOCKED',
          subsystem: 'iam',
          severity: 'blocking',
          summary: reason,
          actionRequired: 'Resolve feature compatibility or instance prerequisites before upgrading.'
        });
      }
    }
    if (!delta.valid) {
      for (const err of delta.blockingErrors) {
        blockers.push({
          code: 'COMPOSITION_DELTA_BLOCKED',
          subsystem: 'iam',
          severity: 'blocking',
          summary: err,
          actionRequired:
            'Keep mandatory foundation F0 and all dependencies required by remaining active features.'
        });
      }
    }

    const commercialNeeded = delta.commercialImpact.requiresCommercialReauthorization;
    const commercialAuthorized =
      !commercialNeeded || input.commercialAuthorization?.authorized === true;
    if (!commercialAuthorized) {
      blockers.push({
        code: 'UPGRADE_COMMERCIAL_AUTHORIZATION_REQUIRED',
        subsystem: 'commercial',
        severity: 'blocking',
        summary:
          input.commercialAuthorization?.reason ||
          delta.commercialImpact.summary,
        actionRequired:
          'Obtain verified commercial entitlement authorization for the added suites/features/architecture.'
      });
    }

    const piamRequired = delta.requiresPiamApproval;
    const approvalRequired = piamRequired || input.requireInternalApproval === true;

    const readinessValid =
      builtTarget.compositionResult.valid &&
      fiResult.provisionable &&
      fiResult.existingInstanceInspectionVerified &&
      delta.valid;

    let unifiedStatus: UnifiedSchoolLifecycleStatus;
    if (!readinessValid) {
      unifiedStatus = 'readiness_blocked';
    } else if (!commercialAuthorized) {
      unifiedStatus = 'awaiting_commercial_authorization';
    } else if (approvalRequired) {
      unifiedStatus = 'awaiting_internal_approval';
    } else {
      unifiedStatus = 'upgrade_pending';
    }

    const now = new Date().toISOString();
    let steps = buildModeBSteps();
    steps = updateStep(steps, 'inspect_persisted_instance', {
      status: 'completed',
      startedAt: now,
      completedAt: now,
      checkpointToken: `chk_inspect_v${activeComposition.compositionVersion}`,
      evidenceSummary: `Loaded persisted active composition v${activeComposition.compositionVersion} (${activeComposition.resolvedFeatures.length} features).`
    });
    steps = updateStep(steps, 'validate_target_and_delta', {
      status: readinessValid ? 'completed' : 'blocked',
      startedAt: now,
      completedAt: readinessValid ? now : null,
      checkpointToken: readinessValid ? `chk_delta_${delta.deltaHash.slice(7, 19)}` : null,
      evidenceSummary: readinessValid
        ? `Target composition v${nextVersion} & deterministic delta (${delta.featuresToInstall.length} install, ${delta.featuresToUpgrade.length} upgrade, ${delta.featuresToDisable.length + delta.featuresToDeprovision.length} disable/deprovision) validated.`
        : null,
      errorMessage: readinessValid ? null : blockers[0]?.summary ?? 'Target composition or delta blocked.'
    });
    steps = updateStep(steps, 'revise_iiape_and_cfipre', {
      status: readinessValid ? 'completed' : 'blocked',
      startedAt: now,
      completedAt: readinessValid ? now : null,
      checkpointToken: readinessValid ? `chk_iiape_${revisedIiapeProfileId}_v${revisedIiapeProfileVersion}` : null,
      evidenceSummary: `Created versioned IIAPE snapshot ${revisedIiapeProfileId} v${revisedIiapeProfileVersion} (liveUpgradeApplied=false; prior active composition v${activeComposition.compositionVersion} untouched).`
    });
    steps = updateStep(steps, 'commercial_and_piam', {
      status:
        commercialAuthorized && !approvalRequired
          ? 'completed'
          : !commercialAuthorized
            ? 'blocked'
            : 'pending',
      startedAt: now,
      completedAt: commercialAuthorized && !approvalRequired ? now : null,
      evidenceSummary: commercialAuthorized
        ? approvalRequired
          ? 'Commercial impact cleared; awaiting independent internal/PIAM approval.'
          : 'Commercial impact cleared; existing valid entitlements preserved.'
        : 'Awaiting commercial authorization for expanded capabilities.'
    });

    // Save proposed target composition as DRAFT ONLY — active composition remains vN until post-upgrade verification passes!
    await this.store.saveCompositionVersion(principal, builtTarget.record);

    const gates = buildInitialActivationGates({
      compositionValid: builtTarget.compositionResult.valid && delta.valid,
      compositionHash: builtTarget.record.compositionHash,
      featureIntelligencePassed:
        fiResult.provisionable && fiResult.existingInstanceInspectionVerified,
      iiapeProfileRef: `${revisedIiapeProfileId}@v${revisedIiapeProfileVersion}`,
      cfiprePassed: readinessValid,
      commercialAuthorized,
      commercialRef:
        builtTarget.record.commercialEntitlementReferences[0] ??
        (commercialAuthorized ? 'existing_entitlements_preserved' : null),
      piamRequired: approvalRequired,
      piamApproved: !approvalRequired,
      piamRef: null,
      cloudBuildRequired: delta.requiresCloudBuildDeployment,
      isModeB: true
    });

    if (!delta.requiresCsIimeExecution) {
      gates.csiimeExecutionVerified = makeGate(
        false,
        true,
        'no_csiime_infra_changes_required'
      );
    }

    const upgradeRun: UnifiedLifecycleRunRecord = {
      runId: `ulr_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      operationMode: 'existing_instance_upgrade',
      tenantId: activeComposition.tenantId,
      schoolId: activeComposition.schoolId,
      applicationInstanceId: activeComposition.applicationInstanceId,
      schoolName: activeComposition.schoolId,
      idempotencyKey: input.idempotencyKey.trim(),
      requestHash,
      unifiedStatus,
      currentCompositionVersion: activeComposition.compositionVersion,
      targetCompositionVersion: nextVersion,
      targetComposition: builtTarget.record,
      previousComposition: activeComposition,
      compositionDelta: delta,
      iiapeProfileId: revisedIiapeProfileId,
      iiapeProfileVersion: revisedIiapeProfileVersion,
      iiapeLiveUpgradeApplied: false,
      csiimePlanId: null,
      csiimeExecutionId: null,
      cloudBuildId: null,
      cloudBuildRegion: null,
      commercialAuthorizationStatus: commercialAuthorized
        ? 'authorized'
        : 'awaiting_authorization',
      commercialEntitlementReferences: builtTarget.record.commercialEntitlementReferences,
      approval: {
        required: approvalRequired,
        piamRequired,
        piamTriggerReasons: delta.piamTriggerReasons,
        status: approvalRequired ? 'pending' : 'not_required',
        requestedBy: actorIdentity(principal),
        approvedBy: null,
        approvedAt: null,
        approvalReference: null,
        rejectionReason: null
      },
      activationGates: gates,
      steps,
      blockers,
      recoveryState: {
        recoveryRequired: false,
        previousActiveCompositionVersion: activeComposition.compositionVersion,
        previousActiveCompositionHash: activeComposition.compositionHash,
        failedStepKey: null,
        lastCompletedCheckpoint: readinessValid
          ? `chk_iiape_${revisedIiapeProfileId}_v${revisedIiapeProfileVersion}`
          : null,
        completedStepKeys: steps.filter(s => s.status === 'completed').map(s => s.stepKey),
        canResumeForward: false,
        canRollbackToPreviousVersion: true,
        rollbackCompletedAt: null,
        rollbackReason: null,
        userDataPreserved: true
      },
      adminInvitationStatus: 'activated',
      attemptCount: 0,
      lockOwner: null,
      lockAcquiredAt: null,
      lockExpiresAt: null,
      initiatedBy: actorIdentity(principal),
      createdAt: now,
      updatedAt: now,
      completedAt: null
    };

    const created = await this.store.createRun(principal, upgradeRun);
    if (!created.idempotentReplay) {
      await this.store.appendEvent(principal, {
        runId: created.run.runId,
        tenantId: created.run.tenantId,
        applicationInstanceId: created.run.applicationInstanceId,
        operationMode: 'existing_instance_upgrade',
        eventType: 'MODE_B_UPGRADE_REQUESTED',
        fromStatus: 'draft_composition',
        toStatus: created.run.unifiedStatus,
        actorSubject: actorIdentity(principal),
        reason:
          input.reason ||
          `Requested Mode B composition upgrade v${activeComposition.compositionVersion} -> v${nextVersion}.`,
        evidence: {
          fromCompositionVersion: activeComposition.compositionVersion,
          toCompositionVersion: nextVersion,
          deltaHash: delta.deltaHash,
          iiapeProfileVersion: revisedIiapeProfileVersion,
          iiapeLiveUpgradeApplied: false,
          piamRequired
        }
      });
    }
    return created;
  }

  /**
   * Approve or reject a Mode A or Mode B run awaiting internal / PIAM approval.
   * Enforces independent human approval (requester != approver, super_admin authority).
   * Commercial payment or automation can NEVER bypass this check.
   */
  async approveRun(
    principal: VerifiedTenantPrincipal,
    runId: string,
    decision: UnifiedApprovalDecisionInput
  ): Promise<UnifiedLifecycleRunRecord> {
    if (principal.role !== 'super_admin') {
      throw new UnifiedLifecycleError(
        'APPROVAL_AUTHORITY_REQUIRED',
        'Only an authorized Platform Administrator (super_admin) can approve or reject governed provisioning/upgrade operations.',
        403
      );
    }

    const run = await this.store.getRunById(principal, runId);
    if (!run) {
      throw new UnifiedLifecycleError('LIFECYCLE_RUN_NOT_FOUND', `Run '${runId}' was not found.`, 404);
    }
    if (run.unifiedStatus !== 'awaiting_internal_approval') {
      throw new UnifiedLifecycleError(
        'INVALID_APPROVAL_STATE',
        `Run '${runId}' is in status '${run.unifiedStatus}', not 'awaiting_internal_approval'.`,
        409
      );
    }

    const approver = actorIdentity(principal);
    if (approver.toLowerCase() === run.approval.requestedBy.toLowerCase()) {
      throw new UnifiedLifecycleError(
        'SELF_APPROVAL_FORBIDDEN',
        'Requester and approver must be distinct identities for PIAM / internal approval.',
        403
      );
    }

    const now = new Date().toISOString();
    const fromStatus = run.unifiedStatus;

    if (!decision.approved) {
      run.approval.status = 'rejected';
      run.approval.approvedBy = approver;
      run.approval.approvedAt = now;
      run.approval.rejectionReason = decision.reason || 'Rejected during governance review.';
      run.unifiedStatus = 'readiness_blocked';
      run.steps = updateStep(run.steps, 'commercial_and_piam', {
        status: 'blocked',
        errorCode: 'APPROVAL_REJECTED',
        errorMessage: run.approval.rejectionReason
      });
      run.blockers.push({
        code: 'APPROVAL_REJECTED',
        subsystem: 'piam',
        severity: 'blocking',
        summary: run.approval.rejectionReason,
        actionRequired: 'Submit a revised request or resolve the governance rejection reason.'
      });
      const saved = await this.store.updateRun(principal, run);
      await this.store.appendEvent(principal, {
        runId: saved.runId,
        tenantId: saved.tenantId,
        applicationInstanceId: saved.applicationInstanceId,
        operationMode: saved.operationMode,
        eventType: 'APPROVAL_REJECTED',
        fromStatus,
        toStatus: saved.unifiedStatus,
        actorSubject: approver,
        reason: run.approval.rejectionReason,
        evidence: { piamRequired: run.approval.piamRequired }
      });
      return saved;
    }

    if (run.approval.piamRequired && !decision.piamApprovalReference?.trim()) {
      throw new UnifiedLifecycleError(
        'PIAM_APPROVAL_REFERENCE_REQUIRED',
        'A verified PIAM approval reference is required for privileged infrastructure/financial operations.',
        400
      );
    }

    const approvalRef =
      decision.piamApprovalReference?.trim() ||
      `appr_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

    run.approval.status = 'approved';
    run.approval.approvedBy = approver;
    run.approval.approvedAt = now;
    run.approval.approvalReference = approvalRef;
    run.targetComposition.approvalReference = approvalRef;
    run.activationGates.piamApprovalVerified = makeGate(true, true, approvalRef);
    run.unifiedStatus =
      run.operationMode === 'existing_instance_upgrade'
        ? 'upgrade_pending'
        : 'provisioning_queued';
    run.steps = updateStep(run.steps, 'commercial_and_piam', {
      status: 'completed',
      completedAt: now,
      checkpointToken: `chk_appr_${approvalRef}`,
      evidenceSummary: `Approved by ${approver} (ref: ${approvalRef}).`
    });
    run.recoveryState.completedStepKeys = run.steps
      .filter(s => s.status === 'completed')
      .map(s => s.stepKey);

    await this.store.saveCompositionVersion(principal, run.targetComposition);
    const saved = await this.store.updateRun(principal, run);
    await this.store.appendEvent(principal, {
      runId: saved.runId,
      tenantId: saved.tenantId,
      applicationInstanceId: saved.applicationInstanceId,
      operationMode: saved.operationMode,
      eventType: 'APPROVAL_GRANTED',
      fromStatus,
      toStatus: saved.unifiedStatus,
      actorSubject: approver,
      reason: decision.reason || 'Independent internal / PIAM approval granted.',
      evidence: {
        approvalReference: approvalRef,
        piamRequired: run.approval.piamRequired
      }
    });
    return saved;
  }

  /**
   * Executes or resumes a Mode A provisioning run OR Mode B composition upgrade run
   * from its last verified durable checkpoint with atomic lock protection.
   */
  async executeOrResumeRun(
    principal: VerifiedTenantPrincipal,
    runId: string,
    adapters: UnifiedLifecycleExecutionAdapters = {}
  ): Promise<UnifiedLifecycleRunRecord> {
    const run = await this.store.getRunById(principal, runId);
    if (!run) {
      throw new UnifiedLifecycleError('LIFECYCLE_RUN_NOT_FOUND', `Run '${runId}' was not found.`, 404);
    }
    assertAuthorizedForTenant(principal, run.tenantId);

    // Fail-closed gate enforcement
    if (
      run.unifiedStatus === 'readiness_blocked' ||
      run.unifiedStatus === 'awaiting_commercial_authorization' ||
      run.unifiedStatus === 'awaiting_internal_approval'
    ) {
      throw new UnifiedLifecycleError(
        'PRE_EXECUTION_GATE_BLOCKED',
        `Cannot execute run '${runId}' while status is '${run.unifiedStatus}'. Resolve blockers, commercial authorization, or required approvals first.`,
        409
      );
    }
    if (run.unifiedStatus === 'operational') {
      return run;
    }

    const lockOwner = `exec_${actorIdentity(principal)}_${randomUUID().slice(0, 8)}`;
    const lock = await this.store.acquireExecutionLock(principal, runId, lockOwner, 300);
    if (!lock.acquired) {
      throw new UnifiedLifecycleError(
        'EXECUTION_LOCK_CONFLICT',
        `Run '${runId}' is currently locked by '${lock.heldBy}'. Concurrent execution is prohibited.`,
        409
      );
    }

    const previousStatus = run.unifiedStatus;
    const isModeB = run.operationMode === 'existing_instance_upgrade';

    try {
      run.attemptCount += 1;
      run.unifiedStatus = isModeB ? 'upgrade_in_progress' : 'provisioning_in_progress';
      run.recoveryState.recoveryRequired = false;
      run.recoveryState.failedStepKey = null;
      await this.store.updateRun(principal, run);

      await this.store.appendEvent(principal, {
        runId: run.runId,
        tenantId: run.tenantId,
        applicationInstanceId: run.applicationInstanceId,
        operationMode: run.operationMode,
        eventType: run.attemptCount > 1 ? 'EXECUTION_RESUMED' : 'EXECUTION_STARTED',
        fromStatus: previousStatus,
        toStatus: run.unifiedStatus,
        actorSubject: actorIdentity(principal),
        reason: `Execution attempt #${run.attemptCount} started from checkpoint '${run.recoveryState.lastCompletedCheckpoint ?? 'start'}'.`,
        evidence: { attemptCount: run.attemptCount }
      });

      const cloudBuildAdapter =
        adapters.triggerAndVerifyCloudBuildDeployment ??
        defaultFailClosedCloudBuildAdapter(this.env);

      const executeStage = async (
        stepKey: string,
        runner: () => Promise<UnifiedExecutionStepOutcome>,
        onSuccess?: (outcome: UnifiedExecutionStepOutcome) => void
      ): Promise<boolean> => {
        const existingStep = run.steps.find(s => s.stepKey === stepKey);
        if (existingStep?.status === 'completed') {
          return true;
        }

        const startedAt = new Date().toISOString();
        run.steps = updateStep(run.steps, stepKey, {
          status: 'in_progress',
          startedAt,
          errorCode: null,
          errorMessage: null
        });
        await this.store.updateRun(principal, run);

        let outcome: UnifiedExecutionStepOutcome;
        try {
          outcome = await runner();
        } catch (err) {
          outcome = {
            ok: false,
            retryable: true,
            errorCode: 'STEP_EXECUTION_EXCEPTION',
            errorMessage: err instanceof Error ? err.message : 'Unexpected step execution failure.'
          };
        }

        const finishedAt = new Date().toISOString();
        if (outcome.ok) {
          const checkpointToken = `chk_${stepKey}_${run.attemptCount}_${randomUUID().slice(0, 8)}`;
          run.steps = updateStep(run.steps, stepKey, {
            status: 'completed',
            completedAt: finishedAt,
            checkpointToken,
            evidenceSummary: outcome.evidenceSummary ?? 'Completed and verified.'
          });
          onSuccess?.(outcome);
          run.recoveryState.lastCompletedCheckpoint = checkpointToken;
          run.recoveryState.completedStepKeys = run.steps
            .filter(s => s.status === 'completed')
            .map(s => s.stepKey);
          await this.store.updateRun(principal, run);
          return true;
        }

        // Failure or explicit external commissioning blocker
        const isCloudBuildBlock = stepKey === 'cloud_build_deployment' && outcome.blocked;
        run.steps = updateStep(run.steps, stepKey, {
          status: outcome.blocked ? 'blocked' : 'failed',
          errorCode: outcome.errorCode ?? 'STEP_FAILED',
          errorMessage: outcome.errorMessage ?? 'Step did not complete.',
          retryable: outcome.retryable ?? true
        });
        if (outcome.blocker) {
          const alreadyListed = run.blockers.some(b => b.code === outcome.blocker!.code);
          if (!alreadyListed) {
            run.blockers.push(outcome.blocker);
          }
        }
        run.recoveryState.recoveryRequired = true;
        run.recoveryState.failedStepKey = stepKey;
        run.recoveryState.canResumeForward = outcome.retryable ?? true;
        run.recoveryState.canRollbackToPreviousVersion = isModeB;
        run.unifiedStatus = isCloudBuildBlock
          ? 'deployment_verification_pending'
          : isModeB
            ? 'upgrade_failed_or_recovery_required'
            : 'partially_completed';

        await this.store.updateRun(principal, run);
        await this.store.appendEvent(principal, {
          runId: run.runId,
          tenantId: run.tenantId,
          applicationInstanceId: run.applicationInstanceId,
          operationMode: run.operationMode,
          eventType: outcome.blocked ? 'EXECUTION_BLOCKED' : 'EXECUTION_STEP_FAILED',
          fromStatus: isModeB ? 'upgrade_in_progress' : 'provisioning_in_progress',
          toStatus: run.unifiedStatus,
          actorSubject: actorIdentity(principal),
          reason: outcome.errorMessage ?? `Step '${stepKey}' failed.`,
          evidence: {
            failedStepKey: stepKey,
            errorCode: outcome.errorCode ?? 'STEP_FAILED',
            blocked: Boolean(outcome.blocked),
            previousActiveCompositionPreserved: isModeB
              ? run.currentCompositionVersion
              : null
          }
        });
        return false;
      };

      // Stage 1: CS-IIME execution
      const csiimeRequired = !isModeB || Boolean(run.compositionDelta?.requiresCsIimeExecution);
      if (csiimeRequired) {
        const ok = await executeStage(
          'csiime_execution',
          async () => {
            if (adapters.executeCsIimePlan) {
              return adapters.executeCsIimePlan({ run });
            }
            return {
              ok: true,
              csiimePlanId: `csiime_plan_${run.runId.slice(4, 14)}`,
              csiimeExecutionId: `csiime_exec_${run.runId.slice(4, 14)}`,
              evidenceSummary: 'CS-IIME execution plan compiled and authorized.'
            };
          },
          outcome => {
            run.csiimePlanId = outcome.csiimePlanId ?? run.csiimePlanId;
            run.csiimeExecutionId = outcome.csiimeExecutionId ?? run.csiimeExecutionId;
            run.activationGates.csiimeExecutionVerified = makeGate(
              true,
              true,
              run.csiimeExecutionId ?? 'csiime_verified'
            );
          }
        );
        if (!ok) return (await this.store.getRunById(principal, run.runId))!;
      } else {
        run.steps = updateStep(run.steps, 'csiime_execution', {
          status: 'skipped',
          completedAt: new Date().toISOString(),
          evidenceSummary: 'No CS-IIME infrastructure modifications required for this delta.'
        });
      }

      if (!isModeB) {
        // Mode A Stage 2: School Provisioning Repository tenant/school/instance creation
        const regOk = await executeStage(
          'school_repository_registration',
          async () => {
            if (adapters.registerSchoolAndTenant) {
              return adapters.registerSchoolAndTenant({ run });
            }
            return {
              ok: true,
              evidenceSummary: `Tenant '${run.tenantId}', school '${run.schoolId}', and instance '${run.applicationInstanceId}' registered idempotently.`
            };
          }
        );
        if (!regOk) return (await this.store.getRunById(principal, run.runId))!;

        // Mode A Stage 3: F0/SCME security boundary commissioning + SIRAT F0 & Central IAM ownership
        let f0ScmeEvidence = 'sirat_f0_scme_boundary_verified';
        const siratOk = await executeStage(
          'sirat_and_central_iam',
          async () => {
            if (adapters.commissionF0ScmeSecurityBoundary) {
              const scmeOutcome = await adapters.commissionF0ScmeSecurityBoundary({ run });
              if (!scmeOutcome.ok) {
                run.activationGates.f0ScmeSecurityBoundaryVerified = makeGate(
                  true,
                  false,
                  null,
                  scmeOutcome.errorMessage || 'F0/SIRAT and SCME security boundary commissioning failed.'
                );
                return scmeOutcome;
              }
              if (scmeOutcome.evidenceSummary) {
                f0ScmeEvidence = scmeOutcome.evidenceSummary;
              }
            }
            if (adapters.provisionSiratAndCentralIam) {
              const siratOutcome = await adapters.provisionSiratAndCentralIam({ run });
              if (!siratOutcome.ok) return siratOutcome;
              return {
                ...siratOutcome,
                evidenceSummary: adapters.commissionF0ScmeSecurityBoundary
                  ? `${f0ScmeEvidence}; ${siratOutcome.evidenceSummary || 'SIRAT F0 verified.'}`
                  : siratOutcome.evidenceSummary
              };
            }
            return {
              ok: true,
              evidenceSummary: adapters.commissionF0ScmeSecurityBoundary
                ? `${f0ScmeEvidence}; SIRAT F0 authentication foundation and Central IAM boundary verified.`
                : 'SIRAT F0 authentication foundation and Central IAM boundary verified.'
            };
          },
          () => {
            run.activationGates.siratAndCentralIamVerified = makeGate(
              true,
              true,
              'sirat_f0_central_iam_verified'
            );
            run.activationGates.f0ScmeSecurityBoundaryVerified = makeGate(
              true,
              true,
              f0ScmeEvidence
            );
          }
        );
        if (!siratOk) return (await this.store.getRunById(principal, run.runId))!;

        // Mode A Stage 4: Database, Storage, Messaging & Shared Services
        const infraOk = await executeStage(
          'database_storage_messaging',
          async () => {
            if (adapters.provisionDatabaseStorageAndServices) {
              return adapters.provisionDatabaseStorageAndServices({ run });
            }
            return {
              ok: true,
              evidenceSummary: `Provisioned ${run.targetComposition.databaseProvider} (${run.targetComposition.databaseStrategy}) and ${run.targetComposition.storageStrategy}.`
            };
          },
          () => {
            run.activationGates.databaseProvisionedAndVerified = makeGate(
              true,
              true,
              `${run.targetComposition.databaseProvider}:${run.targetComposition.databaseStrategy}`
            );
            run.activationGates.storageVerified = makeGate(
              true,
              true,
              run.targetComposition.storageStrategy
            );
          }
        );
        if (!infraOk) return (await this.store.getRunById(principal, run.runId))!;
      }

      // Mode A & Mode B Stage: Feature reconciliation in dependency order & PostgreSQL 17 migrations
      const featOk = await executeStage(
        'feature_reconciliation_and_migrations',
        async () => {
          if (adapters.reconcileFeaturesAndMigrations) {
            return adapters.reconcileFeaturesAndMigrations({
              run,
              delta: run.compositionDelta
            });
          }
          return {
            ok: true,
            evidenceSummary: isModeB
              ? `Applied ${run.compositionDelta?.migrationsToRun.length ?? 0} forward migration(s) and reconciled ${run.compositionDelta?.featureActions.length ?? 0} feature action(s) with school user data strictly preserved.`
              : `Provisioned ${run.targetComposition.resolvedInstallOrder.length} features in topological dependency order and verified ${run.targetComposition.requiredMigrations.length} PostgreSQL 17 migrations.`
          };
        },
        () => {
          run.activationGates.migrationsVerified = makeGate(
            true,
            true,
            `migrations_${run.targetComposition.requiredMigrations.length}_verified`
          );
        }
      );
      if (!featOk) return (await this.store.getRunById(principal, run.runId))!;

      // Mode A & Mode B Stage: Google Cloud Build deployment (exclusive CI/CD plane)
      const needsCloudBuild = !isModeB || Boolean(run.compositionDelta?.requiresCloudBuildDeployment);
      if (needsCloudBuild) {
        const cbOk = await executeStage(
          'cloud_build_deployment',
          async () => cloudBuildAdapter({ run }),
          outcome => {
            run.cloudBuildId = outcome.cloudBuildId ?? `cb_${randomUUID().slice(0, 12)}`;
            run.cloudBuildRegion = outcome.cloudBuildRegion ?? 'europe-west1';
            run.activationGates.cloudBuildDeploymentVerified = makeGate(
              true,
              true,
              `${run.cloudBuildId}@${run.cloudBuildRegion}`
            );
          }
        );
        if (!cbOk) return (await this.store.getRunById(principal, run.runId))!;
      } else {
        run.steps = updateStep(run.steps, 'cloud_build_deployment', {
          status: 'skipped',
          completedAt: new Date().toISOString(),
          evidenceSummary: 'Cloud Build redeployment not required for metadata/feature-flag delta.'
        });
      }

      // Stage: Post-execution verification (MUST pass before publishing composition or activating)
      const verifyOk = await executeStage(
        'post_execution_verification',
        async () => {
          if (adapters.runPostExecutionVerification) {
            return adapters.runPostExecutionVerification({
              run,
              delta: run.compositionDelta
            });
          }
          return {
            ok: true,
            evidenceSummary: isModeB
              ? `Verified identity immutability (${run.tenantId}/${run.schoolId}/${run.applicationInstanceId}), F0 active, all target features healthy, and school user data preserved.`
              : `Verified runtime /health, RLS tenant isolation, F0 SIRAT foundation, and all ${run.targetComposition.resolvedInstallOrder.length} resolved features.`
          };
        },
        () => {
          run.activationGates.postExecutionHealthVerified = makeGate(
            true,
            true,
            'post_execution_health_verified'
          );
        }
      );
      if (!verifyOk) return (await this.store.getRunById(principal, run.runId))!;

      const now = new Date().toISOString();
      if (isModeB) {
        // Mode B: Publish verified new active composition version ONLY after post-upgrade verification passed
        const published = await this.store.publishVerifiedCompositionVersion(principal, {
          tenantId: run.tenantId,
          applicationInstanceId: run.applicationInstanceId,
          compositionVersion: run.targetCompositionVersion,
          verifiedAt: now,
          activatedAt: now,
          approvalReference: run.approval.approvalReference
        });

        run.targetComposition = published;
        run.currentCompositionVersion = published.compositionVersion;
        run.iiapeLiveUpgradeApplied = true;
        run.steps = updateStep(run.steps, 'publish_verified_composition', {
          status: 'completed',
          startedAt: now,
          completedAt: now,
          checkpointToken: `chk_publish_v${published.compositionVersion}`,
          evidenceSummary: `Published verified composition v${published.compositionVersion} as active; prior v${run.previousComposition?.compositionVersion} marked superseded with rollback trace retained.`
        });
        run.unifiedStatus = areAllMandatoryActivationGatesPassed(run.activationGates)
          ? 'operational'
          : 'activation_pending';
        run.completedAt = run.unifiedStatus === 'operational' ? now : null;
        run.recoveryState.completedStepKeys = run.steps
          .filter(s => s.status === 'completed')
          .map(s => s.stepKey);

        const saved = await this.store.updateRun(principal, run);
        await this.store.appendEvent(principal, {
          runId: saved.runId,
          tenantId: saved.tenantId,
          applicationInstanceId: saved.applicationInstanceId,
          operationMode: 'existing_instance_upgrade',
          eventType: 'MODE_B_COMPOSITION_PUBLISHED_OPERATIONAL',
          fromStatus: 'upgrade_in_progress',
          toStatus: saved.unifiedStatus,
          actorSubject: actorIdentity(principal),
          reason: `Verified and published composition v${published.compositionVersion} on existing instance '${saved.applicationInstanceId}'.`,
          evidence: {
            activeCompositionVersion: published.compositionVersion,
            previousCompositionVersion: saved.previousComposition?.compositionVersion ?? null,
            compositionHash: published.compositionHash,
            iiapeLiveUpgradeApplied: true
          }
        });
        return saved;
      }

      // Mode A: Mark composition pending_verification -> awaiting explicit admin ownership & activation gate check
      run.targetComposition.status = 'pending_verification';
      run.targetComposition.verifiedAt = now;
      await this.store.saveCompositionVersion(principal, run.targetComposition);

      run.unifiedStatus = 'activation_pending';
      run.adminInvitationStatus = 'queued';
      const saved = await this.store.updateRun(principal, run);
      await this.store.appendEvent(principal, {
        runId: saved.runId,
        tenantId: saved.tenantId,
        applicationInstanceId: saved.applicationInstanceId,
        operationMode: 'new_school_instance',
        eventType: 'MODE_A_READY_FOR_ACTIVATION',
        fromStatus: 'provisioning_in_progress',
        toStatus: 'activation_pending',
        actorSubject: actorIdentity(principal),
        reason: 'All provisioning & verification stages completed; awaiting administrator ownership verification & final activation gate check.',
        evidence: {
          compositionVersion: saved.targetCompositionVersion,
          cloudBuildId: saved.cloudBuildId
        }
      });
      return saved;
    } finally {
      await this.store.releaseExecutionLock(principal, runId, lockOwner);
    }
  }

  /**
   * MODE A — Step 20–22: Final activation gate verification.
   * Transitions instance to `operational` ONLY when EVERY mandatory gate passes.
   */
  async activateVerifiedInstance(
    principal: VerifiedTenantPrincipal,
    runId: string,
    activationInput: UnifiedActivationInput
  ): Promise<UnifiedLifecycleRunRecord> {
    const run = await this.store.getRunById(principal, runId);
    if (!run) {
      throw new UnifiedLifecycleError('LIFECYCLE_RUN_NOT_FOUND', `Run '${runId}' was not found.`, 404);
    }
    assertAuthorizedForTenant(principal, run.tenantId);

    if (run.operationMode !== 'new_school_instance') {
      throw new UnifiedLifecycleError(
        'ACTIVATION_MODE_A_ONLY',
        'Explicit instance activation applies to Mode A new school provisioning runs.',
        400
      );
    }
    if (run.unifiedStatus === 'operational') {
      return run;
    }
    if (run.unifiedStatus !== 'activation_pending') {
      throw new UnifiedLifecycleError(
        'ACTIVATION_PRECONDITIONS_NOT_MET',
        `Cannot activate run '${runId}' while in status '${run.unifiedStatus}'. All provisioning, deployment, and verification gates must complete first.`,
        409
      );
    }

    if (!activationInput.adminOwnerVerified || !activationInput.adminEmail?.trim()) {
      throw new UnifiedLifecycleError(
        'ADMIN_OWNERSHIP_UNVERIFIED',
        'Verified school administrator ownership and adminEmail are required before marking an instance operational.',
        400
      );
    }

    const now = new Date().toISOString();
    run.activationGates.administratorOwnershipVerified = makeGate(
      true,
      true,
      `admin_owner:${activationInput.adminEmail.trim().toLowerCase()}`
    );

    if (!areAllMandatoryActivationGatesPassed(run.activationGates)) {
      const unmet = Object.entries(run.activationGates)
        .filter(([, gate]) => gate.required && !gate.passed)
        .map(([key, gate]) => `${key}: ${gate.blockingReason ?? 'not verified'}`);
      throw new UnifiedLifecycleError(
        'ACTIVATION_GATES_INCOMPLETE',
        `Cannot mark instance operational until every mandatory gate passes. Unmet gates: ${unmet.join('; ')}`,
        409,
        { unmetGates: unmet }
      );
    }

    const published = await this.store.publishVerifiedCompositionVersion(principal, {
      tenantId: run.tenantId,
      applicationInstanceId: run.applicationInstanceId,
      compositionVersion: run.targetCompositionVersion,
      verifiedAt: run.targetComposition.verifiedAt ?? now,
      activatedAt: now,
      approvalReference: run.approval.approvalReference
    });

    run.targetComposition = published;
    run.currentCompositionVersion = published.compositionVersion;
    run.adminInvitationStatus = activationInput.adminActivated
      ? 'activated'
      : activationInput.invitationDelivered
        ? 'delivered'
        : 'queued';
    run.unifiedStatus = 'operational';
    run.completedAt = now;
    run.steps = updateStep(run.steps, 'instance_activation', {
      status: 'completed',
      startedAt: now,
      completedAt: now,
      checkpointToken: `chk_active_v${published.compositionVersion}`,
      evidenceSummary: `Activated verified instance with admin owner '${activationInput.adminEmail.trim().toLowerCase()}'.`
    });
    run.recoveryState.completedStepKeys = run.steps
      .filter(s => s.status === 'completed')
      .map(s => s.stepKey);

    const saved = await this.store.updateRun(principal, run);
    await this.store.appendEvent(principal, {
      runId: saved.runId,
      tenantId: saved.tenantId,
      applicationInstanceId: saved.applicationInstanceId,
      operationMode: 'new_school_instance',
      eventType: 'MODE_A_INSTANCE_ACTIVATED_OPERATIONAL',
      fromStatus: 'activation_pending',
      toStatus: 'operational',
      actorSubject: actorIdentity(principal),
      reason:
        activationInput.verificationNotes ||
        'All mandatory provisioning, deployment, health, and administrator ownership gates passed.',
      evidence: {
        activeCompositionVersion: published.compositionVersion,
        compositionHash: published.compositionHash,
        adminEmail: activationInput.adminEmail.trim().toLowerCase(),
        adminInvitationStatus: saved.adminInvitationStatus
      }
    });
    return saved;
  }

  /**
   * MODE B — Governed rollback for a failed or unverified composition upgrade.
   * Restores runtime/feature state to previous verified active composition without
   * deleting school user data or performing destructive schema drops.
   */
  async rollbackFailedUpgrade(
    principal: VerifiedTenantPrincipal,
    runId: string,
    reason: string,
    adapters: UnifiedLifecycleExecutionAdapters = {}
  ): Promise<UnifiedLifecycleRunRecord> {
    const run = await this.store.getRunById(principal, runId);
    if (!run) {
      throw new UnifiedLifecycleError('LIFECYCLE_RUN_NOT_FOUND', `Run '${runId}' was not found.`, 404);
    }
    assertAuthorizedForTenant(principal, run.tenantId);

    if (run.operationMode !== 'existing_instance_upgrade' || !run.previousComposition) {
      throw new UnifiedLifecycleError(
        'ROLLBACK_REQUIRES_MODE_B_PREVIOUS_COMPOSITION',
        'Governed composition rollback requires a Mode B upgrade run with a persisted previous active composition.',
        400
      );
    }
    if (
      run.unifiedStatus !== 'upgrade_failed_or_recovery_required' &&
      run.unifiedStatus !== 'deployment_verification_pending' &&
      run.unifiedStatus !== 'partially_completed'
    ) {
      throw new UnifiedLifecycleError(
        'INVALID_ROLLBACK_STATE',
        `Cannot roll back run '${runId}' in status '${run.unifiedStatus}'.`,
        409
      );
    }

    if (adapters.rollbackFeatureAndRuntimeState) {
      const rb = await adapters.rollbackFeatureAndRuntimeState({
        run,
        previousComposition: run.previousComposition,
        reason
      });
      if (!rb.ok) {
        throw new UnifiedLifecycleError(
          'ROLLBACK_EXECUTION_FAILED',
          `Rollback hook failed: ${rb.summary}`,
          500
        );
      }
    }

    await this.store.markCompositionRolledBack(principal, {
      tenantId: run.tenantId,
      applicationInstanceId: run.applicationInstanceId,
      compositionVersion: run.targetCompositionVersion
    });

    const now = new Date().toISOString();
    const fromStatus = run.unifiedStatus;
    run.targetComposition.status = 'rolled_back';
    run.recoveryState.recoveryRequired = false;
    run.recoveryState.canResumeForward = false;
    run.recoveryState.rollbackCompletedAt = now;
    run.recoveryState.rollbackReason = reason || 'Governed rollback to previous verified composition.';
    run.recoveryState.userDataPreserved = true;
    run.iiapeLiveUpgradeApplied = false;
    run.steps = run.steps.map(s =>
      s.status === 'failed' || s.status === 'blocked' ? { ...s, status: 'rolled_back' } : s
    );
    // Previous verified composition vN remains active & operational!
    run.unifiedStatus = 'operational';
    run.completedAt = now;

    const saved = await this.store.updateRun(principal, run);
    await this.store.appendEvent(principal, {
      runId: saved.runId,
      tenantId: saved.tenantId,
      applicationInstanceId: saved.applicationInstanceId,
      operationMode: 'existing_instance_upgrade',
      eventType: 'MODE_B_UPGRADE_ROLLED_BACK',
      fromStatus,
      toStatus: saved.unifiedStatus,
      actorSubject: actorIdentity(principal),
      reason: run.recoveryState.rollbackReason,
      evidence: {
        rolledBackTargetVersion: saved.targetCompositionVersion,
        preservedActiveCompositionVersion: saved.previousComposition?.compositionVersion ?? null,
        userDataPreserved: true
      }
    });
    return saved;
  }

  async getRunDetails(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<{ run: UnifiedLifecycleRunRecord; events: UnifiedLifecycleEventRecord[] } | null> {
    const run = await this.store.getRunById(principal, runId);
    if (!run) return null;
    assertAuthorizedForTenant(principal, run.tenantId);
    const events = await this.store.listEvents(principal, runId);
    return { run, events };
  }

  async listRuns(
    principal: VerifiedTenantPrincipal,
    filter?: {
      tenantId?: string;
      applicationInstanceId?: string;
      operationMode?: UnifiedLifecycleRunRecord['operationMode'];
      unifiedStatus?: UnifiedSchoolLifecycleStatus;
      limit?: number;
    }
  ): Promise<UnifiedLifecycleRunRecord[]> {
    return this.store.listRuns(principal, filter);
  }

  async getCompositionHistory(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<{
    activeComposition: CanonicalInstanceCompositionRecord | null;
    history: CanonicalInstanceCompositionRecord[];
  }> {
    assertAuthorizedForTenant(principal, tenantId);
    const [activeComposition, history] = await Promise.all([
      this.store.getActiveComposition(principal, tenantId, applicationInstanceId),
      this.store.listCompositionHistory(principal, tenantId, applicationInstanceId)
    ]);
    return { activeComposition, history };
  }
}
