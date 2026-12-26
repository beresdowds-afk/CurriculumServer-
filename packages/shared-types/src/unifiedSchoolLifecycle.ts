/**
 * Canonical Shared Types for the Unified End-to-End School Instance
 * Provisioning (Mode A) and Composition Upgrade (Mode B) Lifecycle.
 *
 * Single source of truth shared across backend orchestrator, delta engine,
 * PostgreSQL lifecycle repository, production API routes, and frontend UI.
 */

import type {
  CanonicalApplicationId,
  CanonicalFeatureOrFoundationId,
  CanonicalFeatureSuiteId,
  ProvisioningCompositionModel
} from './canonicalSchoolFeatureArchitecture';

export type SchoolApplicationDatabaseStrategy =
  | 'shared_schema_isolated'
  | 'dedicated_database'
  | 'dedicated_customer_gcp_project';

export type SchoolStorageStrategy =
  | 'central_cloud_storage_tenant_prefix'
  | 'dedicated_gcp_bucket'
  | 'platform_storage'
  | 'private_drive'
  | 'hybrid';

export const UNIFIED_SCHOOL_LIFECYCLE_STATUSES = [
  'draft_composition',
  'submitted_request',
  'awaiting_commercial_authorization',
  'awaiting_internal_approval',
  'readiness_blocked',
  'provisioning_queued',
  'provisioning_in_progress',
  'partially_completed',
  'deployment_verification_pending',
  'activation_pending',
  'operational',
  'upgrade_pending',
  'upgrade_in_progress',
  'upgrade_failed_or_recovery_required'
] as const;

export type UnifiedSchoolLifecycleStatus =
  (typeof UNIFIED_SCHOOL_LIFECYCLE_STATUSES)[number];

export type UnifiedLifecycleOperationMode =
  | 'new_school_instance'
  | 'existing_instance_upgrade';

export type CompositionRecordStatus =
  | 'draft'
  | 'pending_verification'
  | 'active'
  | 'superseded'
  | 'rolled_back';

export type UnifiedDatabaseProvider = 'supabase_postgres' | 'cloud_sql_postgres';

export type UnifiedDeploymentTarget =
  | 'shared_cloud_run'
  | 'dedicated_cloud_run'
  | 'dedicated_gcp_project';

/**
 * Authoritative persisted composition model for a school application instance.
 * Every Mode A provisioning and Mode B composition upgrade produces and tracks
 * versioned instances of this contract.
 */
