/**
 * Curriculum Feature Intelligence and Provisioning Readiness Engine (CFIPRE)
 * Authoritative Shared Type Contracts
 *
 * Consolidates:
 *  - F0 Mandatory Foundation + 15-Feature Canonical Curriculum Flow Business Inventory (F1–F15)
 *  - Independent sub-capability governance under F15 (campus_logistics)
 *  - Full F1–F17 -> 15-feature Canonical Refactoring Manifest & legacy alias preservation
 *  - Multi-application, application-suite, feature-suite, individual, and NL discovery composition
 *  - Authoritative evidence-based readiness with evidence freshness/expiry
 *  - Immutable SHA-256 Provisioning Contracts & PIAM approval binding
 *  - Controlled Shell Script Execution Registry & Orchestration Lifecycle
 *  - PostgreSQL Migration Planning, Target Resolution & Execution Evidence
 *  - Central IAM Ownership + SIRAT + CF-HR Activation Verification & Lifecycle Reconciliation
 */

import type {
  CanonicalApplicationId,
  CanonicalCentralServiceId,
  CanonicalFeatureOrFoundationId,
  CanonicalFeatureSuiteId
} from './canonicalSchoolFeatureArchitecture';
import type { DeploymentTargetOption, InstanceArchitectureProfile } from '../../../src/types/iiapEngine';

// ============================================================================
// PART 4 — 15-FEATURE CANONICAL BUSINESS INVENTORY + F0 MANDATORY FOUNDATION
// ============================================================================

export const CFIPRE_FOUNDATION_ID = 'school_instance_iam' as const;

export const CFIPRE_15_CANONICAL_FEATURE_IDS = [
  'school_administration',
  'student_guardian_management',
  'cf_hr',
  'attendance_punctuality',
  'curriculum_intelligence',
  'lesson_planning_delivery',
  'question_bank_assessment',
  'secure_cbt',
  'adaptive_learning_remedial',
  'academic_records_reporting',
  'school_finance',
  'parent_guardian_engagement',
  'school_communications',
  'gate_security_pickup',
  'campus_logistics'
] as const;

export type Cfipre15FeatureId = typeof CFIPRE_15_CANONICAL_FEATURE_IDS[number];
export type CfipreCanonicalId = typeof CFIPRE_FOUNDATION_ID | Cfipre15FeatureId;

export const CAMPUS_LOGISTICS_CAPABILITY_IDS = [
  'digital_library',
  'boarding_hostel',
  'school_transport',
  'central_vehicle_tracking_integration'
] as const;

export type CampusLogisticsCapabilityId = typeof CAMPUS_LOGISTICS_CAPABILITY_IDS[number];

export const CFIPRE_APPLICATION_SUITE_IDS = [
  'suite_school_digital_platform',
  'suite_sovereign_assessment_campus',
  'suite_complete_education_enterprise'
] as const;

export type CfipreApplicationSuiteId = typeof CFIPRE_APPLICATION_SUITE_IDS[number];

export type CfipreResourceClassification =
  | 'mandatory_foundation'
  | 'school_owned_reusable_feature'
  | 'centrally_operated_shared_service'
  | 'external_service_provider'
  | 'infrastructure_resource';

export type CfipreLifecycleStage =
  | 'registered'
  | 'schema_ready'
  | 'api_ready'
  | 'ui_ready'
  | 'security_verified'
  | 'storage_verified'
  | 'template_verified'
  | 'integration_verified'
  | 'readiness_verified'
  | 'provisionable'
  | 'deprecated'
  | 'retired';

export interface CfipreSubCapabilityDefinition {
  readonly capabilityId: CampusLogisticsCapabilityId;
  readonly parentFeatureId: 'campus_logistics';
  readonly displayName: string;
  readonly legacyFeatureIds: readonly string[];
  readonly templateId: string;
  readonly templateVersion: string;
  readonly independentlyConfigurable: true;
  readonly independentlyReadinessEvaluable: true;
  readonly mandatoryDependencies: readonly CfipreCanonicalId[];
  readonly optionalSharedServices: readonly CanonicalCentralServiceId[];
  readonly migrationVersions: readonly number[];
  readonly apiPrefixes: readonly string[];
  readonly permissions: readonly string[];
  readonly scriptIds: readonly string[];
  readonly defaultEnabled: boolean;
  readonly notes: string;
}

