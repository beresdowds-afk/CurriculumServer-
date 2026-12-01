/**
 * Canonical School Feature Architecture (F0 - F17), Standardised Feature Suites (5),
 * Central Shared Services (10), Application Ownership Boundaries (4),
 * Authoritative 11-Stage Feature Lifecycle, and 4-Model Provisioning Composition Contracts.
 *
 * Single authoritative contract consumed by feature registries, bundle definitions,
 * readiness evaluation, provisioning composition, and future CFIPRE orchestration.
 */

export const CANONICAL_FOUNDATION_ID = 'school_instance_iam' as const;
export type CanonicalFoundationId = typeof CANONICAL_FOUNDATION_ID;

export const CANONICAL_SCHOOL_FEATURE_IDS = [
  'school_administration',         // F1
  'student_guardian_management',   // F2
  'cf_hr',                         // F3
  'attendance_punctuality',        // F4
  'curriculum_intelligence',       // F5
  'lesson_planning_delivery',      // F6
  'question_bank_assessment',      // F7
  'secure_cbt',                    // F8
  'adaptive_learning_remedial',    // F9
  'academic_records_reporting',    // F10
  'school_finance',                // F11
  'parent_guardian_engagement',    // F12
  'school_communications',         // F13
  'gate_security_pickup',          // F14
  'digital_library',               // F15
  'boarding_hostel',               // F16
  'school_transport'               // F17
] as const;

export type CanonicalSchoolFeatureId = (typeof CANONICAL_SCHOOL_FEATURE_IDS)[number];

export type CanonicalFeatureOrFoundationId = CanonicalFoundationId | CanonicalSchoolFeatureId;

export const CANONICAL_FEATURE_SUITE_IDS = [
  'administration',
  'teaching',
  'assessment',
  'accounts_billing',
  'logistics_support'
] as const;

export type CanonicalFeatureSuiteId = (typeof CANONICAL_FEATURE_SUITE_IDS)[number];

export const CANONICAL_CENTRAL_SERVICE_IDS = [
  'central_ai_gateway',
  'central_curriculum',
  'central_textbooks',
  'central_messaging',
  'central_storage',
  'central_payment_connectivity',
  'central_custom_domain_whitelabel',
  'central_hybrid_edge_sync',
  'central_vehicle_tracking',
  'central_iam'
] as const;

export type CanonicalCentralServiceId = (typeof CANONICAL_CENTRAL_SERVICE_IDS)[number];

export const CANONICAL_APPLICATION_IDS = [
  'app_curriculum_server',
  'app_curriculum_flow',
  'app_cbt_sovereign',
  'app_research_analytics'
] as const;

export type CanonicalApplicationId = (typeof CANONICAL_APPLICATION_IDS)[number];

export const CANONICAL_FEATURE_LIFECYCLE_STAGES = [
  'draft',
  'registered',
  'implemented',
  'template_available',
  'provisioning_configured',
  'acceptance_tests_passed',
  'production_approved',
  'provisionable',
  'provisioned',
  'active',
  'deprecated'
] as const;

export type CanonicalFeatureLifecycleStage = (typeof CANONICAL_FEATURE_LIFECYCLE_STAGES)[number];

export interface EvidenceCheckItem {
  verified: boolean;
  artifacts: readonly string[];
  notes: string;
}

export interface FeatureReadinessEvidence {
  functionalImplementation: EvidenceCheckItem;
  configurationSchema: EvidenceCheckItem;
  databaseMigration: EvidenceCheckItem;
  tenantIsolationTests: EvidenceCheckItem;
  iamIntegration: EvidenceCheckItem;
  centralServiceIntegration: EvidenceCheckItem;
  provisioningTests: EvidenceCheckItem;
  failureHandlingTests: EvidenceCheckItem;
  securityTests: EvidenceCheckItem;
  acceptanceTests: EvidenceCheckItem;
  operationalReadiness: EvidenceCheckItem;
}