export interface CanonicalInstanceCompositionRecord {
  compositionRecordId: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  compositionVersion: number;
  previousCompositionVersion: number | null;
  applicationId: CanonicalApplicationId;
  applicationVersion: string;
  iiapeProfileId: string | null;
  iiapeProfileVersion: number | null;
  compositionModel: ProvisioningCompositionModel;
  selectedSuites: CanonicalFeatureSuiteId[];
  suiteVersions: Record<string, string>;
  mandatoryFoundationFeatures: CanonicalFeatureOrFoundationId[];
  selectedOptionalFeatures: CanonicalFeatureOrFoundationId[];
  resolvedFeatures: CanonicalFeatureOrFoundationId[];
  resolvedInstallOrder: CanonicalFeatureOrFoundationId[];
  featureVersions: Record<string, string>;
  childCapabilities: string[];
  optionalCapabilities: string[];
  configurationVersions: Record<string, string>;
  requiredMigrations: number[];
  centralServiceEntitlements: string[];
  deploymentArchitecture: UnifiedDeploymentTarget;
  databaseStrategy: SchoolApplicationDatabaseStrategy;
  databaseProvider: UnifiedDatabaseProvider;
  storageStrategy: SchoolStorageStrategy;
  compositionHash: string;
  approvalReference: string | null;
  commercialEntitlementReferences: string[];
  status: CompositionRecordStatus;
  verifiedAt: string | null;
  activatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CompositionFeatureDeltaActionType =
  | 'install'
  | 'configure'
  | 'upgrade'
  | 'retain'
  | 'disable'
  | 'deprovision';

export interface CompositionDeltaFeatureAction {
  featureId: CanonicalFeatureOrFoundationId;
  action: CompositionFeatureDeltaActionType;
  fromVersion: string | null;
  toVersion: string | null;
  installOrderIndex: number;
  isMandatoryFoundation: boolean;
  preservesSchoolUserData: true;
  dataRetentionPolicy: 'active_read_write' | 'preserve_tenant_data_read_locked';
  reason: string;
}

export interface CompositionDeltaInfrastructureChange {
  category:
    | 'database_architecture'
    | 'database_provider'
    | 'storage_architecture'
    | 'deployment_architecture'
    | 'central_service_entitlement'
    | 'gcp_project_isolation';
  fromValue: string;
  toValue: string;
  requiresCsIimeExecution: boolean;
  requiresPiamApproval: boolean;
  requiresCloudBuildDeployment: boolean;
  summary: string;
}

export interface CompositionDeltaCommercialImpact {
  addedSuites: CanonicalFeatureSuiteId[];
  removedSuites: CanonicalFeatureSuiteId[];
  addedFeatures: CanonicalFeatureOrFoundationId[];
  removedFeatures: CanonicalFeatureOrFoundationId[];
  addedCentralServices: string[];
  requiresEntitlementExpansion: boolean;
  requiresCommercialReauthorization: boolean;
  preservesExistingValidEntitlements: boolean;
  summary: string;
}

export interface CompositionDeltaPlan {
  deltaId: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  fromCompositionVersion: number;
  toCompositionVersion: number;
  fromCompositionHash: string;
  toCompositionHash: string;
  deltaHash: string;
  valid: boolean;
  noOp: boolean;
  blockingErrors: string[];
  warnings: string[];
  featureActions: CompositionDeltaFeatureAction[];
  featuresToInstall: CanonicalFeatureOrFoundationId[];
  featuresToConfigure: CanonicalFeatureOrFoundationId[];
  featuresToUpgrade: CanonicalFeatureOrFoundationId[];
  featuresToRetain: CanonicalFeatureOrFoundationId[];
  featuresToDisable: CanonicalFeatureOrFoundationId[];
  featuresToDeprovision: CanonicalFeatureOrFoundationId[];
  dependenciesToAdd: CanonicalFeatureOrFoundationId[];
  dependenciesToRetain: CanonicalFeatureOrFoundationId[];
  dependenciesSafeToRetire: CanonicalFeatureOrFoundationId[];
  childCapabilitiesToAdd: string[];
  childCapabilitiesToRetain: string[];
  childCapabilitiesToDisable: string[];
  migrationsToRun: number[];
  infrastructureChanges: CompositionDeltaInfrastructureChange[];
  deploymentChanges: string[];
  verificationRequirements: string[];
  rollbackAndRecoveryActions: string[];
  commercialImpact: CompositionDeltaCommercialImpact;
  requiresPiamApproval: boolean;
  piamTriggerReasons: string[];
  requiresCsIimeExecution: boolean;
  requiresCloudBuildDeployment: boolean;
  preservesTenantIdentity: true;
  preservesSchoolUserData: true;
  computedAt: string;
}

/**
 * Authoritative persisted instance snapshot required by Feature Intelligence
 * whenever evaluating an existing school instance (Mode B).
 */
export interface ExistingInstanceInspectionContext {
  applicationInstanceId: string;
  tenantId: string;
  schoolId: string;
  currentCompositionVersion: number;
  currentCompositionHash: string;
  currentApplicationVersion: string;
  installedFeatures: CanonicalFeatureOrFoundationId[];
  activeChildCapabilities: string[];
  appliedMigrations: number[];
  deploymentTarget: UnifiedDeploymentTarget;
  databaseStrategy: SchoolApplicationDatabaseStrategy;
  databaseProvider: UnifiedDatabaseProvider;
  storageStrategy: SchoolStorageStrategy;
  iiapeProfileId: string | null;
  iiapeProfileVersion: number | null;
  inspectedAt: string;
  source: 'persisted_database_state';
}

export interface ActivationGateStatus {
  required: boolean;
  passed: boolean;
  verifiedAt: string | null;
  evidenceReference: string | null;
  blockingReason: string | null;
}

export interface ActivationGateChecklist {
  compositionValidated: ActivationGateStatus;
  featureIntelligenceVerified: ActivationGateStatus;
  iiapeProfilePersisted: ActivationGateStatus;
  cfipreReadinessVerified: ActivationGateStatus;
  commercialAuthorizationVerified: ActivationGateStatus;
  piamApprovalVerified: ActivationGateStatus;
  csiimeExecutionVerified: ActivationGateStatus;
  databaseProvisionedAndVerified: ActivationGateStatus;
  migrationsVerified: ActivationGateStatus;
  storageVerified: ActivationGateStatus;
  siratAndCentralIamVerified: ActivationGateStatus;
  f0ScmeSecurityBoundaryVerified?: ActivationGateStatus;
  cloudBuildDeploymentVerified: ActivationGateStatus;
  postExecutionHealthVerified: ActivationGateStatus;
  administratorOwnershipVerified: ActivationGateStatus;
}

export type UnifiedLifecycleStepStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'rolled_back';

export interface UnifiedLifecycleStepRecord {
  stepKey: string;
  stepOrder: number;
  label: string;
  subsystem:
    | 'composition_engine'
    | 'feature_intelligence'
    | 'iiape'
    | 'cfipre'
    | 'commercial_entitlement'
    | 'piam'
    | 'csiime'
    | 'school_repository'
    | 'sirat_central_iam'
    | 'database_storage_messaging'
    | 'feature_lifecycle'
    | 'migrations'
    | 'cloud_build'
    | 'verification'
    | 'activation';
  status: UnifiedLifecycleStepStatus;
  startedAt: string | null;
  completedAt: string | null;
  checkpointToken: string | null;
  evidenceSummary: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  retryable: boolean;
}

export interface ExternalCommissioningRequirement {
  code: string;
  subsystem: 'gcp_cloud_build' | 'scme' | 'piam' | 'database' | 'sirat' | 'iam' | 'commercial';
  severity: 'blocking' | 'advisory';
  summary: string;
  actionRequired: string;
}

export interface UnifiedLifecycleRecoveryState {
  recoveryRequired: boolean;
  previousActiveCompositionVersion: number | null;
  previousActiveCompositionHash: string | null;
  failedStepKey: string | null;
  lastCompletedCheckpoint: string | null;
  completedStepKeys: string[];
  canResumeForward: boolean;
  canRollbackToPreviousVersion: boolean;
  rollbackCompletedAt: string | null;
  rollbackReason: string | null;
  userDataPreserved: true;
}

export interface UnifiedLifecycleApprovalRecord {
  required: boolean;
  piamRequired: boolean;
  piamTriggerReasons: string[];
  status: 'not_required' | 'pending' | 'approved' | 'rejected';
  requestedBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  approvalReference: string | null;
  rejectionReason: string | null;
}

export interface UnifiedLifecycleRunRecord {
  runId: string;
  operationMode: UnifiedLifecycleOperationMode;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  schoolName: string;
  idempotencyKey: string;
  requestHash: string;
  unifiedStatus: UnifiedSchoolLifecycleStatus;
  currentCompositionVersion: number | null;
  targetCompositionVersion: number;
  targetComposition: CanonicalInstanceCompositionRecord;
  previousComposition: CanonicalInstanceCompositionRecord | null;
  compositionDelta: CompositionDeltaPlan | null;
  iiapeProfileId: string | null;
  iiapeProfileVersion: number | null;
  iiapeLiveUpgradeApplied: boolean;
  csiimePlanId: string | null;
  csiimeExecutionId: string | null;
  cloudBuildId: string | null;
  cloudBuildRegion: string | null;
  commercialAuthorizationStatus: 'authorized' | 'awaiting_authorization' | 'blocked';
  commercialEntitlementReferences: string[];
  approval: UnifiedLifecycleApprovalRecord;
  activationGates: ActivationGateChecklist;
  steps: UnifiedLifecycleStepRecord[];
  blockers: ExternalCommissioningRequirement[];
  recoveryState: UnifiedLifecycleRecoveryState;
  adminInvitationStatus: 'not_sent' | 'queued' | 'delivered' | 'activated';
  attemptCount: number;
  lockOwner: string | null;
  lockAcquiredAt: string | null;
  lockExpiresAt: string | null;
  initiatedBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface UnifiedLifecycleEventRecord {
  eventId: string;
  runId: string;
  tenantId: string;
  applicationInstanceId: string;
  operationMode: UnifiedLifecycleOperationMode;
  eventType: string;
  fromStatus: UnifiedSchoolLifecycleStatus | null;
  toStatus: UnifiedSchoolLifecycleStatus;
  actorSubject: string;
  reason: string;
  evidence: Record<string, unknown>;
  createdAt: string;
}

export interface UnifiedDryRunEvaluationResult {
  dryRun: true;
  operationMode: UnifiedLifecycleOperationMode;
  mutatedState: false;
  valid: boolean;
  recommendedStatus: UnifiedSchoolLifecycleStatus;
  proposedComposition: CanonicalInstanceCompositionRecord;
  currentComposition: CanonicalInstanceCompositionRecord | null;
  compositionDelta: CompositionDeltaPlan | null;
  existingInstanceInspectionVerified: boolean;
  featureIntelligenceAllowed: boolean;
  featureIntelligenceErrors: string[];
  cfipreReadinessStatus: 'ready' | 'ready_with_warnings' | 'blocked';
  requiresPiamApproval: boolean;
  piamTriggerReasons: string[];
  blockers: ExternalCommissioningRequirement[];
  evaluatedAt: string;
}

/**
 * Helper to determine whether every mandatory gate in an ActivationGateChecklist
 * has passed. UI and API MUST never report `operational` unless this returns true.
 */
export function areAllMandatoryActivationGatesPassed(
  gates: ActivationGateChecklist
): boolean {
  const entries = Object.values(gates).filter((gate): gate is ActivationGateStatus => Boolean(gate));
  return entries.every(gate => !gate.required || gate.passed);
}

/**
 * Human-readable metadata for all 14 unified lifecycle states.
 */
export const UNIFIED_LIFECYCLE_STATUS_META: Record<
  UnifiedSchoolLifecycleStatus,
  {
    label: string;
    phase: 'pre_provisioning' | 'provisioning' | 'verification' | 'operational' | 'upgrade';
    tone: 'neutral' | 'info' | 'warning' | 'danger' | 'success';
    isOperational: boolean;
  }
> = {
  draft_composition: {
    label: 'Draft Composition',
    phase: 'pre_provisioning',
    tone: 'neutral',
    isOperational: false
  },
  submitted_request: {
    label: 'Submitted Request',
    phase: 'pre_provisioning',
    tone: 'info',
    isOperational: false
  },
  awaiting_commercial_authorization: {
    label: 'Awaiting Commercial Authorization',
    phase: 'pre_provisioning',
    tone: 'warning',
    isOperational: false
  },
  awaiting_internal_approval: {
    label: 'Awaiting Internal / PIAM Approval',
    phase: 'pre_provisioning',
    tone: 'warning',
    isOperational: false
  },
  readiness_blocked: {
    label: 'Readiness Blocked',
    phase: 'pre_provisioning',
    tone: 'danger',
    isOperational: false
  },
  provisioning_queued: {
    label: 'Provisioning Queued',
    phase: 'provisioning',
    tone: 'info',
    isOperational: false
  },
  provisioning_in_progress: {
    label: 'Provisioning In Progress',
    phase: 'provisioning',
    tone: 'info',
    isOperational: false
  },
  partially_completed: {
    label: 'Partially Completed (Recovery / Resume Required)',
    phase: 'provisioning',
    tone: 'warning',
    isOperational: false
  },
  deployment_verification_pending: {
    label: 'Deployment Verification Pending',
    phase: 'verification',
    tone: 'warning',
    isOperational: false
  },
  activation_pending: {
    label: 'Activation Pending',
    phase: 'verification',
    tone: 'warning',
    isOperational: false
  },
  operational: {
    label: 'Operational (Verified)',
    phase: 'operational',
    tone: 'success',
    isOperational: true
  },
  upgrade_pending: {
    label: 'Composition Upgrade Pending',
    phase: 'upgrade',
    tone: 'info',
    isOperational: false
  },
  upgrade_in_progress: {
    label: 'Composition Upgrade In Progress',
    phase: 'upgrade',
    tone: 'info',
    isOperational: false
  },
  upgrade_failed_or_recovery_required: {
    label: 'Upgrade Failed / Recovery Required',
    phase: 'upgrade',
    tone: 'danger',
    isOperational: false
  }
};
