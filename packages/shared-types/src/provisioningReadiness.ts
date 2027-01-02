export const PROVISIONING_READINESS_STATUSES = [
  'UNREGISTERED',
  'DRAFT',
  'IMPLEMENTED',
  'PARTIAL',
  'BLOCKED',
  'READY_WITH_OPTIONS',
  'READY',
  'PROVISIONING',
  'PROVISIONED',
  'FAILED',
  'SUSPENDED',
  'DECOMMISSIONED'
] as const;

export type ProvisioningReadinessStatus = (typeof PROVISIONING_READINESS_STATUSES)[number];

export const PROVISIONING_LIFECYCLE_STATES = [
  'DISCOVER',
  'SELECT',
  'COMPATIBILITY_CHECK',
  'VALIDATE',
  'PLAN',
  'APPROVAL',
  'PROVISION',
  'MIGRATE',
  'CONFIGURE',
  'VERIFY',
  'ACTIVATE',
  'BLOCKED',
  'FAILED',
  'RETRY_PENDING',
  'ROLLBACK_PENDING',
  'SUSPENDED',
  'DECOMMISSIONED'
] as const;

export type ProvisioningLifecycleState = (typeof PROVISIONING_LIFECYCLE_STATES)[number];

export const READINESS_DIMENSIONS = [
  'registration',
  'template',
  'backend',
  'database',
  'security',
  'dependencies',
  'storage',
  'integrations',
  'infrastructure',
  'acceptance',
  'provisioning',
  'health'
] as const;

export type ReadinessDimensionId = (typeof READINESS_DIMENSIONS)[number];

export const REMEDIATED_FEATURE_IDS = [
  'school_finance',
  'school_legacy_data_migration',
  'feat_logistics_gate_security',
  'feat_logistics_elibrary',
  'feat_logistics_boarding_house',
  'feat_logistics_transportation',
  'feat_quality_assurance',
  'feat_custom_domain_whitelabel',
  'feat_hybrid_edge_synchronisation',
  'feat_central_storage_services',
  'feat_payment_provider_connectivity',
  'feat_hr_management'
] as const;

export type RemediatedFeatureId = (typeof REMEDIATED_FEATURE_IDS)[number];

/**
 * Retired legacy school finance aliases preserved ONLY for controlled compatibility
 * resolution and migration of historical records to canonical F11 (school_finance).
 * Never independently selectable or provisionable.
 * Note: 'F11' is canonical School Finance; 'F20' is canonical School Legacy Data Migration.
 */
export const RETIRED_PROVISIONING_FEATURE_ALIASES: Readonly<Record<string, RemediatedFeatureId>> = Object.freeze({
  feat_bursary_billing: 'school_finance',
  bursary_psp_multi_split: 'school_finance',
  bursary_finance: 'school_finance',
  F20_FINANCE_LEGACY: 'school_finance'
});

export function isRetiredLegacyFinanceFeatureId(featureId: string): boolean {
  return Object.prototype.hasOwnProperty.call(RETIRED_PROVISIONING_FEATURE_ALIASES, featureId);
}

export function resolveCanonicalProvisioningFeatureId(featureId: string): string {
  return RETIRED_PROVISIONING_FEATURE_ALIASES[featureId] ?? featureId;
}

export type FeatureApplicationOwnership = 'curriculum_flow' | 'curriculum_server';

export interface ReadinessEvidenceRecord {
  evidenceId: string;
  dimension: ReadinessDimensionId;
  evidenceType:
    | 'registry_audit'
    | 'template_validation'
    | 'migration_check'
    | 'capability_gate'
    | 'rls_policy_check'
    | 'dependency_graph'
    | 'storage_entitlement'
    | 'external_credential_probe'
    | 'infra_artifact_check'
    | 'acceptance_test_suite'
    | 'provisioning_dry_run'
    | 'health_probe';
  testResult: 'passed' | 'failed' | 'degraded' | 'externally_blocked';
  sourceVersion: string;
  verifiedAt: string;
  environment: 'ci' | 'staging' | 'production' | 'local';
  revalidationPolicy: 'on_deploy' | 'daily' | 'on_config_change' | 'manual_attestation';
  summary: string;
  details?: Record<string, unknown>;
}