export interface CanonicalFeatureIamRequirements {
  consumesSchoolInstanceIam: true;
  independentAuthProhibited: true;
  jobTitlesNeverGrantPermissions: true;
  requiredRoles: readonly string[];
  requiredPermissions: readonly string[];
  accessControlBoundaries: readonly string[];
  administrativeOperations: readonly string[];
  readWritePermissions: {
    read: readonly string[];
    write: readonly string[];
  };
  sensitiveDataAccess: readonly string[];
  auditRequirements: readonly string[];
}

export interface CanonicalFeatureDataStorageBoundary {
  dataOwnership: 'school_local';
  crossTenantIsolation: 'forced_rls_tenant_scoped';
  sharedCrossSchoolPoolProhibited: true;
  databaseTables: readonly string[];
  requiredMigrations: readonly number[];
  storageInfrastructure: 'none' | 'central_storage_school_isolated';
  storageNamespacePattern?: string;
  storageQuotaEnforced: boolean;
  documentIsolationRules: readonly string[];
}

export interface CanonicalOptionalCapability {
  capabilityId: string;
  name: string;
  description: string;
  defaultEnabled: boolean;
  requiresExternalCredentials: boolean;
  requiredCentralServices: readonly CanonicalCentralServiceId[];
  honestReadinessNote: string;
}

export interface CanonicalCentralServiceDependency {
  serviceId: CanonicalCentralServiceId;
  mode: 'mandatory' | 'optional' | 'conditional';
  condition?: string;
  degradedBehaviorWhenUnavailable: string;
}

export interface CanonicalFeatureConfigValidationResult<T = Record<string, unknown>> {
  valid: boolean;
  errors: string[];
  sanitizedSettings?: T;
}

export interface CanonicalFeatureDefinition {
  code: 'F0' | `F${number}`;
  canonicalId: CanonicalFeatureOrFoundationId;
  kind: 'mandatory_foundation' | 'school_feature';
  name: string;
  owner: string;
  owningApplicationId: CanonicalApplicationId;
  supportedApplications: readonly CanonicalApplicationId[];
  responsibility: string;
  capabilities: readonly string[];
  optionalCapabilities: readonly CanonicalOptionalCapability[];
  version: string;
  declaredLifecycleStage: CanonicalFeatureLifecycleStage;
  /** Registry flags can NEVER bypass missing readiness evidence. */
  publishedFlag: boolean;
  provisionableFlag: boolean;
  dependencies: readonly CanonicalFeatureOrFoundationId[];
  optionalDependencies: readonly CanonicalFeatureOrFoundationId[];
  incompatibleWith: readonly CanonicalFeatureOrFoundationId[];
  centralServiceDependencies: readonly CanonicalCentralServiceDependency[];
  dataBoundary: CanonicalFeatureDataStorageBoundary;
  iamRequirements: CanonicalFeatureIamRequirements;
  provisioningRequirements: {
    templateId: string;
    templateVersion: string;
    legacyCompatibilityIds: readonly string[];
    requiresHumanApproval: boolean;
    humanApprovalReason?: string;
    apiEndpoints: readonly string[];
  };
  acceptanceTests: readonly string[];
  readinessEvidence: FeatureReadinessEvidence;
  defaultConfiguration: Record<string, unknown>;
  validateConfiguration: (input: unknown) => CanonicalFeatureConfigValidationResult;
  honestLimitations: readonly string[];
}

export interface DerivedCanonicalReadiness {
  canonicalId: CanonicalFeatureOrFoundationId;
  derivedLifecycleStage: CanonicalFeatureLifecycleStage;
  productionReady: boolean;
  productionProvisioningAllowed: boolean;
  evidenceScore: { verified: number; total: number };
  missingEvidenceKeys: string[];
  flagBypassPrevented: boolean;
  blockingReasons: string[];
}

