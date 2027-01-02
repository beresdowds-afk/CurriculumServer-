/**
 * Authoritative Canonical School Feature Architecture Types (F0–F15)
 *
 * Single source of truth for:
 *  - 1 Mandatory Foundation (F0: school_instance_iam)
 *  - 15 Canonical Reusable School Features (F1–F15, ending with F15: campus_logistics)
 *  - 4 Independently Configurable F15 Campus Logistics Child Capabilities
 *      (digital_library, boarding_hostel, school_transport, central_vehicle_tracking_integration)
 *  - 5 Standardised Feature Suites
 *  - 10 Platform-Owned Central Shared Services
 *  - 4 Registered Applications & Ownership Contracts
 *  - Retired/Legacy Alias Resolution & Compatibility Contracts (strictly non-provisionable independently)
 *  - Parent + Child Entitlement Evaluation Contracts
 *  - Evidence-Based Lifecycle & Readiness State Machine
 *  - 4 Provisioning Composition Models (A, B, C, D)
 */

import type { ApplicationInstanceConfiguration } from '../../../src/data/applicationInstanceConfiguration';

export type DatabaseProvisioningStrategy =
  | 'shared_database'
  | 'shared_schema_isolated'
  | 'dedicated_database'
  | 'dedicated_infrastructure';

export type StorageStrategy = 'platform_storage' | 'private_drive' | 'hybrid';

export const CANONICAL_FOUNDATION_ID = 'school_instance_iam' as const;
export type CanonicalFoundationId = typeof CANONICAL_FOUNDATION_ID;

/**
 * Authoritative 15 Canonical School Features (F1–F15).
 * Legacy F15/F16/F17 split (digital_library, boarding_hostel, school_transport) is consolidated
 * into F15 (campus_logistics) as independently configurable child capabilities.
 */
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
  'school_finance',                // F11 (Canonical School Finance, Bursary and Accounting)
  'parent_guardian_engagement',    // F12
  'school_communications',         // F13
  'gate_security_pickup',          // F14
  'campus_logistics',              // F15
  'school_legacy_data_migration',  // F20 (Canonical School Legacy Data Migration & Historical Records Onboarding Engine)
  'staff_payroll_management'       // F21
] as const;

export type CanonicalSchoolFeatureId = (typeof CANONICAL_SCHOOL_FEATURE_IDS)[number];
export type CanonicalFeatureOrFoundationId = CanonicalFoundationId | CanonicalSchoolFeatureId;

export const CANONICAL_FEATURE_CODES = [
  'F0',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'F13',
  'F14',
  'F15',
  'F20',
  'F21'
] as const;

export type CanonicalFeatureCode = (typeof CANONICAL_FEATURE_CODES)[number];

/**
 * Explicitly retired legacy School Finance identifiers (including obsolete F20 finance alias).
 * Retained ONLY for backward-compatibility resolution and controlled migration of
 * historical school installations into canonical F11 (school_finance);
 * strictly prohibited from independent selection or provisioning.
 * Note: 'F11' is the canonical School Finance code and 'F20' resolves exclusively to
 * canonical F20 (school_legacy_data_migration / SLDM-HROE).
 */
export const RETIRED_SCHOOL_FINANCE_CODES = ['F20_FINANCE_LEGACY'] as const;
export const RETIRED_SCHOOL_FINANCE_FEATURE_IDS = [
  'F20_FINANCE_LEGACY',
  'feat_bursary_billing',
  'bursary_psp_multi_split',
  'bursary_finance',
  'tpl_school_finance',
  'school-finance'
] as const;
export type RetiredSchoolFinanceFeatureId = (typeof RETIRED_SCHOOL_FINANCE_FEATURE_IDS)[number];

/**
 * Authoritative F15 Campus Logistics Child Capabilities.
 * Independently configurable, independently entitled, independently readiness-evaluable,
 * and independently provisionable within parent feature F15 (campus_logistics).
 */
