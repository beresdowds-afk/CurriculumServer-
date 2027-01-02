/**
 * CFIPRE — Curriculum Flow Intelligent Provisioning & Readiness Engine
 * Shared TypeScript Contracts (Modules 1–15, Parts 1–17)
 *
 * Strictly imports and re-exports the single authoritative F0–F15 canonical feature
 * architecture from ./canonicalSchoolFeatureArchitecture.ts (zero duplicate inventories).
 */

import {
  CAMPUS_LOGISTICS_CAPABILITY_IDS,
  CANONICAL_FOUNDATION_ID,
  CANONICAL_SCHOOL_FEATURE_IDS,
  isCampusLogisticsCapabilityId,
  type CampusLogisticsCapabilityId,
  type CanonicalApplicationId,
  type CanonicalCentralServiceId,
  type CanonicalFeatureOrFoundationId,
  type CanonicalFeatureSuiteId,
  type CanonicalFoundationId,
  type CanonicalSchoolFeatureId
} from './canonicalSchoolFeatureArchitecture';
import type { DeploymentTargetOption, InstanceArchitectureProfile } from '../../../src/types/iiapEngine';
import type {
  SilReadinessAssessment,
  SilReadinessState
} from './schoolIntelligenceLayer';

// ============================================================================
// 1. CANONICAL F0 + 15-FEATURE BUSINESS INVENTORY (SINGLE SOURCE OF TRUTH)
// ============================================================================

export const CFIPRE_FOUNDATION_ID: CanonicalFoundationId = CANONICAL_FOUNDATION_ID;
export type CfipreFoundationId = CanonicalFoundationId;

/** Re-exported directly from canonicalSchoolFeatureArchitecture.ts (no duplicate F1–F15 list). */
export const CFIPRE_15_CANONICAL_FEATURE_IDS = CANONICAL_SCHOOL_FEATURE_IDS;

export type Cfipre15FeatureId = CanonicalSchoolFeatureId;
export type CfipreCanonicalId = CanonicalFeatureOrFoundationId;

export {
  CAMPUS_LOGISTICS_CAPABILITY_IDS,
  isCampusLogisticsCapabilityId,
  type CampusLogisticsCapabilityId
};

export type CfipreResourceClassification =
  | 'mandatory_foundation'
  | 'mandatory_platform_foundation'
  | 'school_owned_reusable_feature'
  | 'centrally_operated_shared_service'
  | 'external_service_provider'
  | 'infrastructure_resource';

export type CfipreApplicationSuiteId =
  | 'suite_school_digital_platform'
  | 'suite_sovereign_assessment_campus'
  | 'suite_complete_education_enterprise';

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

export interface CfipreSubCapabilityDefinition {
  readonly capabilityId: CampusLogisticsCapabilityId;
  readonly parentFeatureId: 'campus_logistics';
  readonly displayName: string;
  readonly legacyFeatureIds: readonly string[];
  readonly templateId: string;
  readonly templateVersion: string;
  readonly independentlyConfigurable: boolean;
  readonly independentlyReadinessEvaluable: boolean;
  readonly operationalStatus: 'provisionable' | 'readiness_gated_deferred';
  readonly mandatoryDependencies: readonly CfipreCanonicalId[];
  readonly requiredSharedServices: readonly CanonicalCentralServiceId[];
  readonly optionalSharedServices: readonly CanonicalCentralServiceId[];
  readonly migrationVersions: readonly number[];
  readonly apiPrefixes: readonly string[];
  readonly permissions: readonly string[];
  readonly scriptIds: readonly string[];
  readonly defaultEnabled: boolean;
  readonly notes: string;
}

export type CfipreCampusLogisticsSubCapability = CfipreSubCapabilityDefinition;