export interface CanonicalFeatureSuiteDefinition {
  suiteId: CanonicalFeatureSuiteId;
  name: string;
  version: string;
  description: string;
  owningApplicationId: CanonicalApplicationId;
  requiredFeatureIds: readonly CanonicalSchoolFeatureId[];
  optionalFeatureIds: readonly CanonicalSchoolFeatureId[];
  mandatoryFoundationId: CanonicalFoundationId;
  dependencies: readonly CanonicalFeatureOrFoundationId[];
  compatibilityRules: readonly string[];
  centralServiceRequirements: readonly CanonicalCentralServiceId[];
  provisioningConfiguration: {
    expandsToCanonicalFeaturesOnly: true;
    neverCreatesDuplicateImplementations: true;
    defaultOptionalFeaturesEnabled: readonly CanonicalSchoolFeatureId[];
  };
  readinessRequirements: readonly string[];
}

export type CentralServiceOperationalStatus =
  | 'operational'
  | 'operational_with_provider_credentials'
  | 'planned_deferred';

export interface CanonicalCentralServiceDefinition {
  serviceId: CanonicalCentralServiceId;
  name: string;
  version: string;
  platformOwner: string;
  boundary: 'central_shared_service';
  supportedConsumers: readonly (CanonicalApplicationId | CanonicalFeatureOrFoundationId)[];
  authenticationMethod: string;
  tenantIdentificationAndAuthorization: string;
  entitlementRequired: true;
  entitlementRequirements: readonly string[];
  quotasAndUsageLimits: string;
  configurationContract: {
    requiredConfigKeys: readonly string[];
    endpointPrefix: string;
    healthEndpoint: string;
  };
  healthStatus: 'healthy' | 'degraded' | 'not_ready';
  operationalStatus: CentralServiceOperationalStatus;
  actuallyOperational: boolean;
  failureBehavior: string;
  auditRequirements: readonly string[];
  legacyFeatureIdsRetired: readonly string[];
  honestLimitationNote?: string;
}

export interface CanonicalApplicationOwnershipDefinition {
  appId: CanonicalApplicationId;
  name: string;
  applicationRole: 'control_plane' | 'school_instance_application' | 'standalone_cbt_application' | 'research_analytics_application';
  registrationStatus: 'published' | 'beta';
  provisioningReadinessStatus: 'production_provisionable' | 'control_plane_platform_managed' | 'registered_not_provisionable';
  provisioningTemplateId: string | null;
  mandatoryFoundationIds: readonly CanonicalFoundationId[];
  ownedCanonicalFeatureIds: readonly CanonicalFeatureOrFoundationId[];
  consumedSharedFeatureContracts: ReadonlyArray<{
    canonicalFeatureId: CanonicalSchoolFeatureId;
    ownerAppId: CanonicalApplicationId;
    contractScope: string;
  }>;
  centralServiceDependencies: readonly CanonicalCentralServiceId[];
  notes: string;
}

export type RetiredFeatureAction =
  | 'merged'
  | 'renamed'
  | 'converted_to_optional_capability'
  | 'migrated_to_central_service'
  | 'deprecated_umbrella'
  | 'shared_via_contract';

export interface RetiredFeatureConsolidationEntry {
  previousFeatureId: string;
  previousSource: string;
  previousResponsibility: string;
  canonicalDestinationId: CanonicalFeatureOrFoundationId | CanonicalCentralServiceId;
  destinationKind: 'foundation' | 'canonical_feature' | 'optional_capability' | 'central_service';
  optionalCapabilityId?: string;
  action: RetiredFeatureAction;
  migrationTreatment: string;
  allowDirectIndependentProvisioning: false;
}

export type ProvisioningCompositionModel =
  | 'application_only'
  | 'application_plus_suites'
  | 'application_plus_features'
  | 'application_plus_suites_and_features';