export const CAMPUS_LOGISTICS_CAPABILITY_IDS = [
  'digital_library',
  'boarding_hostel',
  'school_transport',
  'central_vehicle_tracking_integration'
] as const;

export type CampusLogisticsCapabilityId = (typeof CAMPUS_LOGISTICS_CAPABILITY_IDS)[number];

/**
 * Explicitly retired F15–F17 legacy logistics identifiers.
 * Retained ONLY for backward compatibility resolution and existing school migration;
 * strictly prohibited from independent provisioning as active canonical features.
 */
export const LEGACY_LOGISTICS_FEATURE_IDS = [
  'digital_library',
  'boarding_hostel',
  'school_transport',
  'feat_logistics_elibrary',
  'feat_logistics_boarding_house',
  'feat_logistics_transportation',
  'feat_gps_telemetry'
] as const;

export type LegacyLogisticsFeatureId = (typeof LEGACY_LOGISTICS_FEATURE_IDS)[number];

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

export type CentralServiceOperationalStatus =
  | 'operational'
  | 'operational_with_provider_credentials'
  | 'planned_deferred';

export type ProvisioningCompositionModel =
  | 'application_only'
  | 'application_plus_suites'
  | 'application_plus_features'
  | 'application_plus_suites_and_features';

export interface FeatureCentralServiceDependency {
  serviceId: CanonicalCentralServiceId;
  mode: 'mandatory' | 'optional' | 'conditional';
  condition?: string;
  degradedBehaviorWhenUnavailable: string;
}

export interface FeatureOptionalCapability {
  capabilityId: string;
  name: string;
  description: string;
  defaultEnabled: boolean;
  requiresExternalCredentials: boolean;
  requiredCentralServices: readonly CanonicalCentralServiceId[];
  honestReadinessNote: string;
}