export interface DimensionEvaluationResult {
  dimension: ReadinessDimensionId;
  status: 'passed' | 'partial' | 'blocked' | 'optional_unconfigured';
  blockingReasons: string[];
  evidence: ReadinessEvidenceRecord[];
}

export interface FeatureReadinessEvaluation {
  featureId: string;
  featureNumber?: number;
  name: string;
  ownership: FeatureApplicationOwnership;
  templateId: string | null;
  templateVersion: string | null;
  readinessStatus: ProvisioningReadinessStatus;
  codeImplemented: boolean;
  automatedAcceptanceVerified: boolean;
  productionInfraConfigured: boolean;
  liveExternalIntegrationVerified: boolean;
  independentlyProvisionable: boolean;
  dimensions: DimensionEvaluationResult[];
  blockingReasons: string[];
  optionalCapabilitiesStatus: Array<{
    capability: string;
    available: boolean;
    reason: string;
  }>;
  resolvedDependencies: string[];
  evaluatedAt: string;
}

export interface DependencyGraphResolution {
  valid: boolean;
  requestedFeatures: string[];
  resolvedInstallOrder: string[];
  autoIncludedMandatoryDependencies: string[];
  optionalDependenciesAvailable: Record<string, string[]>;
  missingDependencies: Array<{ featureId: string; missingDependency: string }>;
  conflicts: Array<{ featureA: string; featureB: string; reason: string }>;
  circularDependencies: string[][];
  errors: string[];
}

export interface ProvisioningPlanStep {
  stepIndex: number;
  stage: ProvisioningLifecycleState;
  featureId: string;
  action: string;
  requiresHumanApproval: boolean;
  approvalCategory?: 'gcp_project_creation' | 'billing_association' | 'financial_payment_provider' | 'destructive_decommission';
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'rolled_back';
  errorMessage?: string;
}