export interface ProvisioningCompositionRequest {
  applicationId: CanonicalApplicationId | string;
  compositionModel: ProvisioningCompositionModel;
  selectedSuites?: readonly CanonicalFeatureSuiteId[];
  optionalSuiteFeatures?: readonly CanonicalSchoolFeatureId[];
  selectedFeatures?: readonly string[];
  optionalCapabilities?: Readonly<Record<string, readonly string[]>>;
  featureConfigurations?: Readonly<Record<string, Record<string, unknown>>>;
  entitledCentralServices?: readonly CanonicalCentralServiceId[];
  requireProductionReadiness?: boolean;
  /**
   * When false (default), retired/legacy feature IDs are strictly rejected with explicit migration guidance
   * so they can never be silently provisioned as independent implementations.
   * When true, retired IDs are normalized to their canonical destination with explicit migration warnings.
   */
  resolveLegacyAliases?: boolean;
  deploymentArchitecture?: 'shared_database' | 'dedicated_database';
  storageStrategy?: 'platform_storage' | 'private_drive' | 'hybrid';
  authenticationOverrides?: {
    enabledMethods?: string[];
    registrationPolicy?: 'invitation_only' | 'approved_self_registration' | 'admin_created_only';
    loginPolicy?: 'standard' | 'mfa_privileged' | 'mfa_all';
  };
}

export interface CentralServiceProvisioningAssessment {
  serviceId: CanonicalCentralServiceId;
  mode: 'mandatory' | 'optional' | 'conditional';
  operationalStatus: CentralServiceOperationalStatus;
  entitled: boolean;
  status: 'ready' | 'degraded_deferred' | 'blocked_unavailable' | 'blocked_not_entitled';
  detail: string;
}

export interface ProvisioningCompositionResult {
  valid: boolean;
  applicationId: string;
  compositionModel: ProvisioningCompositionModel;
  mandatoryFoundations: CanonicalFoundationId[];
  selectedSuites: CanonicalFeatureSuiteId[];
  resolvedCanonicalFeatures: CanonicalFeatureOrFoundationId[];
  resolvedInstallOrder: CanonicalFeatureOrFoundationId[];
  deduplicatedFeatures: CanonicalFeatureOrFoundationId[];
  autoIncludedDependencies: CanonicalFeatureOrFoundationId[];
  enabledOptionalCapabilities: Record<string, string[]>;
  centralServiceAssessments: CentralServiceProvisioningAssessment[];
  readinessBlockedFeatures: Array<{ featureId: CanonicalFeatureOrFoundationId; reasons: string[] }>;
  migrationWarnings: string[];
  errors: string[];
  databaseArchitecture: {
    engine: 'postgresql';
    isolation: 'shared_database' | 'dedicated_database';
    tenantIsolationMode: 'forced_rls_tenant_scoped';
    schoolLocalTables: string[];
  };
  storageArchitecture: {
    strategy: 'platform_storage' | 'private_drive' | 'hybrid';
    schoolIsolatedBuckets: string[];
    quotaEnforced: true;
  };
  builderConfiguration?: import('./apiContracts').ApplicationBuilderConfigurationV1;
}

export function isCanonicalSchoolFeatureId(value: string): value is CanonicalSchoolFeatureId {
  return (CANONICAL_SCHOOL_FEATURE_IDS as readonly string[]).includes(value);
}

export function isCanonicalFeatureOrFoundationId(value: string): value is CanonicalFeatureOrFoundationId {
  return value === CANONICAL_FOUNDATION_ID || isCanonicalSchoolFeatureId(value);
}

export function isCanonicalFeatureSuiteId(value: string): value is CanonicalFeatureSuiteId {
  return (CANONICAL_FEATURE_SUITE_IDS as readonly string[]).includes(value);
}

export function isCanonicalCentralServiceId(value: string): value is CanonicalCentralServiceId {
  return (CANONICAL_CENTRAL_SERVICE_IDS as readonly string[]).includes(value);
}