export interface Cfipre15FeatureDefinition {
  readonly code: `F${number}`;
  readonly featureId: CfipreCanonicalId;
  readonly displayName: string;
  readonly classification: 'mandatory_foundation' | 'school_owned_reusable_feature';
  readonly owningApplicationId: CanonicalApplicationId;
  readonly supportedApplications: readonly CanonicalApplicationId[];
  readonly owningEngine: string;
  readonly templateId: string;
  readonly templateVersion: string;
  readonly underlyingCanonical17Ids: readonly CanonicalFeatureOrFoundationId[];
  readonly legacyAliases: readonly string[];
  readonly mandatoryDependencies: readonly CfipreCanonicalId[];
  readonly optionalDependencies: readonly CfipreCanonicalId[];
  readonly incompatibleWith: readonly CfipreCanonicalId[];
  readonly requiredSharedServices: readonly CanonicalCentralServiceId[];
  readonly optionalSharedServices: readonly CanonicalCentralServiceId[];
  readonly migrationVersions: readonly number[];
  readonly apiPrefixes: readonly string[];
  readonly databaseTables: readonly string[];
  readonly scriptIds: readonly string[];
  readonly permissions: readonly string[];
  readonly keywords: readonly string[];
  readonly subCapabilities?: readonly CfipreSubCapabilityDefinition[];
  readonly independentSchoolOwnedData: boolean;
  readonly description: string;
}

export interface CanonicalRefactoringManifestEntry {
  readonly oldFeatureId: string;
  readonly oldCode: string;
  readonly newCanonicalFeatureId: CfipreCanonicalId;
  readonly newCode: `F${number}`;
  readonly childCapabilityId: CampusLogisticsCapabilityId | null;
  readonly oldTemplateId: string;
  readonly newTemplateId: string;
  readonly affectedMigrations: readonly number[];
  readonly affectedApis: readonly string[];
  readonly affectedEngines: readonly string[];
  readonly affectedPermissions: readonly string[];
  readonly dataOwnershipImpact: string;
  readonly backwardCompatibilityPolicy: 'preserved_alias_and_dual_resolution' | 'parent_feature_with_independent_child_capability';
  readonly deprecationVersion: string;
  readonly existingInstanceMigrationPolicy: string;
}

// ============================================================================
// PART 5 — APPLICATION, DISCOVERY, COMPOSITION & READINESS INTELLIGENCE
// ============================================================================

export interface CfipreApplicationDefinition {
  readonly applicationId: CanonicalApplicationId;
  readonly displayName: string;
  readonly version: string;
  readonly provisionable: boolean;
  readonly requiresSchoolInstanceFoundationF0: boolean;
  readonly supportedDeploymentTargets: readonly DeploymentTargetOption[];
  readonly compatibleWithApplications: readonly CanonicalApplicationId[];
  readonly incompatibleWithApplications: readonly CanonicalApplicationId[];
  readonly defaultFeatureIds: readonly CfipreCanonicalId[];
  readonly supportedFeatureIds: readonly CfipreCanonicalId[];
  readonly templateIds: readonly string[];
  readonly owningEngine: string;
  readonly description: string;
}

export interface CfipreApplicationSuiteDefinition {
  readonly suiteId: CfipreApplicationSuiteId;
  readonly displayName: string;
  readonly version: string;
  readonly applicationIds: readonly CanonicalApplicationId[];
  readonly includedFeatureSuites: readonly CanonicalFeatureSuiteId[];
  readonly includedFeatures: readonly Cfipre15FeatureId[];
  readonly description: string;
}

export interface CfipreNaturalLanguageDiscoveryRequest {
  readonly query: string;
  readonly preferredApplicationId?: CanonicalApplicationId;
}

export interface CfipreNaturalLanguageMatch {
  readonly featureId: CfipreCanonicalId;
  readonly code: `F${number}`;
  readonly displayName: string;
  readonly subCapabilityIds: readonly CampusLogisticsCapabilityId[];
  readonly matchedKeywords: readonly string[];
  readonly confidence: number;
  readonly reason: string;
}