export interface ProvisioningExecutionRun {
  runId: string;
  tenantId: string;
  applicationInstanceId: string;
  schoolId: string | null;
  requestedFeatures: string[];
  resolvedInstallOrder: string[];
  lifecycleState: ProvisioningLifecycleState;
  requiresHumanApproval: boolean;
  approvalStatus: 'not_required' | 'pending' | 'approved' | 'rejected';
  approvedBy: string | null;
  approvedAt: string | null;
  idempotencyKey: string;
  steps: ProvisioningPlanStep[];
  failureReason: string | null;
  retryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface FeatureTemplateValidationResult<T = Record<string, unknown>> {
  valid: boolean;
  errors: string[];
  settings?: T;
}

export interface ExternalIntegrationRequirement {
  integrationId: string;
  label: string;
  requiredForCoreProvisioning: boolean;
  requiredForLiveActivation: boolean;
  requiredEnvVars: string[];
  failClosedBehavior: string;
}

export interface ProvisionableFeatureTemplate<TSettings = Record<string, unknown>> {
  templateId: string;
  templateVersion: string;
  featureId: RemediatedFeatureId;
  featureNumber: number;
  name: string;
  ownership: FeatureApplicationOwnership;
  applicationId: 'app_curriculum_flow' | 'app_curriculum_server';
  description: string;
  status: 'published' | 'draft';
  provisionable: boolean;
  requiresHumanApprovalForProvisioning: boolean;
  humanApprovalReason?: string;
  dependencies: readonly string[];
  optionalDependencies: readonly string[];
  conflictsWith: readonly string[];
  requiredDatabaseCapabilities: readonly string[];
  requiredMigrations: readonly number[];
  requiredStorageCapabilities: readonly string[];
  authRequirements: {
    authentication: 'tenant_user_session' | 'platform_administrator';
    tenantIsolation: 'forced_rls_tenant_scoped' | 'control_plane_scoped';
    crossTenantAccessAllowed: false;
  };
  requiredPermissions: readonly string[];
  infrastructureRequirements: readonly string[];
  externalIntegrations: readonly ExternalIntegrationRequirement[];
  defaultSettings: TSettings;
  validateConfiguration: (input: unknown) => FeatureTemplateValidationResult<TSettings>;
  provisioningInstructions: readonly string[];
  rollbackInstructions: readonly string[];
  healthChecks: readonly string[];
  acceptanceTests: readonly string[];
  productionReadinessRequirements: readonly string[];
}

export const FEATURE_PROVISIONING_LIFECYCLE_STATES = [
  'NOT_IMPLEMENTED',
  'IMPLEMENTED',
  'REGISTERED',
  'TEMPLATE_READY',
  'DEPENDENCIES_READY',
  'ACCEPTANCE_PASSED',
  'PROVISIONABLE',
  'PROVISIONING',
  'PROVISIONED',
  'ACTIVE',
  'FAILED',
  'SUSPENDED',
  'DEPRECATED'
] as const;

export type FeatureProvisioningLifecycleState =
  (typeof FEATURE_PROVISIONING_LIFECYCLE_STATES)[number];

export const SEVEN_REMEDIATED_FEATURE_IDS = [
  'feat_student_registration',
  'ai_curriculum_advisor',
  'feat_lesson_planning_approval',
  'feat_teacher_delivery_tracking',
  'feat_question_bank',
  'feat_academic_analytics',
  'central_ai_gateway'
] as const;

export type SevenRemediatedFeatureId = (typeof SEVEN_REMEDIATED_FEATURE_IDS)[number];

export type DependencyType = 'mandatory' | 'optional' | 'conditional';

export interface FeatureDependencyEdge {
  targetId: string;
  targetKind: 'feature' | 'shared_service';
  type: DependencyType;
  versionConstraint: string;
  conditionDescription?: string;
  /** Optional key inside feature configuration that activates a conditional dependency */
  conditionalConfigKey?: string;
  conditionalConfigValue?: unknown;
  unavailableImpact?: string;
}

export interface FeatureReadinessBreakdown {
  implementationReady: boolean;
  registrationReady: boolean;
  templateReady: boolean;
  dependenciesReady: boolean;
  acceptancePassed: boolean;
  provisioningReady: boolean;
  provisionedInInstance: boolean;
  runtimeActive: boolean;
}

export interface SevenFeatureReadinessReportEntry {
  featureId: SevenRemediatedFeatureId;
  featureNumber: number;
  name: string;
  ownership: FeatureApplicationOwnership;
  kind: 'feature' | 'shared_service';
  version: string;
  templateId: string | null;
  templateVersion: string | null;
  lifecycleState: FeatureProvisioningLifecycleState;
  readinessStatus: ProvisioningReadinessStatus;
  breakdown: FeatureReadinessBreakdown;
  dependencies: readonly FeatureDependencyEdge[];
  resolvedInstallOrder: string[];
  resolvedRollbackOrder: string[];
  blockingReasons: string[];
  optionalCapabilitiesStatus: Array<{
    capability: string;
    available: boolean;
    reason: string;
  }>;
  productionInfraConfigured: boolean;
  liveExternalIntegrationVerified: boolean;
  evaluatedAt: string;
}

export interface ExtendedProvisionableFeatureTemplate<TSettings = Record<string, unknown>>
  extends Omit<ProvisionableFeatureTemplate<TSettings>, 'featureId'> {
  featureId: string;
  kind: 'feature' | 'shared_service';
  dependencyEdges: readonly FeatureDependencyEdge[];
  minPlatformVersion: string;
  builderVisibility: {
    selectableInSchoolBuilder: boolean;
    category: 'core_academics' | 'teaching_operations' | 'assessments' | 'analytics' | 'ai_services' | 'shared_platform';
  };
}

export function isRemediatedFeatureId(value: string): value is RemediatedFeatureId {
  return (REMEDIATED_FEATURE_IDS as readonly string[]).includes(value);
}

export function isSevenRemediatedFeatureId(value: string): value is SevenRemediatedFeatureId {
  return (SEVEN_REMEDIATED_FEATURE_IDS as readonly string[]).includes(value);
}