export interface FeatureDataBoundaryContract {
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

export interface FeatureIamRequirements {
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

export interface FeatureProvisioningRequirements {
  templateId: string;
  templateVersion: string;
  legacyCompatibilityIds: readonly string[];
  requiresHumanApproval: boolean;
  humanApprovalReason?: string;
  apiEndpoints: readonly string[];
}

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

export interface CanonicalFeatureConfigValidationResult {
  valid: boolean;
  errors: string[];
  sanitizedSettings?: Record<string, unknown>;
}

/**
 * First-class child capability definition owned by a canonical parent feature
 * (e.g. F15 campus_logistics -> digital_library, boarding_hostel, school_transport,
 * central_vehicle_tracking_integration).
 */
export interface CanonicalChildCapabilityDefinition {
  capabilityId: CampusLogisticsCapabilityId;
  parentFeatureId: 'campus_logistics';
  name: string;
  description: string;
  defaultEnabled: boolean;
  independentlySelectable: true;
  independentlyConfigurable: true;
  independentlyEntitleable: true;
  independentlyReadinessEvaluable: true;
  operationalStatus: 'provisionable' | 'readiness_gated_deferred';
  templateId: string;
  templateVersion: string;
  legacyTemplateId?: string;
  legacyCompatibilityIds: readonly string[];
  dependencies: readonly CanonicalFeatureOrFoundationId[];
  optionalDependencies: readonly CanonicalFeatureOrFoundationId[];
  centralServiceDependencies: readonly FeatureCentralServiceDependency[];
  databaseTables: readonly string[];
  requiredMigrations: readonly number[];
  storageInfrastructure: 'none' | 'central_storage_school_isolated';
  storageNamespacePattern?: string;
  storageQuotaEnforced: boolean;
  requiredRoles: readonly string[];
  requiredPermissions: readonly string[];
  apiEndpoints: readonly string[];
  acceptanceTests: readonly string[];
  readinessEvidence: FeatureReadinessEvidence;
  defaultConfiguration: Record<string, unknown>;
  validateConfiguration: (input: unknown) => CanonicalFeatureConfigValidationResult;
  honestLimitations: readonly string[];
}

export interface CanonicalFeatureDefinition {
  code: CanonicalFeatureCode;
  canonicalId: CanonicalFeatureOrFoundationId;
  kind: 'mandatory_foundation' | 'school_feature';
  name: string;
  owner: string;
  owningApplicationId: CanonicalApplicationId;
  supportedApplications: readonly CanonicalApplicationId[];
  responsibility: string;
  capabilities: readonly string[];
  optionalCapabilities: readonly FeatureOptionalCapability[];
  /** Independently configurable, entitled, and readiness-evaluable child capabilities (used by F15 campus_logistics). */
  childCapabilities?: readonly CanonicalChildCapabilityDefinition[];
  version: string;
  declaredLifecycleStage: CanonicalFeatureLifecycleStage;
  publishedFlag: boolean;
  provisionableFlag: boolean;
  dependencies: readonly CanonicalFeatureOrFoundationId[];
  optionalDependencies: readonly CanonicalFeatureOrFoundationId[];
  incompatibleWith: readonly CanonicalFeatureOrFoundationId[];
  centralServiceDependencies: readonly FeatureCentralServiceDependency[];
  dataBoundary: FeatureDataBoundaryContract;
  iamRequirements: FeatureIamRequirements;
  provisioningRequirements: FeatureProvisioningRequirements;
  acceptanceTests: readonly string[];
  readinessEvidence: FeatureReadinessEvidence;
  defaultConfiguration: Record<string, unknown>;
  validateConfiguration: (input: unknown) => CanonicalFeatureConfigValidationResult;
  honestLimitations: readonly string[];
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
    /** For parent features with child capabilities (e.g. F15 campus_logistics), explicitly declares which child capabilities are selectable vs enabled by default. */
    selectableChildCapabilities?: Partial<Record<CanonicalSchoolFeatureId, readonly CampusLogisticsCapabilityId[]>>;
    defaultChildCapabilities?: Partial<Record<CanonicalSchoolFeatureId, readonly CampusLogisticsCapabilityId[]>>;
  };
  readinessRequirements: readonly string[];
}

export interface CanonicalCentralServiceDefinition {
  serviceId: CanonicalCentralServiceId;
  name: string;
  version: string;
  platformOwner: string;
  boundary: 'central_shared_service';
  supportedConsumers: readonly string[];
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
  applicationRole:
    | 'control_plane'
    | 'school_instance_application'
    | 'standalone_cbt_application'
    | 'research_analytics_application';
  registrationStatus: 'published' | 'beta';
  provisioningReadinessStatus:
    | 'production_provisionable'
    | 'registered_not_provisionable'
    | 'control_plane_platform_managed';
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

export interface RetiredFeatureConsolidationEntry {
  previousFeatureId: string;
  previousSource: string;
  previousResponsibility: string;
  canonicalDestinationId: CanonicalFeatureOrFoundationId | CanonicalCentralServiceId;
  destinationKind:
    | 'foundation'
    | 'canonical_feature'
    | 'child_capability'
    | 'optional_capability'
    | 'central_service';
  childCapabilityId?: CampusLogisticsCapabilityId;
  optionalCapabilityId?: string;
  action:
    | 'merged'
    | 'renamed'
    | 'migrated_to_central_service'
    | 'deprecated_umbrella'
    | 'consolidated_child_capability'
    | 'converted_to_optional_capability'
    | 'shared_via_contract';
  migrationTreatment: string;
  allowDirectIndependentProvisioning: false;
}

export interface CanonicalIdResolution {
  inputId: string;
  found: boolean;
  canonicalId: CanonicalFeatureOrFoundationId | CanonicalCentralServiceId | null;
  destinationKind:
    | 'foundation'
    | 'canonical_feature'
    | 'child_capability'
    | 'optional_capability'
    | 'central_service'
    | 'unknown';
  childCapabilityId?: CampusLogisticsCapabilityId;
  optionalCapabilityId?: string;
  wasRetiredAlias: boolean;
  independentProvisioningProhibited: boolean;
  compatibilityWarning?: string;
  consolidationEntry?: RetiredFeatureConsolidationEntry;
}

export interface DerivedCanonicalReadiness {
  canonicalId: CanonicalFeatureOrFoundationId;
  derivedLifecycleStage: CanonicalFeatureLifecycleStage;
  productionReady: boolean;
  productionProvisioningAllowed: boolean;
  evidenceScore: {
    verified: number;
    total: number;
  };
  missingEvidenceKeys: string[];
  flagBypassPrevented: boolean;
  blockingReasons: string[];
}

export interface DerivedChildCapabilityReadiness {
  parentFeatureId: 'campus_logistics';
  capabilityId: CampusLogisticsCapabilityId;
  operationalStatus: 'provisionable' | 'readiness_gated_deferred';
  derivedLifecycleStage: CanonicalFeatureLifecycleStage;
  productionReady: boolean;
  productionProvisioningAllowed: boolean;
  evidenceScore: {
    verified: number;
    total: number;
  };
  missingEvidenceKeys: string[];
  blockingReasons: string[];
}

export interface ChildCapabilityEntitlementStatus {
  parentFeatureId: 'campus_logistics';
  capabilityId: CampusLogisticsCapabilityId;
  requested: boolean;
  entitled: boolean;
  activated: boolean;
  resolvedFromLegacyIds: string[];
  blockingReason?: string;
}

export interface FeatureEntitlementEvaluationRequest {
  /** Entitled feature identifiers (canonical IDs and/or legacy aliases for existing schools). */
  entitledFeatures: readonly string[];
  /** Explicit child capability entitlements scoped under parent feature (e.g. campus_logistics). */
  entitledChildCapabilities?: Partial<Record<CanonicalSchoolFeatureId, readonly string[]>>;
  /** Requested canonical or legacy feature identifiers to activate. */
  requestedFeatures: readonly string[];
  /** Requested child capabilities (e.g. campus_logistics child capabilities). */
  requestedCampusLogisticsCapabilities?: readonly string[];
}

export interface FeatureEntitlementEvaluationResult {
  allowed: boolean;
  normalizedEntitledFeatures: CanonicalFeatureOrFoundationId[];
  normalizedEntitledCampusLogisticsCapabilities: CampusLogisticsCapabilityId[];
  activatedFeatures: CanonicalFeatureOrFoundationId[];
  activatedCampusLogisticsCapabilities: CampusLogisticsCapabilityId[];
  deniedFeatures: Array<{ inputId: string; canonicalId: string | null; reason: string }>;
  deniedChildCapabilities: Array<{ parentFeatureId: 'campus_logistics'; capabilityId: string; reason: string }>;
  childCapabilityStatuses: ChildCapabilityEntitlementStatus[];
  legacyEntitlementMigrations: Array<{
    legacyFeatureId: string;
    canonicalFeatureId: CanonicalFeatureOrFoundationId;
    childCapabilityId?: CampusLogisticsCapabilityId;
    warning: string;
  }>;
  errors: string[];
}

export interface ProvisioningCompositionRequest {
  applicationId: CanonicalApplicationId;
  compositionModel: ProvisioningCompositionModel;
  selectedSuites?: readonly CanonicalFeatureSuiteId[];
  optionalSuiteFeatures?: readonly CanonicalSchoolFeatureId[];
  selectedFeatures?: readonly string[];
  /** Explicit F15 campus_logistics child capabilities to activate. */
  campusLogisticsCapabilities?: readonly string[];
  /** Optional feature-keyed child capability selections. */
  childCapabilities?: Partial<Record<CanonicalSchoolFeatureId, readonly string[]>>;
  optionalCapabilities?: Partial<Record<CanonicalFeatureOrFoundationId, readonly string[]>>;
  featureConfigurations?: Partial<Record<CanonicalFeatureOrFoundationId, Record<string, unknown>>>;
  /** Child capability specific configurations keyed by CampusLogisticsCapabilityId. */
  childCapabilityConfigurations?: Partial<Record<CampusLogisticsCapabilityId, Record<string, unknown>>>;
  deploymentArchitecture?: DatabaseProvisioningStrategy;
  storageStrategy?: StorageStrategy;
  entitledCentralServices?: readonly CanonicalCentralServiceId[];
  /** When supplied, enforces school-level feature entitlements (including legacy alias normalization). */
  entitledFeatures?: readonly string[];
  /** When supplied, enforces explicit child capability entitlements under parent features. */
  entitledChildCapabilities?: Partial<Record<CanonicalSchoolFeatureId, readonly string[]>>;
  /**
   * When true, legacy/retired IDs are normalized to their canonical feature (+ exact child capability)
   * with migration warnings. When false/omitted, retired IDs are rejected from independent provisioning.
   */
  resolveLegacyAliases?: boolean;
  /**
   * When true, a blocked optional child capability (such as deferred central_vehicle_tracking_integration)
   * is excluded with an explicit blocker while unrelated ready F15 child capabilities remain provisionable.
   */
  allowPartialReadyChildCapabilities?: boolean;
  customDomain?: string;
  schoolSlug?: string;
  /** Optional explicit application template reference; validated against authoritative template registry. */
  templateId?: string;
  templateVersion?: string;
  /** Optional contractually purchased suites; when provided, unpurchased suites are rejected. */
  entitledSuites?: readonly CanonicalFeatureSuiteId[];
  /**
   * When true, any canonical feature lacking formal human 'production_approved' sign-off
   * (such as F11 school_finance or F20 school_legacy_data_migration prior to human sign-off)
   * fails composition explicitly rather than being silently omitted or accepted with pending-approval disclosure.
   */
  requireProductionApproval?: boolean;
}

export interface CentralServiceAssessmentItem {
  serviceId: CanonicalCentralServiceId;
  requiredBy: CanonicalFeatureOrFoundationId[];
  mode: 'mandatory' | 'optional' | 'conditional';
  operationalStatus: CentralServiceOperationalStatus;
  entitled: boolean;
  status: 'ready' | 'degraded_deferred' | 'blocked_not_ready' | 'blocked_unentitled';
  explanation: string;
}

export interface ChildCapabilityCompositionReadiness {
  parentFeatureId: 'campus_logistics';
  capabilityId: CampusLogisticsCapabilityId;
  templateId: string;
  templateVersion: string;
  ready: boolean;
  status: 'ready' | 'blocked_deferred' | 'blocked_dependency' | 'blocked_evidence' | 'blocked_entitlement' | 'blocked_config';
  reasons: string[];
}

export interface ProvisioningCompositionResult {
  valid: boolean;
  applicationId: CanonicalApplicationId;
  compositionModel: ProvisioningCompositionModel;
  mandatoryFoundations: CanonicalFoundationId[];
  selectedSuites: CanonicalFeatureSuiteId[];
  directlySelectedFeatures: CanonicalFeatureOrFoundationId[];
  autoIncludedDependencies: CanonicalFeatureOrFoundationId[];
  deduplicatedFeatures: CanonicalFeatureOrFoundationId[];
  resolvedInstallOrder: CanonicalFeatureOrFoundationId[];
  resolvedRollbackOrder: CanonicalFeatureOrFoundationId[];
  enabledOptionalCapabilities: Record<string, string[]>;
  /** Resolved F15 campus_logistics child capabilities (never auto-activates unselected children). */
  resolvedCampusLogisticsCapabilities: CampusLogisticsCapabilityId[];
  /** Generalized parent -> active child capabilities map. */
  resolvedChildCapabilities: Record<string, string[]>;
  /** Independent readiness evaluation per selected child capability. */
  childCapabilityReadiness: ChildCapabilityCompositionReadiness[];
  /** Parent-plus-child template bindings for deterministic provisioning. */
  resolvedTemplateBindings: Array<{
    featureId: CanonicalFeatureOrFoundationId;
    childCapabilityId?: CampusLogisticsCapabilityId;
    templateId: string;
    templateVersion: string;
  }>;
  centralServiceAssessments: CentralServiceAssessmentItem[];
  databaseArchitecture: {
    strategy: DatabaseProvisioningStrategy;
    provider?: 'supabase_postgres' | 'cloud_sql_postgres';
    tenantIsolationMode: 'forced_rls_tenant_scoped';
    requiredMigrations: number[];
    databaseTables: string[];
  };
  storageArchitecture: {
    strategy: StorageStrategy;
    schoolIsolatedBuckets: string[];
    quotaEnforced: boolean;
  };
  iamRequirements: {
    mandatoryFoundation: CanonicalFoundationId;
    requiredRoles: string[];
    requiredPermissions: string[];
  };
  readinessBlockedFeatures: Array<{
    featureId: CanonicalFeatureOrFoundationId;
    reasons: string[];
  }>;
  legacyAliasResolutions: Array<{
    inputId: string;
    canonicalId: CanonicalFeatureOrFoundationId;
    childCapabilityId?: CampusLogisticsCapabilityId;
    optionalCapabilityId?: string;
    warning: string;
  }>;
  migrationWarnings: string[];
  errors: string[];
  builderConfiguration: ApplicationInstanceConfiguration | null;
  /** Deterministic composition versioning and cryptographic integrity hash (v2) */
  compositionVersion?: string;
  canonicalFeatureManifestVersion?: string;
  suiteRegistryVersion?: string;
  commercialContractVersion?: string;
  compositionHash?: string;
  /** Explicit separation of commercially selected vs contractually purchased suites */
  commerciallySelectedSuites?: CanonicalFeatureSuiteId[];
  contractuallyPurchasedSuites?: CanonicalFeatureSuiteId[];
  /** Billable F1–F15 school features distinct from mandatory foundation F0 */
  billableFeatures?: CanonicalSchoolFeatureId[];
  /** Deferred or unavailable capabilities excluded or flagged during composition */
  deferredOrUnavailableCapabilities?: Array<{
    capabilityId: string;
    status: string;
    reason: string;
  }>;
  /** Validated authoritative application template binding */
  applicationTemplate?: {
    applicationId: CanonicalApplicationId;
    templateId: string;
    templateVersion: string;
    status: string;
    valid: boolean;
  };
  /** Structured explanation of composition acceptance or rejection */
  explanation?: {
    accepted: boolean;
    summary: string;
    reasons: string[];
  };
  /** Canonical features retained in builderConfiguration that are provisionable but still await formal human production_approved sign-off. */
  pendingProductionApprovalFeatures?: CanonicalFeatureOrFoundationId[];
}

export function isCanonicalSchoolFeatureId(value: string): value is CanonicalSchoolFeatureId {
  return (CANONICAL_SCHOOL_FEATURE_IDS as readonly string[]).includes(value);
}

export function isCanonicalFeatureOrFoundationId(value: string): value is CanonicalFeatureOrFoundationId {
  return value === CANONICAL_FOUNDATION_ID || isCanonicalSchoolFeatureId(value);
}

export function isCampusLogisticsCapabilityId(value: string): value is CampusLogisticsCapabilityId {
  return (CAMPUS_LOGISTICS_CAPABILITY_IDS as readonly string[]).includes(value);
}

export function isCanonicalFeatureSuiteId(value: string): value is CanonicalFeatureSuiteId {
  return (CANONICAL_FEATURE_SUITE_IDS as readonly string[]).includes(value);
}

export function isCanonicalCentralServiceId(value: string): value is CanonicalCentralServiceId {
  return (CANONICAL_CENTRAL_SERVICE_IDS as readonly string[]).includes(value);
}

export function isCanonicalApplicationId(value: string): value is CanonicalApplicationId {
  return (CANONICAL_APPLICATION_IDS as readonly string[]).includes(value);
}