export interface CfipreNaturalLanguageDiscoveryResult {
  readonly query: string;
  readonly recommendedApplications: readonly CanonicalApplicationId[];
  readonly matchedFeatures: readonly CfipreNaturalLanguageMatch[];
  readonly recommendedSuites: readonly CanonicalFeatureSuiteId[];
  readonly unresolvedTerms: readonly string[];
}

export interface CfipreCompositionRequest {
  readonly applicationId?: CanonicalApplicationId;
  readonly applicationIds?: readonly CanonicalApplicationId[];
  readonly applicationSuites?: readonly CfipreApplicationSuiteId[];
  readonly featureSuites?: readonly CanonicalFeatureSuiteId[];
  readonly features?: readonly string[];
  readonly campusLogisticsCapabilities?: readonly CampusLogisticsCapabilityId[];
  readonly naturalLanguageRequest?: string;
  readonly includeOptionalSuiteFeatures?: readonly string[];
  readonly allowPartialReadySubset?: boolean;
  readonly customDependencyOverrides?: Readonly<Record<string, readonly string[]>>;
  readonly customConflictOverrides?: Readonly<Record<string, readonly string[]>>;
}

export interface CfipreResolvedTemplateBinding {
  readonly templateId: string;
  readonly templateVersion: string;
  readonly featureId: CfipreCanonicalId;
  readonly subCapabilityId?: CampusLogisticsCapabilityId;
  readonly applicationId: CanonicalApplicationId;
  readonly verifiedOnDisk: boolean;
}