export interface Cfipre15FeatureDefinition {
  readonly code:
    | 'F0' | 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6' | 'F7'
    | 'F8' | 'F9' | 'F10' | 'F11' | 'F12' | 'F13' | 'F14' | 'F15' | 'F20' | 'F21';
  readonly featureId: CfipreCanonicalId;
  readonly displayName: string;
  readonly classification: CfipreResourceClassification;
  readonly owningApplicationId: CanonicalApplicationId;
  readonly supportedApplications: readonly CanonicalApplicationId[];
  readonly owningEngine: string;
  readonly templateId: string;
  readonly templateVersion: string;
  /** Authoritative canonical feature identity (matches featureId). */
  readonly canonicalFeatureId: CfipreCanonicalId;
  /** Historical F1–F17 predecessor identifiers preserved solely for audit/migration traceability. */
  readonly historicalCanonical17Ids: readonly string[];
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
  readonly newCode: Cfipre15FeatureDefinition['code'];
  readonly childCapabilityId: CampusLogisticsCapabilityId | null;
  readonly oldTemplateId: string;
  readonly newTemplateId: string;
  readonly affectedMigrations: readonly number[];
  readonly affectedApis: readonly string[];
  readonly affectedEngines: readonly string[];
  readonly affectedPermissions: readonly string[];
  readonly dataOwnershipImpact: string;
  readonly backwardCompatibilityPolicy:
    | 'preserved_alias_and_dual_resolution'
    | 'parent_feature_with_independent_child_capability';
  readonly deprecationVersion: string;
  readonly existingInstanceMigrationPolicy: string;
}

// ============================================================================
// 2. COMPOSITION, DISCOVERY & TEMPLATE RESOLUTION
// ============================================================================