export interface CfipreCompositionResult {
  readonly valid: boolean;
  readonly resolvedApplications: readonly CanonicalApplicationId[];
  readonly mandatoryFoundation: typeof CFIPRE_FOUNDATION_ID | null;
  readonly resolvedFeatures: readonly CfipreCanonicalId[];
  readonly resolvedCampusLogisticsCapabilities: readonly CampusLogisticsCapabilityId[];
  readonly installOrder: readonly CfipreCanonicalId[];
  readonly autoIncludedDependencies: readonly CfipreCanonicalId[];
  readonly deduplicatedInputs: readonly string[];
  readonly legacyAliasResolutions: ReadonlyArray<{
    readonly inputId: string;
    readonly canonicalFeatureId: CfipreCanonicalId;
    readonly childCapabilityId: CampusLogisticsCapabilityId | null;
  }>;
  readonly resolvedTemplates: readonly CfipreResolvedTemplateBinding[];
  readonly requiredSharedServices: readonly CanonicalCentralServiceId[];
  readonly optionalSharedServices: readonly CanonicalCentralServiceId[];
  readonly requiredMigrations: readonly number[];
  readonly requiredScripts: readonly string[];
  readonly circularDependencies: readonly (readonly string[])[];
  readonly conflicts: ReadonlyArray<{
    readonly left: string;
    readonly right: string;
    readonly reason: string;
  }>;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export type CfipreReadinessStatus =
  | 'ready'
  | 'ready_with_degraded_optional'
  | 'partial_subset_ready'
  | 'blocked';

export interface CfipreReadinessBlocker {
  readonly blockerId: string;
  readonly code:
    | 'UNREGISTERED_FEATURE'
    | 'UNAVAILABLE_MANDATORY_DEPENDENCY'
    | 'MISSING_TEMPLATE'
    | 'MISSING_MIGRATION'
    | 'MIGRATION_CHECKSUM_MISMATCH'
    | 'MISSING_API_CAPABILITY'
    | 'STALE_ACCEPTANCE_EVIDENCE'
    | 'UNAVAILABLE_SHARED_SERVICE'
    | 'SECURITY_EVIDENCE_MISSING'
    | 'STORAGE_EVIDENCE_MISSING'
    | 'UNPROVISIONABLE_APPLICATION'
    | 'INCOMPATIBLE_COMPOSITION';
  readonly severity: 'blocking' | 'optional_degraded';
  readonly featureId: string;
  readonly subCapabilityId?: CampusLogisticsCapabilityId;
  readonly dimension: string;
  readonly message: string;
  readonly remediation: string;
}

export interface CfipreEvidenceCheck {
  readonly evidenceId: string;
  readonly featureId: string;
  readonly dimension:
    | 'template'
    | 'migration'
    | 'migration_checksum'
    | 'api_capability'
    | 'security'
    | 'storage'
    | 'shared_service'
    | 'acceptance_tests';
  readonly passed: boolean;
  readonly verifiedAt: string;
  readonly expiresAt: string;
  readonly fresh: boolean;
  readonly sha256: string;
  readonly summary: string;
}

export interface CfipreReadinessAssessment {
  readonly assessmentId: string;
  readonly evaluatedAt: string;
  readonly status: CfipreReadinessStatus;
  readonly provisionable: boolean;
  readonly composition: CfipreCompositionResult;
  readonly readyFeatures: readonly CfipreCanonicalId[];
  readonly blockedFeatures: readonly string[];
  readonly optionalBlockedFeatures: readonly string[];
  readonly eligibleSubsetFeatures: readonly CfipreCanonicalId[];
  readonly evidence: readonly CfipreEvidenceCheck[];
  readonly evidenceHashes: Readonly<Record<string, string>>;
  readonly blockers: readonly CfipreReadinessBlocker[];
  readonly sharedServiceStatuses: ReadonlyArray<{
    readonly serviceId: CanonicalCentralServiceId;
    readonly status: 'available' | 'degraded' | 'unavailable' | 'planned_deferred';
    readonly requiredBy: readonly string[];
  }>;
}

// ============================================================================
// PART 6 — CONTROLLED SHELL SCRIPT EXECUTION REGISTRY & ORCHESTRATOR
// ============================================================================

export type CfipreScriptCategory =
  | 'database_migration'
  | 'database_provisioning'
  | 'storage_provisioning'
  | 'authentication_provisioning'
  | 'feature_provisioning'
  | 'infrastructure_verification'
  | 'gcp_foundation_apply'
  | 'textbook_database_ops';

export type CfipreScriptLifecycleState =
  | 'REGISTERED'
  | 'VALIDATED'
  | 'APPROVED'
  | 'QUEUED'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'SUCCEEDED'
  | 'BLOCKED'
  | 'FAILED'
  | 'RETRY_PENDING'
  | 'CANCELLED'
  | 'ROLLBACK_PENDING'
  | 'RECOVERY_REQUIRED';

export interface CfipreScriptArgumentSpec {
  readonly name: string;
  readonly position?: number;
  readonly flag?: string;
  readonly type: 'uuid' | 'enum' | 'boolean_flag' | 'identifier';
  readonly required: boolean;
  readonly allowedValues?: readonly string[];
  readonly pattern?: string;
  readonly description: string;
}

export interface CfipreScriptVerificationContract {
  readonly verifierId: string;
  readonly description: string;
  readonly requiresIndependentStateCheck: true;
  readonly expectedChecks: readonly string[];
}

export interface CfipreRegisteredScript {
  readonly scriptId: string;
  readonly name: string;
  readonly description: string;
  readonly repositoryPath: string;
  readonly version: string;
  readonly sha256Checksum: string;
  readonly owningEngine: string;
  readonly category: CfipreScriptCategory;
  readonly requiredRuntime: 'bash';
  readonly requiredOsTools: readonly string[];
  readonly requiredPermissions: readonly string[];
  readonly allowedExecutionIdentities: readonly string[];
  readonly requiredEnvVars: readonly string[];
  readonly optionalEnvVars: readonly string[];
  readonly secretManagerRefs: readonly string[];
  readonly argumentSchema: readonly CfipreScriptArgumentSpec[];
  readonly allowedDeploymentTargets: readonly DeploymentTargetOption[];
  readonly allowedIsolationStrategies: readonly string[];
  readonly supportsDryRun: boolean;
  readonly dryRunArgs: readonly string[];
  readonly idempotent: boolean;
  readonly timeoutMs: number;
  readonly retryPolicy: {
    readonly maxAttempts: number;
    readonly backoffMs: number;
  };
  readonly outputRedactionPatterns: readonly string[];
  readonly verificationContract: CfipreScriptVerificationContract;
  readonly requiresHumanApproval: boolean;
  readonly requiresPiamForProductionApply: boolean;
  readonly mutatesProductionInfrastructure: boolean;
  readonly rollbackInstructions: string;
}

export interface CfipreScriptExecutionRequest {
  readonly scriptId: string;
  readonly args?: readonly string[];
  readonly envOverrides?: Readonly<Record<string, string>>;
  readonly dryRun?: boolean;
  readonly executionIdentity: string;
  readonly deploymentTarget?: DeploymentTargetOption;
  readonly environment: 'ci' | 'staging' | 'production' | 'local';
  readonly idempotencyKey: string;
  readonly contractId?: string;
  readonly contractHash?: string;
  readonly piamApprovalId?: string;
  readonly timeoutMs?: number;
}

export interface CfipreScriptVerificationOutcome {
  readonly verified: boolean;
  readonly verifierId: string;
  readonly checkedAt: string;
  readonly checks: ReadonlyArray<{
    readonly check: string;
    readonly passed: boolean;
    readonly detail: string;
  }>;
  readonly summary: string;
}

export interface CfipreScriptExecutionRecord {
  readonly executionId: string;
  readonly scriptId: string;
  readonly scriptVersion: string;
  readonly scriptChecksum: string;
  readonly state: CfipreScriptLifecycleState;
  readonly dryRun: boolean;
  readonly executionIdentity: string;
  readonly environment: 'ci' | 'staging' | 'production' | 'local';
  readonly validatedArgs: readonly string[];
  readonly idempotencyKey: string;
  readonly contractId: string | null;
  readonly contractHash: string | null;
  readonly piamApprovalId: string | null;
  readonly exitCode: number | null;
  readonly stdoutRedacted: string;
  readonly stderrRedacted: string;
  readonly mutationsPerformed: boolean;
  readonly verification: CfipreScriptVerificationOutcome | null;
  readonly reconciliationNote: string | null;
  readonly attemptCount: number;
  readonly startedAt: string;
  readonly completedAt: string | null;
}

// ============================================================================
// PART 7 — DATABASE MIGRATION PLANNING & EXECUTION INTEGRATION
// ============================================================================

export interface CfipreMigrationTargetResolution {
  readonly resolved: boolean;
  readonly sourceEnvVar: 'MIGRATION_DATABASE_URL' | 'DATABASE_URL' | 'none';
  readonly targetIdentifier: string | null;
  readonly contractTargetMatched: boolean;
  readonly error?: string;
}

export interface CfipreMigrationPlanItem {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly requiredByFeatures: readonly string[];
  readonly currentStatus: 'pending' | 'applied' | 'running' | 'failed' | 'checksum_mismatch';
}

export interface CfipreMigrationPlan {
  readonly planId: string;
  readonly createdAt: string;
  readonly targetIdentifier: string;
  readonly sourceEnvVar: 'MIGRATION_DATABASE_URL' | 'DATABASE_URL' | 'none';
  readonly requestedFeatures: readonly string[];
  readonly totalDiscoveredMigrations: number;
  readonly orderedMigrations: readonly CfipreMigrationPlanItem[];
  readonly pendingMigrations: readonly CfipreMigrationPlanItem[];
  readonly checksumMismatches: readonly CfipreMigrationPlanItem[];
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export interface CfipreMigrationExecutionRecord {
  readonly executionId: string;
  readonly planId: string;
  readonly contractId: string | null;
  readonly targetIdentifier: string;
  readonly dryRun: boolean;
  readonly executionIdentity: string;
  readonly idempotencyKey: string;
  readonly status: 'planned' | 'dry_run_succeeded' | 'succeeded' | 'failed' | 'reconciled' | 'blocked';
  readonly appliedVersions: readonly number[];
  readonly skippedVersions: readonly number[];
  readonly failedVersion: number | null;
  readonly rlsVerified: boolean;
  readonly forcedRlsVerified: boolean;
  readonly error: string | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
}

// ============================================================================
// PART 13, 14, 15 — IMMUTABLE PROVISIONING CONTRACT, PIAM & EXECUTION
// ============================================================================

export type CfiprePrivilegedOperationType =
  | 'gcp_project_creation'
  | 'cloud_billing_association'
  | 'privileged_payment_provider_onboarding'
  | 'production_infrastructure_apply';

export interface CfipreProvisioningContractV1 {
  readonly schemaVersion: 'cfipre-contract/v1';
  readonly contractId: string;
  readonly contractVersion: number;
  readonly requestId: string;
  readonly customerId: string;
  readonly organizationId: string;
  readonly schoolId: string;
  readonly tenantId: string;
  readonly applicationInstanceId: string;
  readonly selectedApplications: ReadonlyArray<{
    readonly applicationId: CanonicalApplicationId;
    readonly version: string;
  }>;
  readonly selectedFeatures: ReadonlyArray<{
    readonly featureId: CfipreCanonicalId;
    readonly version: string;
    readonly subCapabilities?: readonly CampusLogisticsCapabilityId[];
  }>;
  readonly resolvedDependencies: readonly CfipreCanonicalId[];
  readonly templateBindings: readonly CfipreResolvedTemplateBinding[];
  readonly mandatoryFoundationVersion: string | null;
  readonly cfHrVersion: string | null;
  readonly sharedServiceEntitlements: readonly CanonicalCentralServiceId[];
  readonly architectureProfile: InstanceArchitectureProfile;
  readonly databaseStrategy: InstanceArchitectureProfile['databaseStrategy'];
  readonly storageStrategy: InstanceArchitectureProfile['storageStrategy'];
  readonly deploymentTarget: DeploymentTargetOption;
  readonly region: string;
  readonly projectScope: {
    readonly projectId: string | null;
    readonly createNewProject: boolean;
    readonly billingAssociationRequired: boolean;
  };
  readonly domainRequirements: {
    readonly customDomainRequested: boolean;
    readonly hostname: string | null;
    readonly tlsRequired: boolean;
  };
  readonly runtimeIdentities: {
    readonly applicationRuntimeSa: string;
    readonly migrationWorkerSa: string;
    readonly scriptExecutorSa: string;
  };
  readonly secretManagerRefs: readonly string[];
  readonly requiredScripts: readonly string[];
  readonly requiredMigrations: readonly number[];
  readonly migrationTargetIdentifier: string;
  readonly requiredPermissions: readonly string[];
  readonly readinessAssessmentId: string;
  readonly evidenceHashes: Readonly<Record<string, string>>;
  readonly requiredPiamOperations: readonly CfiprePrivilegedOperationType[];
  readonly requiresHumanApproval: boolean;
  readonly idempotencyKey: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly issuer: string;
  readonly contractHash: string;
}

export interface CfipreActivationEvidenceBundle {
  readonly f0Provisioned: boolean;
  readonly siratAuthVerified: boolean;
  readonly schoolIsolationVerified: boolean;
  readonly localMembershipsVerified: boolean;
  readonly ownershipAssertionToken: string | null;
  readonly ownershipRecordRevoked?: boolean;
  readonly proprietorActivationCompleted: boolean;
  readonly principalAuthorityVerified: boolean;
  readonly ictAuthorityVerified: boolean;
  readonly databaseVerified: boolean;
  readonly storageVerified: boolean;
  readonly migrationsVerified: boolean;
  readonly featureAcceptanceVerified: boolean;
  readonly domainTlsVerified?: boolean;
}

export type CfipreProvisioningRunState =
  | 'REQUESTED'
  | 'PLANNED'
  | 'AWAITING_PIAM_APPROVAL'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'ACTIVE'
  | 'INACTIVE_FAILED'
  | 'BLOCKED'
  | 'SUSPENDED'
  | 'DECOMMISSIONED';

export interface CfipreExecutionStepRecord {
  readonly stepNumber: number;
  readonly stepName: string;
  readonly owningEngine: string;
  readonly executionIdentity: string;
  readonly approvalRequired: boolean;
  readonly idempotencyKey: string;
  readonly status: 'pending' | 'succeeded' | 'failed' | 'blocked' | 'skipped';
  readonly verificationEvidence: string | null;
  readonly error: string | null;
}

export interface CfipreProvisioningRun {
  readonly runId: string;
  readonly requestId: string;
  readonly contractId: string;
  readonly contractVersion: number;
  readonly contractHash: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly idempotencyKey: string;
  readonly state: CfipreProvisioningRunState;
  readonly active: boolean;
  readonly provisionedResourceKeys: readonly string[];
  readonly piamApprovalId: string | null;
  readonly piamVerified: boolean;
  readonly steps: readonly CfipreExecutionStepRecord[];
  readonly blockers: readonly string[];
  readonly failureReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}