export interface CfipreCompositionRequest {
  readonly applicationId?: CanonicalApplicationId;
  readonly applicationIds?: readonly CanonicalApplicationId[];
  readonly applicationSuites?: readonly CfipreApplicationSuiteId[];
  readonly featureSuites?: readonly CanonicalFeatureSuiteId[];
  readonly includeOptionalSuiteFeatures?: readonly Cfipre15FeatureId[];
  readonly optionalSuiteFeatures?: readonly Cfipre15FeatureId[];
  readonly features?: readonly string[];
  readonly campusLogisticsCapabilities?: readonly string[];
  readonly naturalLanguageRequest?: string;
  readonly allowPartialReadySubset?: boolean;
  /**
   * When false, retired/legacy aliases are rejected from direct provisioning.
   * Defaults to true for backwards-compatible resolution while recording warnings
   * and independentProvisioningProhibited=true.
   */
  readonly allowLegacyAliases?: boolean;
  /** Optional explicit feature entitlements (canonical or legacy IDs) for entitlement enforcement. */
  readonly entitledFeatures?: readonly string[];
  /** Optional explicit F15 child capability entitlements. */
  readonly entitledCampusLogisticsCapabilities?: readonly string[];
  /** Optional custom dependency overrides for testing circular/conflict resolution */
  readonly customDependencyOverrides?: Record<string, readonly string[]>;
  readonly customConflictOverrides?: Record<string, readonly string[]>;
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
  readonly mandatoryFoundation: CfipreFoundationId | null;
  readonly resolvedFeatures: readonly CfipreCanonicalId[];
  readonly resolvedCampusLogisticsCapabilities: readonly CampusLogisticsCapabilityId[];
  readonly installOrder: readonly CfipreCanonicalId[];
  readonly autoIncludedDependencies: readonly CfipreCanonicalId[];
  readonly deduplicatedInputs: readonly string[];
  readonly legacyAliasResolutions: ReadonlyArray<{
    readonly inputId: string;
    readonly canonicalFeatureId: CfipreCanonicalId;
    readonly childCapabilityId: CampusLogisticsCapabilityId | null;
    readonly independentProvisioningProhibited: boolean;
    readonly warning: string;
  }>;
  readonly resolvedTemplates: readonly CfipreResolvedTemplateBinding[];
  readonly requiredSharedServices: readonly CanonicalCentralServiceId[];
  readonly optionalSharedServices: readonly CanonicalCentralServiceId[];
  readonly requiredMigrations: readonly number[];
  readonly requiredScripts: readonly string[];
  readonly circularDependencies: readonly (readonly string[])[];
  readonly conflicts: ReadonlyArray<{ readonly left: string; readonly right: string; readonly reason: string }>;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export interface CfipreNaturalLanguageDiscoveryRequest {
  readonly query: string;
  readonly preferredApplicationId?: CanonicalApplicationId;
}

export interface CfipreNaturalLanguageMatch {
  readonly featureId: CfipreCanonicalId;
  readonly code: Cfipre15FeatureDefinition['code'];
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

// ============================================================================
// 3. AUTHORITATIVE READINESS & EVIDENCE FRESHNESS (MODULE 8)
// ============================================================================

export type CfipreReadinessStatus =
  | 'ready'
  | 'ready_with_degraded_optional'
  | 'partial_subset_ready'
  | 'blocked';

export type CfipreReadinessBlockerCode =
  | 'INCOMPATIBLE_COMPOSITION'
  | 'UNREGISTERED_FEATURE'
  | 'UNPROVISIONABLE_APPLICATION'
  | 'UNAVAILABLE_MANDATORY_DEPENDENCY'
  | 'CIRCULAR_DEPENDENCY'
  | 'MISSING_TEMPLATE'
  | 'MISSING_MIGRATION'
  | 'MIGRATION_CHECKSUM_MISMATCH'
  | 'MISSING_API_CAPABILITY'
  | 'SECURITY_EVIDENCE_MISSING'
  | 'STORAGE_EVIDENCE_MISSING'
  | 'MISSING_ACCEPTANCE_EVIDENCE'
  | 'STALE_ACCEPTANCE_EVIDENCE'
  | 'FAILED_ACCEPTANCE_EVIDENCE'
  | 'ACCEPTANCE_EVIDENCE_COMMIT_MISMATCH'
  | 'ACCEPTANCE_EVIDENCE_CHECKSUM_INVALID'
  | 'UNTRUSTED_ACCEPTANCE_EVIDENCE_SOURCE'
  | 'UNAVAILABLE_SHARED_SERVICE'
  | 'DEFERRED_CAPABILITY_REQUESTED'
  | 'CHILD_CAPABILITY_UNSUPPORTED'
  | 'ENTITLEMENT_DENIED'
  | 'SIL_NOT_CONFIGURED'
  | 'SIL_INVALID_CONFIG'
  | 'SIL_TENANT_MISMATCH'
  | 'SIL_ENTITLEMENT_INVALID'
  | 'SIL_AI_GATEWAY_UNAVAILABLE';

/**
 * Authoritative 9-state shared-service operational readiness taxonomy.
 * Never exposes secret values; static manifest flags cannot override live probe results.
 */
export type CfipreSharedServiceOperationalState =
  | 'not_implemented'
  | 'planned_deferred'
  | 'implemented'
  | 'internally_operational'
  | 'provider_credentials_configured'
  | 'connectivity_verified'
  | 'production_operational'
  | 'degraded'
  | 'unavailable';

export type CfipreEvidenceClass =
  | 'static_validation'
  | 'unit_test'
  | 'integration_test'
  | 'security_isolation_test'
  | 'database_migration_verification'
  | 'external_provider_verification'
  | 'e2e_acceptance_test';

export type CfipreAcceptanceEvidenceSource =
  | 'cloud_build_ci'
  | 'verified_ci_runner'
  | 'local_unverified'
  | 'manual_untrusted';

export interface CfipreCiAcceptanceEvidenceRecord {
  readonly evidenceId: string;
  readonly featureId: string;
  readonly suiteId?: string;
  readonly testName: string;
  readonly commitSha: string;
  readonly environment: 'ci' | 'staging' | 'production' | 'local';
  readonly executedAt: string;
  readonly result: 'passed' | 'failed' | 'skipped' | 'error';
  readonly passedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly checksum: string;
  readonly source: CfipreAcceptanceEvidenceSource;
  readonly validityPeriodMs: number;
  readonly evidenceClass: CfipreEvidenceClass;
}

export interface CfipreApiCapabilityVerificationItem {
  readonly featureId: string;
  readonly subCapabilityId?: CampusLogisticsCapabilityId;
  readonly declaredPrefix: string;
  readonly matchedCapabilityIds: readonly string[];
  readonly matchedMethods: readonly string[];
  readonly authProtected: boolean;
  readonly rbacProtected: boolean;
  readonly tenantScoped: boolean;
  readonly mountedInRouter: boolean | null;
  readonly verified: boolean;
  readonly detail: string;
}

export interface CfipreFeatureReadinessDimensions {
  readonly featureId: CfipreCanonicalId;
  readonly codeImplemented: boolean;
  readonly internallyOperational: boolean;
  readonly testVerified: boolean;
  readonly providerVerified: boolean;
  readonly productionReady: boolean;
  readonly acceptanceEvidenceStatus:
    | 'verified_ci'
    | 'missing'
    | 'stale'
    | 'failed'
    | 'commit_mismatch'
    | 'checksum_invalid'
    | 'untrusted_source'
    | 'not_required_legacy_mode';
}

export interface CfipreReadinessBlocker {
  readonly blockerId: string;
  readonly code: CfipreReadinessBlockerCode;
  readonly severity: 'blocking' | 'optional_degraded';
  readonly featureId: string;
  readonly subCapabilityId?: CampusLogisticsCapabilityId;
  readonly dimension:
    | 'composition'
    | 'template'
    | 'dependency'
    | 'migration'
    | 'migration_checksum'
    | 'api_capability'
    | 'security'
    | 'storage'
    | 'acceptance_tests'
    | 'shared_service'
    | 'entitlement'
    | 'school_intelligence_layer';
  readonly message: string;
  readonly remediation: string;
}

export interface CfipreEvidenceCheck {
  readonly evidenceId: string;
  readonly featureId: string;
  readonly subCapabilityId?: CampusLogisticsCapabilityId;
  readonly dimension:
    | 'template'
    | 'migration'
    | 'migration_checksum'
    | 'api_capability'
    | 'security'
    | 'storage'
    | 'acceptance_tests'
    | 'shared_service'
    | 'entitlement'
    | 'school_intelligence_layer';
  readonly passed: boolean;
  readonly verifiedAt: string;
  readonly expiresAt: string;
  readonly fresh: boolean;
  readonly sha256: string;
  readonly summary: string;
}

export interface CfipreChildCapabilityReadiness {
  readonly parentFeatureId: 'campus_logistics';
  readonly capabilityId: CampusLogisticsCapabilityId;
  readonly templateId: string;
  readonly templateVersion: string;
  readonly operationalStatus: 'provisionable' | 'readiness_gated_deferred';
  readonly status: 'ready' | 'blocked';
  readonly provisionable: boolean;
  readonly blockers: readonly CfipreReadinessBlocker[];
  readonly requiredSharedServices: readonly CanonicalCentralServiceId[];
  readonly optionalSharedServices: readonly CanonicalCentralServiceId[];
  readonly requiredMigrations: readonly number[];
}

export interface CfipreReadinessAssessment {
  readonly assessmentId: string;
  readonly evaluatedAt: string;
  readonly executionMode?: 'dry_run' | 'persistent_assessment';
  readonly sideEffects?: boolean;
  readonly commitSha?: string | null;
  readonly status: CfipreReadinessStatus;
  readonly provisionable: boolean;
  readonly composition: CfipreCompositionResult;
  readonly readyFeatures: readonly CfipreCanonicalId[];
  readonly blockedFeatures: readonly string[];
  readonly optionalBlockedFeatures: readonly string[];
  readonly eligibleSubsetFeatures: readonly CfipreCanonicalId[];
  /** Independent per-child readiness evaluations for selected F15 campus_logistics capabilities. */
  readonly childCapabilityReadiness: readonly CfipreChildCapabilityReadiness[];
  readonly eligibleCampusLogisticsCapabilities: readonly CampusLogisticsCapabilityId[];
  readonly blockedCampusLogisticsCapabilities: readonly CampusLogisticsCapabilityId[];
  readonly evidence: readonly CfipreEvidenceCheck[];
  readonly evidenceHashes: Readonly<Record<string, string>>;
  readonly blockers: readonly CfipreReadinessBlocker[];
  readonly sharedServiceStatuses: ReadonlyArray<{
    readonly serviceId: CanonicalCentralServiceId;
    readonly status: 'available' | 'degraded' | 'unavailable' | 'planned_deferred';
    readonly operationalState?: CfipreSharedServiceOperationalState;
    readonly providerCredentialsConfigured?: boolean;
    readonly connectivityVerified?: boolean;
    readonly secretExposurePrevented?: true;
    readonly probeSummary?: string;
    readonly requiredBy: readonly string[];
  }>;
  readonly featureDimensions?: readonly CfipreFeatureReadinessDimensions[];
  readonly apiCapabilityResults?: readonly CfipreApiCapabilityVerificationItem[];
  readonly migrationPlanSummary?: {
    readonly baselineMigrations: readonly number[];
    readonly featureSpecificMigrations: readonly number[];
    readonly orderedMigrations: readonly number[];
    readonly missingOnDisk: readonly number[];
  };
  readonly warnings?: readonly string[];
  /** Mandatory CFIPRE School Intelligence Layer (SIL) readiness assessment. */
  readonly silReadiness?: SilReadinessAssessment;
}

// ============================================================================
// 4. CONTROLLED SHELL SCRIPT EXECUTION REGISTRY (PART 6)
// ============================================================================

export type CfipreScriptCategory =
  | 'database_provisioning'
  | 'database_migration'
  | 'storage_provisioning'
  | 'authentication_provisioning'
  | 'feature_provisioning'
  | 'infrastructure_verification'
  | 'gcp_foundation_apply';

export type CfipreScriptExecutionState =
  | 'PLANNED'
  | 'VALIDATED'
  | 'AWAITING_APPROVAL'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'BLOCKED'
  | 'TIMED_OUT'
  | 'RECOVERY_REQUIRED';

export interface CfipreScriptArgumentSpec {
  readonly name: string;
  readonly position?: number;
  readonly flag?: string;
  readonly type: 'uuid' | 'slug' | 'gcp_project_id' | 'region' | 'boolean_flag' | 'enum' | 'safe_identifier';
  readonly required: boolean;
  readonly allowedValues?: readonly string[];
  readonly pattern?: string;
  readonly description: string;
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
  readonly requiredRuntime: 'bash' | 'node_tsx';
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
  readonly verificationContract: {
    readonly verifierId: string;
    readonly description: string;
    readonly requiresIndependentStateCheck: boolean;
    readonly expectedChecks: readonly string[];
  };
  readonly requiresHumanApproval: boolean;
  readonly requiresPiamForProductionApply: boolean;
  readonly mutatesProductionInfrastructure: boolean;
  readonly rollbackInstructions: string;
}

export interface CfipreScriptExecutionRequest {
  readonly scriptId: string;
  readonly args: readonly string[];
  readonly dryRun?: boolean;
  readonly executionIdentity: string;
  readonly environment: 'ci' | 'staging' | 'production' | 'local';
  readonly idempotencyKey: string;
  readonly contractId?: string;
  readonly contractHash?: string;
  readonly piamApprovalId?: string;
  readonly timeoutMs?: number;
  readonly envOverrides?: Readonly<Record<string, string>>;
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
  readonly state: CfipreScriptExecutionState;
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
// 5. DATABASE MIGRATION INTEGRATION (PART 7)
// ============================================================================

export interface CfipreMigrationTargetResolution {
  readonly resolved: boolean;
  readonly sourceEnvVar: 'MIGRATION_DATABASE_URL' | 'DATABASE_URL' | 'none';
  /** Redacted safe target identifier: postgres://<host>:<port>/<db> (never contains credentials) */
  readonly targetIdentifier: string | null;
  readonly contractTargetMatched: boolean;
  readonly error?: string;
}

export interface CfipreMigrationPlanItem {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly requiredByFeatures: readonly string[];
  readonly currentStatus: 'applied' | 'pending' | 'failed' | 'checksum_mismatch';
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
  readonly status: 'dry_run_succeeded' | 'succeeded' | 'failed' | 'blocked' | 'reconciled';
  readonly appliedVersions: readonly number[];
  readonly skippedVersions: readonly number[];
  readonly failedVersion: number | null;
  readonly rlsVerified: boolean;
  readonly forcedRlsVerified: boolean;
  readonly error: string | null;
  readonly startedAt: string;
  readonly completedAt: string;
}

// ============================================================================
// 6. IMMUTABLE PROVISIONING CONTRACT, PIAM & ACTIVATION GATES (MODULES 11–15)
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
  readonly schoolIntelligenceLayer: {
    readonly mandatory: true;
    readonly templateId: 'school_intelligence_layer';
    readonly configVersion: string;
    readonly aiGatewayServiceId: 'central_ai_gateway';
    readonly silServiceIdentity: string;
  };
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
  /** Secret Manager references ONLY — never raw secrets */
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
  readonly issuer: 'CurriculumServer-CFIPRE';
  /** Canonical SHA-256 hash covering all contract fields above */
  readonly contractHash: string;
}

export interface CfipreActivationEvidenceBundle {
  readonly f0Provisioned: boolean;
  readonly siratAuthVerified: boolean;
  readonly schoolIsolationVerified: boolean;
  readonly localMembershipsVerified: boolean;
  /** Signed Central IAM ownership assertion token issued by CentralOwnershipAssertionService */
  readonly ownershipAssertionToken: string | null;
  readonly ownershipRecordRevoked?: boolean;
  readonly proprietorActivationCompleted: boolean;
  /**
   * Institutional verification activation flag: when true alongside legalEntityVerified,
   * educationalAuthorizationVerified, and representativeAuthorityVerified, school activation
   * succeeds for corporate, board, trustee, foundation, and government schools without
   * requiring an individual proprietor or completed individual Prembly KYC.
   */
  readonly institutionalVerificationCompleted?: boolean;
  readonly legalEntityVerified?: boolean;
  readonly educationalAuthorizationVerified?: boolean;
  readonly representativeAuthorityVerified?: boolean;
  /** Deferred individual KYC status — informational only; MUST NEVER block CFIPRE provisioning/activation. */
  readonly representativeKycStatus?:
    | 'not_started'
    | 'pending'
    | 'in_progress'
    | 'verified'
    | 'manual_review'
    | 'failed'
    | 'overdue'
    | 'waived_by_authorized_policy';
  readonly principalAuthorityVerified: boolean;
  readonly ictAuthorityVerified: boolean;
  readonly databaseVerified: boolean;
  readonly storageVerified: boolean;
  readonly migrationsVerified: boolean;
  readonly featureAcceptanceVerified: boolean;
  readonly domainTlsVerified?: boolean;
  /** Authoritative CFIPRE School Intelligence Layer (SIL) readiness verification evidence. */
  readonly silReadinessVerified?: boolean;
  readonly silReadinessStatus?: SilReadinessState;
}

export interface CfipreExecutionStepRecord {
  readonly stepNumber: number;
  readonly stepName: string;
  readonly owningEngine: string;
  readonly executionIdentity: string;
  readonly approvalRequired: boolean;
  readonly idempotencyKey: string;
  readonly status: 'pending' | 'succeeded' | 'failed' | 'blocked';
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
  readonly state: 'PENDING' | 'PROVISIONING' | 'VERIFYING' | 'ACTIVE' | 'INACTIVE_FAILED';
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
