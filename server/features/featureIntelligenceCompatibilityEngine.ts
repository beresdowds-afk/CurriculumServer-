/**
 * CS-PROD-11 (WP-F): Feature Intelligence & Application Compatibility Engine
 *
 * Software-only, deterministic compatibility, dependency, version, prerequisite,
 * configuration, and CS-IIME infrastructure-requirements manifest engine.
 *
 * Guarantees:
 * - Supports all 7 provisioning models:
 *     1. existing_application
 *     2. sample_demo_application
 *     3. application_suite
 *     4. feature_suite
 *     5. individual_feature_combination
 *     6. complete_feature_suite
 *     7. new_school_application_instance (requires valid auth + landing-page config)
 * - Classifies every feature and overall composition across all 8 explicit readiness states
 *   and NEVER equates registry presence with production readiness or activation.
 * - Performs strict SemVer compatibility, dependency closure, cycle detection,
 *   conflict detection, and infrastructure prerequisite verification.
 * - Produces a deterministic SHA-256-hashed CS-IIME infrastructure requirements manifest.
 * - Performs ZERO Google Cloud calls, ZERO provisioning mutations, and ZERO IAM changes.
 */

import { createHash } from 'node:crypto';
import type { ExistingInstanceInspectionContext } from '../../packages/shared-types/src/unifiedSchoolLifecycle';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import {
  CFIPRE_15_FEATURE_INVENTORY,
  CFIPRE_APPLICATIONS,
  CFIPRE_APPLICATION_SUITES,
  getCfipre15Feature,
  resolveCfipreFeatureIdentifier
} from '../cfipre/canonical15FeatureManifest';
import {
  CANONICAL_FEATURE_SUITES,
  getCanonicalFeatureSuite
} from '../../src/data/canonicalSchoolFeatureCatalog';
import {
  CFIPRE_15_CANONICAL_FEATURE_IDS,
  CFIPRE_FOUNDATION_ID,
  type Cfipre15FeatureDefinition,
  type CfipreApplicationDefinition
} from '../../packages/shared-types/src/cfipre';

// ============================================================================
// EXPLICIT READINESS STATUSES & PROVISIONING MODELS
// ============================================================================

export const FEATURE_INTELLIGENCE_READINESS_STATUSES = [
  'FEATURE_AVAILABLE',
  'FEATURE_COMPATIBLE',
  'FEATURE_INCOMPATIBLE',
  'FEATURE_DEPENDENCY_MISSING',
  'INFRASTRUCTURE_PREREQUISITE_MISSING',
  'PROVISIONING_SUPPORTED',
  'PROVISIONING_BLOCKED',
  'ACTIVATION_VERIFIED'
] as const;

export type FeatureIntelligenceReadinessStatus =
  (typeof FEATURE_INTELLIGENCE_READINESS_STATUSES)[number];

export const FEATURE_INTELLIGENCE_PROVISIONING_MODELS = [
  'existing_application',
  'sample_demo_application',
  'application_suite',
  'feature_suite',
  'individual_feature_combination',
  'complete_feature_suite',
  'new_school_application_instance'
] as const;

export type FeatureIntelligenceProvisioningModel =
  (typeof FEATURE_INTELLIGENCE_PROVISIONING_MODELS)[number];

// ============================================================================
// SAMPLE / DEMO APPLICATION DEFINITION (EXPLICIT NON-PRODUCTION BOUNDARY)
// ============================================================================

export const SAMPLE_DEMO_APPLICATION_ID = 'app_sample_school_demo' as const;

export interface ExtendedApplicationDefinition extends Omit<CfipreApplicationDefinition, 'applicationId'> {
  readonly applicationId: CfipreApplicationDefinition['applicationId'] | typeof SAMPLE_DEMO_APPLICATION_ID;
  readonly isSampleDemo: boolean;
  readonly productionEligible: boolean;
  readonly supportedAppVersionRange: string;
  readonly minSchemaMigrationVersion: number;
}

export const SAMPLE_DEMO_APPLICATION_DEFINITION: ExtendedApplicationDefinition = {
  applicationId: SAMPLE_DEMO_APPLICATION_ID,
  displayName: 'Curriculum Flow Sample & Demo School Application',
  version: '1.0.0',
  provisionable: true,
  isSampleDemo: true,
  productionEligible: false,
  supportedAppVersionRange: '>=1.0.0 <2.0.0',
  minSchemaMigrationVersion: 64,
  requiresSchoolInstanceFoundationF0: true,
  supportedDeploymentTargets: ['shared_application_infrastructure', 'dedicated_cloud_run_service'],
  compatibleWithApplications: [],
  incompatibleWithApplications: ['app_curriculum_server', 'app_research_analytics'],
  defaultFeatureIds: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
  supportedFeatureIds: [
    'school_instance_iam',
    'school_administration',
    'student_guardian_management',
    'attendance_punctuality',
    'curriculum_intelligence',
    'lesson_planning_delivery',
    'question_bank_assessment',
    'academic_records_reporting',
    'school_communications'
  ],
  templateIds: ['app-template-sample-school-demo@1.0.0', 'sirat-school-auth@1.0.0'],
  owningEngine: 'sampleDemoTemplateSandboxEngine',
  description:
    'Non-production sample/demo school application for evaluation and onboarding walkthroughs. Strictly isolated from live production tenants and synthetic data only.'
};

export function getExtendedApplicationCatalog(): readonly ExtendedApplicationDefinition[] {
  const canonicalApps: ExtendedApplicationDefinition[] = CFIPRE_APPLICATIONS.map(app => ({
    ...app,
    isSampleDemo: false,
    productionEligible: app.provisionable,
    supportedAppVersionRange:
      app.applicationId === 'app_research_analytics' ? '>=0.2.0 <1.0.0' : '>=1.0.0 <2.0.0',
    minSchemaMigrationVersion: 64
  }));
  return [...canonicalApps, SAMPLE_DEMO_APPLICATION_DEFINITION];
}

export function getExtendedApplication(applicationId: string): ExtendedApplicationDefinition | undefined {
  return getExtendedApplicationCatalog().find(a => String(a.applicationId) === applicationId.trim());
}

// ============================================================================
// CONFIGURATION SCHEMAS FOR NEW SCHOOL APPLICATION INSTANCES
// ============================================================================

export type SchoolAuthMethod =
  | 'password_mfa'
  | 'oidc_sso'
  | 'saml_sso'
  | 'passkey_webauthn';

export type SchoolMfaPolicy =
  | 'required_for_privileged'
  | 'required_for_all';

export interface NewSchoolAuthenticationConfig {
  siratFoundationEnabled: boolean;
  allowedAuthMethods: SchoolAuthMethod[];
  mfaPolicy: SchoolMfaPolicy;
  sessionIsolationMode: 'per_application_instance';
  adminEmail: string;
  idpIssuerUrl?: string;
}

export interface NewSchoolLandingPageConfig {
  schoolDisplayName: string;
  canonicalHostname: string;
  brandingPrimaryColor: string;
  publicPortalEnabled: boolean;
  loginEntryPath: string;
  supportEmail?: string;
}

export interface ActivationVerificationEvidence {
  featureId: string;
  verifiedAt: string;
  migrationVersionApplied: number;
  rlsVerified: boolean;
  healthCheckPassed: boolean;
  verifierIdentity: string;
}

export interface EnvironmentCapabilitiesSnapshot {
  /** Overrides discovered migration versions when explicitly provided (e.g. simulating missing migrations). */
  availableMigrationVersions?: number[];
  /** Active shared backend services (defaults to all canonical shared services if omitted). */
  availableSharedServices?: string[];
  /** Active database schemas (defaults to ['production', 'school_finance'] if omitted). */
  availableDatabaseSchemas?: string[];
  /** Whether object storage capability is configured. */
  storageConfigured?: boolean;
  /** Whether messaging/notification transport is configured. */
  messagingConfigured?: boolean;
  /** Whether tenant & application-instance RLS isolation is enforced. */
  tenantInstanceIsolationEnabled?: boolean;
  /** Whether IAM boundary / Central IAM verification is configured. */
  iamBoundaryConfigured?: boolean;
}

export interface FeatureCompatibilityEvaluationRequest {
  provisioningModel: FeatureIntelligenceProvisioningModel;
  applicationId?: string;
  applicationIds?: string[];
  applicationSuiteId?: string;
  featureSuiteId?: string;
  featureSuiteIds?: string[];
  selectedFeatures?: string[];
  optionalSuiteFeatures?: string[];
  /** Target runtime SemVer of the host application (defaults to registered catalog version). */
  targetApplicationVersion?: string;
  /** Optional explicit requested SemVer constraints per featureId (e.g. { secure_cbt: '^1.0.0' }). */
  requestedFeatureVersions?: Record<string, string>;
  /** Deployment target requested for this composition. */
  deploymentTarget?: 'shared_application_infrastructure' | 'dedicated_cloud_run_service' | 'dedicated_gcp_project';
  /** When false, missing mandatory dependencies fail with FEATURE_DEPENDENCY_MISSING instead of auto-resolving. Defaults to true. */
  autoResolveDependencies?: boolean;
  /** Required when provisioningModel === 'new_school_application_instance'. */
  authenticationConfig?: Partial<NewSchoolAuthenticationConfig>;
  /** Required when provisioningModel === 'new_school_application_instance'. */
  landingPageConfig?: Partial<NewSchoolLandingPageConfig>;
  /** Optional live/simulated environment capabilities to validate infrastructure prerequisites against. */
  environmentCapabilities?: EnvironmentCapabilitiesSnapshot;
  /** Optional post-activation verification evidence; ONLY features with verified evidence reach ACTIVATION_VERIFIED. */
  activationEvidence?: ActivationVerificationEvidence[];
  /** Optional custom dependency/conflict overrides for testing complex/cyclic/conflicting graphs. */
  customDependencyOverrides?: Record<string, readonly string[]>;
  customConflictOverrides?: Record<string, readonly string[]>;
  /**
   * Authoritative persisted state of an existing school application instance (Mode B).
   * Feature Intelligence NEVER treats provisioningModel='existing_application' alone as
   * proof that a live instance was inspected.
   */
  existingInstanceContext?: ExistingInstanceInspectionContext;
  /**
   * When true (mandatory for Mode B upgrades), evaluation FAILS CLOSED unless a valid
   * persisted `existingInstanceContext` (with applicationInstanceId & source='persisted_database_state')
   * is provided.
   */
  requirePersistedInstanceEvidence?: boolean;
}

// ============================================================================
// EVALUATION RESULTS & DETERMINISTIC CS-IIME REQUIREMENTS MANIFEST
// ============================================================================

export interface FeatureEvaluationRecord {
  featureId: string;
  canonicalCode: string;
  displayName: string;
  templateVersion: string;
  status: FeatureIntelligenceReadinessStatus;
  registryPresent: boolean;
  compatibleWithTargetApps: boolean;
  versionCompatible: boolean;
  dependenciesSatisfied: boolean;
  infrastructurePrerequisitesSatisfied: boolean;
  activationVerified: boolean;
  missingDependencies: string[];
  conflictingFeatures: string[];
  missingInfrastructurePrerequisites: string[];
  reasons: string[];
}

export interface CsIimeInfrastructureRequirementsManifest {
  manifestSchemaVersion: '1.0.0';
  mode: 'software_compatibility_and_requirements_only';
  gcpExecutionPerformed: false;
  provisioningModel: FeatureIntelligenceProvisioningModel;
  manifestHash: string;
  targetApplications: Array<{
    applicationId: string;
    version: string;
    isSampleDemo: boolean;
    productionEligible: boolean;
  }>;
  resolvedFeatureOrder: string[];
  requiredMigrations: number[];
  requiredDatabaseSchemas: string[];
  requiredDatabaseTables: string[];
  requiredBackendServices: string[];
  requiredSharedServices: string[];
  requiredStorageCapabilities: string[];
  requiredMessagingCapabilities: string[];
  requiredIamBoundaries: string[];
  requiredPermissions: string[];
  tenantIsolationRequirements: {
    rlsEnforced: true;
    applicationInstanceIsolationRequired: true;
    signedAuthorizationContextRequired: true;
    nonProductionDemoBoundary: boolean;
  };
  deploymentTarget: string;
  schoolInstanceBootstrapRequirements?: {
    siratFoundationF0Required: true;
    authenticationConfigVerified: boolean;
    landingPageConfigVerified: boolean;
    canonicalHostname?: string;
    mfaPolicy?: SchoolMfaPolicy;
  };
  existingInstanceInspection?: {
    verified: boolean;
    applicationInstanceId: string | null;
    tenantId: string | null;
    currentCompositionVersion: number | null;
    currentCompositionHash: string | null;
    currentlyInstalledFeatures: string[];
  };
}

export interface FeatureCompatibilityEvaluationResult {
  provisioningModel: FeatureIntelligenceProvisioningModel;
  overallStatus: FeatureIntelligenceReadinessStatus;
  provisionable: boolean;
  existingInstanceInspectionVerified: boolean;
  targetApplications: string[];
  targetApplicationVersion: string;
  deploymentTarget: string;
  requestedFeatures: string[];
  resolvedFeatures: string[];
  autoIncludedDependencies: string[];
  featureEvaluations: FeatureEvaluationRecord[];
  circularDependencies: string[][];
  conflicts: Array<{ featureA: string; featureB: string; reason: string }>;
  missingDependencies: Array<{ featureId: string; missingDependency: string }>;
  missingInfrastructurePrerequisites: string[];
  configValidationErrors: string[];
  blockingReasons: string[];
  warnings: string[];
  manifest: CsIimeInfrastructureRequirementsManifest;
}

// ============================================================================
// SEMVER VALIDATION ENGINE
// ============================================================================

export interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemVer(raw: string): ParsedSemVer | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3])
  };
}

export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function satisfiesSemVerRange(version: string, range: string): boolean {
  const parsed = parseSemVer(version);
  if (!parsed) return false;
  const clauses = range.trim().split(/\s+/).filter(Boolean);
  if (clauses.length === 0) return false;

  for (const clause of clauses) {
    if (clause.startsWith('>=')) {
      const target = parseSemVer(clause.slice(2));
      if (!target || compareSemVer(parsed, target) < 0) return false;
    } else if (clause.startsWith('<=')) {
      const target = parseSemVer(clause.slice(2));
      if (!target || compareSemVer(parsed, target) > 0) return false;
    } else if (clause.startsWith('>')) {
      const target = parseSemVer(clause.slice(1));
      if (!target || compareSemVer(parsed, target) <= 0) return false;
    } else if (clause.startsWith('<')) {
      const target = parseSemVer(clause.slice(1));
      if (!target || compareSemVer(parsed, target) >= 0) return false;
    } else if (clause.startsWith('^')) {
      const target = parseSemVer(clause.slice(1));
      if (!target) return false;
      if (compareSemVer(parsed, target) < 0) return false;
      const upper: ParsedSemVer =
        target.major > 0
          ? { major: target.major + 1, minor: 0, patch: 0 }
          : target.minor > 0
          ? { major: 0, minor: target.minor + 1, patch: 0 }
          : { major: 0, minor: 0, patch: target.patch + 1 };
      if (compareSemVer(parsed, upper) >= 0) return false;
    } else if (clause.startsWith('~')) {
      const target = parseSemVer(clause.slice(1));
      if (!target) return false;
      if (compareSemVer(parsed, target) < 0) return false;
      const upper: ParsedSemVer = { major: target.major, minor: target.minor + 1, patch: 0 };
      if (compareSemVer(parsed, upper) >= 0) return false;
    } else {
      const target = parseSemVer(clause.startsWith('=') ? clause.slice(1) : clause);
      if (!target || compareSemVer(parsed, target) !== 0) return false;
    }
  }
  return true;
}

// ============================================================================
// NEW SCHOOL INSTANCE CONFIGURATION VALIDATION (AUTH + LANDING PAGE)
// ============================================================================

const VALID_AUTH_METHODS = new Set<SchoolAuthMethod>([
  'password_mfa',
  'oidc_sso',
  'saml_sso',
  'passkey_webauthn'
]);

const VALID_MFA_POLICIES = new Set<SchoolMfaPolicy>([
  'required_for_privileged',
  'required_for_all'
]);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HOSTNAME_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export function validateNewSchoolAuthenticationConfig(
  config?: Partial<NewSchoolAuthenticationConfig>
): string[] {
  const errors: string[] = [];
  if (!config || typeof config !== 'object') {
    return ['authenticationConfig is required for new_school_application_instance provisioning.'];
  }
  if (config.siratFoundationEnabled !== true) {
    errors.push('authenticationConfig.siratFoundationEnabled must be true (mandatory F0 SIRAT foundation).');
  }
  if (!Array.isArray(config.allowedAuthMethods) || config.allowedAuthMethods.length === 0) {
    errors.push('authenticationConfig.allowedAuthMethods must include at least one supported authentication method.');
  } else {
    const invalidMethods = config.allowedAuthMethods.filter(m => !VALID_AUTH_METHODS.has(m));
    if (invalidMethods.length > 0) {
      errors.push(`authenticationConfig.allowedAuthMethods contains unsupported methods: ${invalidMethods.join(', ')}.`);
    }
    if (
      (config.allowedAuthMethods.includes('oidc_sso') || config.allowedAuthMethods.includes('saml_sso')) &&
      (!config.idpIssuerUrl || !/^https:\/\/[^\s]+$/i.test(config.idpIssuerUrl.trim()))
    ) {
      errors.push('authenticationConfig.idpIssuerUrl must be a valid https:// URL when SSO is enabled.');
    }
  }
  if (!config.mfaPolicy || !VALID_MFA_POLICIES.has(config.mfaPolicy)) {
    errors.push('authenticationConfig.mfaPolicy must be "required_for_privileged" or "required_for_all".');
  }
  if (config.sessionIsolationMode !== 'per_application_instance') {
    errors.push('authenticationConfig.sessionIsolationMode must be "per_application_instance".');
  }
  if (!config.adminEmail || !EMAIL_PATTERN.test(config.adminEmail.trim())) {
    errors.push('authenticationConfig.adminEmail must be a valid administrator email address.');
  }
  return errors;
}

export function validateNewSchoolLandingPageConfig(
  config?: Partial<NewSchoolLandingPageConfig>
): string[] {
  const errors: string[] = [];
  if (!config || typeof config !== 'object') {
    return ['landingPageConfig is required for new_school_application_instance provisioning.'];
  }
  if (!config.schoolDisplayName || config.schoolDisplayName.trim().length < 2) {
    errors.push('landingPageConfig.schoolDisplayName must be at least 2 characters.');
  }
  if (!config.canonicalHostname || !HOSTNAME_PATTERN.test(config.canonicalHostname.trim().toLowerCase())) {
    errors.push('landingPageConfig.canonicalHostname must be a valid lowercase DNS hostname (e.g. academy.curriculumflow.edu).');
  }
  if (!config.brandingPrimaryColor || !HEX_COLOR_PATTERN.test(config.brandingPrimaryColor.trim())) {
    errors.push('landingPageConfig.brandingPrimaryColor must be a 6-digit hex color (e.g. #0F4C81).');
  }
  if (typeof config.publicPortalEnabled !== 'boolean') {
    errors.push('landingPageConfig.publicPortalEnabled must be explicitly specified as a boolean.');
  }
  if (!config.loginEntryPath || !config.loginEntryPath.trim().startsWith('/')) {
    errors.push('landingPageConfig.loginEntryPath must start with "/".');
  }
  if (config.supportEmail !== undefined && !EMAIL_PATTERN.test(config.supportEmail.trim())) {
    errors.push('landingPageConfig.supportEmail must be a valid email address when supplied.');
  }
  return errors;
}

// ============================================================================
// CANONICAL SHARED SERVICES & INFRASTRUCTURE PREREQUISITE HELPERS
// ============================================================================

const ALL_KNOWN_SHARED_SERVICES = new Set<string>([
  'central_iam',
  'central_messaging',
  'central_storage',
  'central_ai_gateway',
  'central_curriculum',
  'central_textbooks',
  'central_payment_connectivity',
  'central_custom_domain_whitelabel',
  'central_hybrid_edge_sync'
]);

const STORAGE_REQUIRING_FEATURES = new Set<string>([
  'campus_logistics',
  'lesson_planning_delivery',
  'academic_records_reporting',
  'cf_hr'
]);

const MESSAGING_REQUIRING_FEATURES = new Set<string>([
  'school_communications'
]);

function extractSchemaFromTable(tableName: string): string {
  const dot = tableName.indexOf('.');
  return dot > 0 ? tableName.slice(0, dot) : 'production';
}

function getDefaultAvailableMigrations(): Set<number> {
  try {
    const migrationsDir = path.resolve(process.cwd(), 'src/db/migrations');
    const files = readdirSync(migrationsDir);
    const versions = new Set<number>();
    for (const name of files) {
      const m = /^(\d{3,})_[a-z0-9_]+\.sql$/.exec(name);
      if (m) versions.add(Number(m[1]));
    }
    return versions;
  } catch {
    return new Set<number>();
  }
}

function stableUniqueSorted<T extends string | number>(items: Iterable<T>): T[] {
  const unique = Array.from(new Set(items));
  return unique.sort((a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))));
}

function computeManifestHash(manifestWithoutHash: Omit<CsIimeInfrastructureRequirementsManifest, 'manifestHash'>): string {
  return createHash('sha256')
    .update(JSON.stringify(manifestWithoutHash))
    .digest('hex');
}

// ============================================================================
// MAIN COMPATIBILITY & FEATURE INTELLIGENCE ENGINE
// ============================================================================

export function evaluateFeatureCompatibility(
  request: FeatureCompatibilityEvaluationRequest
): FeatureCompatibilityEvaluationResult {
  const blockingReasons: string[] = [];
  const warnings: string[] = [];
  const configValidationErrors: string[] = [];
  const autoResolveDependencies = request.autoResolveDependencies ?? true;

  // ------------------------------------------------------------------
  // 1. Resolve target applications & initial requested features by model
  // ------------------------------------------------------------------
  const targetAppIds = new Set<string>();
  const rawRequestedFeatures = new Set<string>();
  let existingInstanceInspectionVerified = false;

  switch (request.provisioningModel) {
    case 'existing_application': {
      const appId = (request.applicationId || 'app_curriculum_flow').trim();
      targetAppIds.add(appId);
      const ctx = request.existingInstanceContext;
      if (ctx) {
        const ctxErrors: string[] = [];
        if (!ctx.applicationInstanceId?.trim()) {
          ctxErrors.push('existingInstanceContext.applicationInstanceId is required.');
        }
        if (!ctx.tenantId?.trim()) {
          ctxErrors.push('existingInstanceContext.tenantId is required.');
        }
        if (!ctx.schoolId?.trim()) {
          ctxErrors.push('existingInstanceContext.schoolId is required.');
        }
        if (!Number.isInteger(ctx.currentCompositionVersion) || ctx.currentCompositionVersion < 1) {
          ctxErrors.push('existingInstanceContext.currentCompositionVersion must be an integer >= 1.');
        }
        if (ctx.source !== 'persisted_database_state') {
          ctxErrors.push(
            `existingInstanceContext.source must be 'persisted_database_state' (received '${String(ctx.source)}').`
          );
        }
        if (!Array.isArray(ctx.installedFeatures) || ctx.installedFeatures.length === 0) {
          ctxErrors.push('existingInstanceContext.installedFeatures must contain the persisted installed features.');
        }
        if (ctxErrors.length > 0) {
          configValidationErrors.push(...ctxErrors);
          blockingReasons.push(
            `EXISTING_INSTANCE_INSPECTION_INVALID: ${ctxErrors.join(' ')}`
          );
        } else {
          existingInstanceInspectionVerified = true;
        }
      } else if (request.requirePersistedInstanceEvidence) {
        const msg =
          "EXISTING_INSTANCE_INSPECTION_REQUIRED: provisioningModel 'existing_application' cannot certify an existing-instance upgrade without an explicit applicationInstanceId and persisted database state snapshot.";
        configValidationErrors.push(msg);
        blockingReasons.push(msg);
      } else {
        warnings.push(
          "Evaluating 'existing_application' without persisted existingInstanceContext; existingInstanceInspectionVerified=false (not valid for Mode B live upgrades)."
        );
      }
      const app = getExtendedApplication(appId);
      if (app) {
        if (request.selectedFeatures && request.selectedFeatures.length > 0) {
          request.selectedFeatures.forEach(f => rawRequestedFeatures.add(f));
        } else if (ctx?.installedFeatures && ctx.installedFeatures.length > 0) {
          ctx.installedFeatures.forEach(f => rawRequestedFeatures.add(f));
        } else {
          app.defaultFeatureIds.forEach(f => rawRequestedFeatures.add(f));
        }
      }
      break;
    }
    case 'sample_demo_application': {
      const appId = (request.applicationId || SAMPLE_DEMO_APPLICATION_ID).trim();
      if (appId !== SAMPLE_DEMO_APPLICATION_ID) {
        blockingReasons.push(
          `Provisioning model 'sample_demo_application' requires applicationId '${SAMPLE_DEMO_APPLICATION_ID}', received '${appId}'.`
        );
      }
      targetAppIds.add(appId);
      warnings.push(
        'Sample/demo application is strictly non-production and restricted to synthetic demonstration data.'
      );
      const demoApp = SAMPLE_DEMO_APPLICATION_DEFINITION;
      if (request.selectedFeatures && request.selectedFeatures.length > 0) {
        request.selectedFeatures.forEach(f => rawRequestedFeatures.add(f));
      } else {
        demoApp.defaultFeatureIds.forEach(f => rawRequestedFeatures.add(f));
      }
      break;
    }
    case 'application_suite': {
      const suiteId = (request.applicationSuiteId || '').trim();
      const suite = CFIPRE_APPLICATION_SUITES.find(s => s.suiteId === suiteId);
      if (!suite) {
        blockingReasons.push(`Unknown application suite '${suiteId || '(empty)'}'.`);
      } else {
        suite.applicationIds.forEach(a => targetAppIds.add(a));
        suite.includedFeatureSuites.forEach(fsId => {
          const fs = getCanonicalFeatureSuite(fsId);
          fs?.requiredFeatureIds.forEach(f => rawRequestedFeatures.add(f));
        });
        suite.includedFeatures.forEach(f => rawRequestedFeatures.add(f));
        (request.selectedFeatures || []).forEach(f => rawRequestedFeatures.add(f));
      }
      break;
    }
    case 'feature_suite': {
      const suiteIds = [
        ...(request.featureSuiteId ? [request.featureSuiteId] : []),
        ...(request.featureSuiteIds || [])
      ].map(s => s.trim()).filter(Boolean);
      if (suiteIds.length === 0) {
        blockingReasons.push('feature_suite provisioning requires at least one featureSuiteId.');
      }
      const appId = (request.applicationId || 'app_curriculum_flow').trim();
      targetAppIds.add(appId);
      for (const sid of suiteIds) {
        const suite = getCanonicalFeatureSuite(sid);
        if (!suite) {
          blockingReasons.push(`Unknown canonical feature suite '${sid}'.`);
          continue;
        }
        suite.requiredFeatureIds.forEach(f => rawRequestedFeatures.add(f));
        const optAllowed = new Set<string>(suite.optionalFeatureIds);
        for (const opt of request.optionalSuiteFeatures || []) {
          if (optAllowed.has(opt)) {
            rawRequestedFeatures.add(opt);
          }
        }
      }
      (request.selectedFeatures || []).forEach(f => rawRequestedFeatures.add(f));
      break;
    }
    case 'individual_feature_combination': {
      const appId = (request.applicationId || 'app_curriculum_flow').trim();
      targetAppIds.add(appId);
      const selected = (request.selectedFeatures || []).map(f => f.trim()).filter(Boolean);
      if (selected.length === 0) {
        blockingReasons.push('individual_feature_combination requires at least one feature in selectedFeatures.');
      }
      selected.forEach(f => rawRequestedFeatures.add(f));
      break;
    }
    case 'complete_feature_suite': {
      const appId = (request.applicationId || 'app_curriculum_flow').trim();
      targetAppIds.add(appId);
      rawRequestedFeatures.add(CFIPRE_FOUNDATION_ID);
      CFIPRE_15_CANONICAL_FEATURE_IDS.forEach(f => rawRequestedFeatures.add(f));
      break;
    }
    case 'new_school_application_instance': {
      const appId = (request.applicationId || 'app_curriculum_flow').trim();
      targetAppIds.add(appId);
      rawRequestedFeatures.add(CFIPRE_FOUNDATION_ID);
      if (request.featureSuiteId || (request.featureSuiteIds && request.featureSuiteIds.length > 0)) {
        const suiteIds = [
          ...(request.featureSuiteId ? [request.featureSuiteId] : []),
          ...(request.featureSuiteIds || [])
        ];
        for (const sid of suiteIds) {
          const suite = getCanonicalFeatureSuite(sid);
          if (!suite) {
            blockingReasons.push(`Unknown canonical feature suite '${sid}'.`);
          } else {
            suite.requiredFeatureIds.forEach(f => rawRequestedFeatures.add(f));
          }
        }
      }
      if (request.selectedFeatures && request.selectedFeatures.length > 0) {
        request.selectedFeatures.forEach(f => rawRequestedFeatures.add(f));
      } else if (rawRequestedFeatures.size === 1) {
        rawRequestedFeatures.add('school_administration');
        rawRequestedFeatures.add('student_guardian_management');
      }

      // Mandatory authentication AND landing-page configuration validation
      const authErrors = validateNewSchoolAuthenticationConfig(request.authenticationConfig);
      const landingErrors = validateNewSchoolLandingPageConfig(request.landingPageConfig);
      configValidationErrors.push(...authErrors, ...landingErrors);
      if (configValidationErrors.length > 0) {
        blockingReasons.push(...configValidationErrors);
      }
      break;
    }
    default: {
      blockingReasons.push(`Unsupported provisioning model '${String(request.provisioningModel)}'.`);
    }
  }

  // Merge any explicit multi-application IDs
  for (const extraAppId of request.applicationIds || []) {
    if (extraAppId.trim()) targetAppIds.add(extraAppId.trim());
  }

  const targetAppsList = Array.from(targetAppIds);
  const resolvedApps: ExtendedApplicationDefinition[] = [];
  for (const appId of targetAppsList) {
    const def = getExtendedApplication(appId);
    if (!def) {
      blockingReasons.push(`Unknown target application '${appId}'.`);
      continue;
    }
    resolvedApps.push(def);
    if (!def.provisionable) {
      blockingReasons.push(
        `Application '${appId}' (${def.displayName}) is not provisionable as a school application instance.`
      );
    }
  }

  // Cross-application compatibility check
  for (let i = 0; i < resolvedApps.length; i++) {
    for (let j = i + 1; j < resolvedApps.length; j++) {
      const a = resolvedApps[i];
      const b = resolvedApps[j];
      if (
        (a.incompatibleWithApplications as readonly string[]).includes(b.applicationId) ||
        (b.incompatibleWithApplications as readonly string[]).includes(a.applicationId)
      ) {
        blockingReasons.push(
          `Target applications '${a.applicationId}' and '${b.applicationId}' are mutually incompatible.`
        );
      }
    }
  }

  // Validate target application SemVer version
  const primaryApp = resolvedApps[0];
  const targetApplicationVersion =
    (request.targetApplicationVersion || primaryApp?.version || '1.0.0').trim();
  const parsedTargetAppVersion = parseSemVer(targetApplicationVersion);
  let appVersionSupported = Boolean(parsedTargetAppVersion);
  if (!parsedTargetAppVersion) {
    blockingReasons.push(`Invalid targetApplicationVersion '${targetApplicationVersion}': must be valid SemVer (e.g. 1.0.0).`);
  } else if (primaryApp && !satisfiesSemVerRange(targetApplicationVersion, primaryApp.supportedAppVersionRange)) {
    appVersionSupported = false;
    blockingReasons.push(
      `Target application version '${targetApplicationVersion}' is outside supported range '${primaryApp.supportedAppVersionRange}' for '${primaryApp.applicationId}'.`
    );
  }

  // Validate deployment target compatibility
  const deploymentTarget =
    request.deploymentTarget ||
    primaryApp?.supportedDeploymentTargets[0] ||
    'shared_application_infrastructure';
  for (const app of resolvedApps) {
    if (!app.supportedDeploymentTargets.includes(deploymentTarget)) {
      blockingReasons.push(
        `Deployment target '${deploymentTarget}' is not supported by application '${app.applicationId}'.`
      );
    }
  }

  // ------------------------------------------------------------------
  // 2. Canonicalize requested features & resolve dependency graph + cycles
  // ------------------------------------------------------------------
  const requestedCanonical: string[] = [];
  const unknownRequested: string[] = [];

  for (const rawId of rawRequestedFeatures) {
    if (request.customDependencyOverrides && rawId in request.customDependencyOverrides) {
      requestedCanonical.push(rawId);
      continue;
    }
    const resolved = resolveCfipreFeatureIdentifier(rawId);
    if (resolved.canonicalFeatureId) {
      requestedCanonical.push(resolved.canonicalFeatureId);
    } else if (getCfipre15Feature(rawId)) {
      requestedCanonical.push(rawId);
    } else {
      unknownRequested.push(rawId);
      blockingReasons.push(`Unknown feature identifier '${rawId}'.`);
    }
  }

  // If any target app requires F0 and autoResolveDependencies is true, ensure F0 is in closure
  const uniqueRequested = Array.from(new Set(requestedCanonical));
  const requestedSet = new Set(uniqueRequested);

  const getDepsFor = (fid: string): readonly string[] => {
    if (request.customDependencyOverrides && fid in request.customDependencyOverrides) {
      return request.customDependencyOverrides[fid];
    }
    const def = getCfipre15Feature(fid);
    return def ? def.mandatoryDependencies : [];
  };

  const getConflictsFor = (fid: string): readonly string[] => {
    const out = new Set<string>();
    const def = getCfipre15Feature(fid);
    if (def) def.incompatibleWith.forEach(c => out.add(c));
    if (request.customConflictOverrides && fid in request.customConflictOverrides) {
      request.customConflictOverrides[fid].forEach(c => out.add(c));
    }
    return Array.from(out);
  };

  const isKnownFeature = (fid: string): boolean =>
    Boolean(
      getCfipre15Feature(fid) ||
      (request.customDependencyOverrides && fid in request.customDependencyOverrides)
    );

  const visited = new Set<string>();
  const activeStack: string[] = [];
  const topologicalOrder: string[] = [];
  const autoIncludedDependencies = new Set<string>();
  const circularDependencies: string[][] = [];
  const missingDependencies: Array<{ featureId: string; missingDependency: string }> = [];

  const visit = (fid: string, direct: boolean) => {
    const idx = activeStack.indexOf(fid);
    if (idx !== -1) {
      const cycle = [...activeStack.slice(idx), fid];
      circularDependencies.push(cycle);
      blockingReasons.push(`Circular feature dependency detected: ${cycle.join(' -> ')}.`);
      return;
    }
    if (visited.has(fid)) return;
    if (!isKnownFeature(fid)) {
      if (direct) {
        blockingReasons.push(`Unknown feature '${fid}'.`);
      }
      return;
    }

    activeStack.push(fid);
    for (const dep of getDepsFor(fid)) {
      if (!isKnownFeature(dep)) {
        missingDependencies.push({ featureId: fid, missingDependency: dep });
        blockingReasons.push(`Feature '${fid}' depends on unknown feature '${dep}'.`);
        continue;
      }
      if (!requestedSet.has(dep)) {
        if (!autoResolveDependencies) {
          missingDependencies.push({ featureId: fid, missingDependency: dep });
          blockingReasons.push(
            `Feature '${fid}' requires mandatory dependency '${dep}', which was not included in the selection.`
          );
          continue;
        }
        autoIncludedDependencies.add(dep);
      }
      visit(dep, false);
    }
    activeStack.pop();
    visited.add(fid);
    topologicalOrder.push(fid);
  };

  for (const fid of uniqueRequested) {
    visit(fid, true);
  }

  // Ensure F0 is enforced if any target application requires it
  const requiresF0 = resolvedApps.some(a => a.requiresSchoolInstanceFoundationF0);
  if (requiresF0 && !visited.has(CFIPRE_FOUNDATION_ID)) {
    if (autoResolveDependencies) {
      autoIncludedDependencies.add(CFIPRE_FOUNDATION_ID);
      visited.add(CFIPRE_FOUNDATION_ID);
      topologicalOrder.unshift(CFIPRE_FOUNDATION_ID);
    } else if (uniqueRequested.length > 0) {
      missingDependencies.push({
        featureId: uniqueRequested[0],
        missingDependency: CFIPRE_FOUNDATION_ID
      });
      blockingReasons.push(
        `Mandatory foundation '${CFIPRE_FOUNDATION_ID}' (F0 SIRAT) is required by the target application.`
      );
    }
  }

  // Detect mutual conflicts across the resolved set
  const resolvedSet = new Set(topologicalOrder);
  const conflicts: Array<{ featureA: string; featureB: string; reason: string }> = [];
  const seenConflictPairs = new Set<string>();
  for (const fid of topologicalOrder) {
    for (const conflictId of getConflictsFor(fid)) {
      if (resolvedSet.has(conflictId)) {
        const pairKey = [fid, conflictId].sort().join('::');
        if (!seenConflictPairs.has(pairKey)) {
          seenConflictPairs.add(pairKey);
          const reason = `Feature '${fid}' conflicts with '${conflictId}'.`;
          conflicts.push({ featureA: fid, featureB: conflictId, reason });
          blockingReasons.push(reason);
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // 3. Infrastructure prerequisites check (software-only, ZERO GCP calls)
  // ------------------------------------------------------------------
  const envCaps = request.environmentCapabilities || {};
  const availableMigrations = envCaps.availableMigrationVersions
    ? new Set(envCaps.availableMigrationVersions)
    : getDefaultAvailableMigrations();
  const availableSharedServices = envCaps.availableSharedServices
    ? new Set(envCaps.availableSharedServices)
    : ALL_KNOWN_SHARED_SERVICES;
  const availableSchemas = envCaps.availableDatabaseSchemas
    ? new Set(envCaps.availableDatabaseSchemas)
    : new Set(['production', 'attendance', 'school_finance']);
  const storageConfigured = envCaps.storageConfigured ?? true;
  const messagingConfigured = envCaps.messagingConfigured ?? true;
  const tenantInstanceIsolationEnabled = envCaps.tenantInstanceIsolationEnabled ?? true;
  const iamBoundaryConfigured = envCaps.iamBoundaryConfigured ?? true;

  const evidenceByFeature = new Map<string, ActivationVerificationEvidence>();
  for (const ev of request.activationEvidence || []) {
    if (ev?.featureId) evidenceByFeature.set(ev.featureId, ev);
  }

  const allMissingInfra = new Set<string>();
  const featureEvaluations: FeatureEvaluationRecord[] = [];
  const cycleMembers = new Set<string>(circularDependencies.flat());

  // Evaluate unknown requested features explicitly as FEATURE_INCOMPATIBLE
  for (const badId of unknownRequested) {
    featureEvaluations.push({
      featureId: badId,
      canonicalCode: 'UNKNOWN',
      displayName: badId,
      templateVersion: '0.0.0',
      status: 'FEATURE_INCOMPATIBLE',
      registryPresent: false,
      compatibleWithTargetApps: false,
      versionCompatible: false,
      dependenciesSatisfied: false,
      infrastructurePrerequisitesSatisfied: false,
      activationVerified: false,
      missingDependencies: [],
      conflictingFeatures: [],
      missingInfrastructurePrerequisites: [],
      reasons: [`Feature '${badId}' is not registered in the canonical feature catalog.`]
    });
  }

  for (const fid of topologicalOrder) {
    const def: Cfipre15FeatureDefinition | undefined = getCfipre15Feature(fid);
    const reasons: string[] = [];

    // Compatibility with target apps
    const compatibleWithTargetApps =
      resolvedApps.length > 0 &&
      resolvedApps.some(app =>
        def ? (app.supportedFeatureIds as readonly string[]).includes(fid) : true
      );
    if (!compatibleWithTargetApps && resolvedApps.length > 0) {
      reasons.push(
        `Feature '${fid}' is not supported by target application(s): ${targetAppsList.join(', ')}.`
      );
    }

    // SemVer version compatibility
    const templateVersion = def?.templateVersion || '1.0.0';
    let versionCompatible = appVersionSupported;
    const requestedRange = request.requestedFeatureVersions?.[fid];
    if (requestedRange && !satisfiesSemVerRange(templateVersion, requestedRange)) {
      versionCompatible = false;
      reasons.push(
        `Feature '${fid}' template version '${templateVersion}' does not satisfy requested version constraint '${requestedRange}'.`
      );
    }
    if (!appVersionSupported) {
      reasons.push(`Target application version '${targetApplicationVersion}' is not supported.`);
    }

    // Dependencies & cycles
    const featMissingDeps = missingDependencies
      .filter(m => m.featureId === fid)
      .map(m => m.missingDependency);
    const inCycle = cycleMembers.has(fid);
    if (inCycle) {
      reasons.push(`Feature '${fid}' participates in a circular dependency.`);
    }
    const dependenciesSatisfied = featMissingDeps.length === 0 && !inCycle;
    if (featMissingDeps.length > 0) {
      reasons.push(`Missing mandatory dependencies: ${featMissingDeps.join(', ')}.`);
    }

    // Conflicts
    const featConflicts = conflicts
      .filter(c => c.featureA === fid || c.featureB === fid)
      .map(c => (c.featureA === fid ? c.featureB : c.featureA));
    if (featConflicts.length > 0) {
      reasons.push(`Conflicts with selected feature(s): ${featConflicts.join(', ')}.`);
    }

    // Infrastructure prerequisites (migrations, DB schemas, shared services, storage, messaging, IAM, isolation)
    const featMissingInfra: string[] = [];
    if (def) {
      for (const migVer of def.migrationVersions) {
        if (!availableMigrations.has(migVer)) {
          featMissingInfra.push(`migration:${String(migVer).padStart(3, '0')}`);
        }
      }
      const requiredSchemas = new Set(def.databaseTables.map(extractSchemaFromTable));
      for (const schema of requiredSchemas) {
        if (!availableSchemas.has(schema)) {
          featMissingInfra.push(`db_schema:${schema}`);
        }
      }
      for (const svc of def.requiredSharedServices) {
        if (!availableSharedServices.has(svc)) {
          featMissingInfra.push(`shared_service:${svc}`);
        }
      }
      if (STORAGE_REQUIRING_FEATURES.has(fid) && !storageConfigured) {
        featMissingInfra.push('capability:object_storage');
      }
      if (MESSAGING_REQUIRING_FEATURES.has(fid) && !messagingConfigured) {
        featMissingInfra.push('capability:messaging_transport');
      }
    }
    if (!tenantInstanceIsolationEnabled) {
      featMissingInfra.push('isolation:tenant_application_instance_rls');
    }
    if (!iamBoundaryConfigured) {
      featMissingInfra.push('iam:central_iam_boundary');
    }

    featMissingInfra.forEach(p => allMissingInfra.add(p));
    const infrastructurePrerequisitesSatisfied = featMissingInfra.length === 0;
    if (!infrastructurePrerequisitesSatisfied) {
      reasons.push(`Missing infrastructure prerequisites: ${featMissingInfra.join(', ')}.`);
    }

    // Activation evidence check (NEVER assumed from registry presence!)
    const ev = evidenceByFeature.get(fid);
    const activationVerified = Boolean(
      ev &&
      ev.rlsVerified === true &&
      ev.healthCheckPassed === true &&
      typeof ev.verifiedAt === 'string' &&
      ev.verifiedAt.trim().length > 0 &&
      typeof ev.verifierIdentity === 'string' &&
      ev.verifierIdentity.trim().length > 0 &&
      (!def || def.migrationVersions.every(v => ev.migrationVersionApplied >= v))
    );

    // Determine exact status from the 8 canonical readiness states
    let status: FeatureIntelligenceReadinessStatus;
    if (!compatibleWithTargetApps || !versionCompatible || featConflicts.length > 0 || inCycle) {
      status = 'FEATURE_INCOMPATIBLE';
    } else if (!dependenciesSatisfied) {
      status = 'FEATURE_DEPENDENCY_MISSING';
    } else if (!infrastructurePrerequisitesSatisfied) {
      status = 'INFRASTRUCTURE_PREREQUISITE_MISSING';
    } else if (configValidationErrors.length > 0 || resolvedApps.some(a => !a.provisionable)) {
      status = 'PROVISIONING_BLOCKED';
    } else if (activationVerified) {
      status = 'ACTIVATION_VERIFIED';
    } else {
      status = 'PROVISIONING_SUPPORTED';
    }

    featureEvaluations.push({
      featureId: fid,
      canonicalCode: def?.code || 'CUSTOM',
      displayName: def?.displayName || fid,
      templateVersion,
      status,
      registryPresent: Boolean(def),
      compatibleWithTargetApps,
      versionCompatible,
      dependenciesSatisfied,
      infrastructurePrerequisitesSatisfied,
      activationVerified,
      missingDependencies: featMissingDeps,
      conflictingFeatures: featConflicts,
      missingInfrastructurePrerequisites: featMissingInfra,
      reasons
    });
  }

  // Propagate feature-level blocking reasons into overall blockingReasons
  for (const fe of featureEvaluations) {
    if (
      fe.status === 'FEATURE_INCOMPATIBLE' ||
      fe.status === 'FEATURE_DEPENDENCY_MISSING' ||
      fe.status === 'INFRASTRUCTURE_PREREQUISITE_MISSING'
    ) {
      for (const r of fe.reasons) {
        if (!blockingReasons.includes(r)) blockingReasons.push(r);
      }
    }
  }

  // ------------------------------------------------------------------
  // 4. Compute overall composition status across the 8 canonical states
  // ------------------------------------------------------------------
  let overallStatus: FeatureIntelligenceReadinessStatus;
  if (
    blockingReasons.length > 0 ||
    featureEvaluations.length === 0 ||
    featureEvaluations.some(f => f.status === 'PROVISIONING_BLOCKED')
  ) {
    if (
      featureEvaluations.some(f => f.status === 'INFRASTRUCTURE_PREREQUISITE_MISSING') &&
      !featureEvaluations.some(f => f.status === 'FEATURE_INCOMPATIBLE' || f.status === 'FEATURE_DEPENDENCY_MISSING') &&
      configValidationErrors.length === 0 &&
      resolvedApps.every(a => a.provisionable)
    ) {
      overallStatus = 'INFRASTRUCTURE_PREREQUISITE_MISSING';
    } else if (
      featureEvaluations.some(f => f.status === 'FEATURE_DEPENDENCY_MISSING') &&
      !featureEvaluations.some(f => f.status === 'FEATURE_INCOMPATIBLE') &&
      configValidationErrors.length === 0 &&
      resolvedApps.every(a => a.provisionable)
    ) {
      overallStatus = 'FEATURE_DEPENDENCY_MISSING';
    } else {
      overallStatus = 'PROVISIONING_BLOCKED';
    }
  } else if (featureEvaluations.every(f => f.status === 'ACTIVATION_VERIFIED')) {
    overallStatus = 'ACTIVATION_VERIFIED';
  } else {
    overallStatus = 'PROVISIONING_SUPPORTED';
  }

  const provisionable =
    overallStatus === 'PROVISIONING_SUPPORTED' || overallStatus === 'ACTIVATION_VERIFIED';

  // ------------------------------------------------------------------
  // 5. Build deterministic CS-IIME Infrastructure Requirements Manifest
  //    (ZERO GCP calls; pure deterministic handoff contract)
  // ------------------------------------------------------------------
  const requiredMigrations = new Set<number>([10, 61, 62, 63, 64]);
  const requiredDatabaseSchemas = new Set<string>(['production']);
  const requiredDatabaseTables = new Set<string>();
  const requiredBackendServices = new Set<string>(['unified-backend']);
  const requiredSharedServices = new Set<string>(['central_iam']);
  const requiredStorageCapabilities = new Set<string>();
  const requiredMessagingCapabilities = new Set<string>();
  const requiredIamBoundaries = new Set<string>([
    'sirat_school_instance_foundation_f0',
    'signed_postgres_authorization_context',
    'tenant_and_application_instance_rls'
  ]);
  const requiredPermissions = new Set<string>();

  for (const app of resolvedApps) {
    requiredBackendServices.add(app.owningEngine);
  }

  for (const fid of topologicalOrder) {
    const def = getCfipre15Feature(fid);
    if (!def) continue;
    def.migrationVersions.forEach(v => requiredMigrations.add(v));
    def.databaseTables.forEach(t => {
      requiredDatabaseTables.add(t);
      requiredDatabaseSchemas.add(extractSchemaFromTable(t));
    });
    requiredBackendServices.add(def.owningEngine);
    def.requiredSharedServices.forEach(s => requiredSharedServices.add(s));
    def.permissions.forEach(p => requiredPermissions.add(p));
    if (STORAGE_REQUIRING_FEATURES.has(fid)) {
      requiredStorageCapabilities.add('central_tenant_isolated_object_storage');
    }
    if (MESSAGING_REQUIRING_FEATURES.has(fid)) {
      requiredMessagingCapabilities.add('cmag_tenant_scoped_messaging_gateway');
    }
    if (fid === 'bursary_billing' || fid === 'school_finance') {
      requiredIamBoundaries.add('psp_webhook_signature_and_db_derived_tenant_binding');
    }
  }

  const isSampleDemo = resolvedApps.some(a => a.isSampleDemo);
  if (isSampleDemo) {
    requiredIamBoundaries.add('non_production_sample_demo_isolation_boundary');
  }

  const manifestBody: Omit<CsIimeInfrastructureRequirementsManifest, 'manifestHash'> = {
    manifestSchemaVersion: '1.0.0',
    mode: 'software_compatibility_and_requirements_only',
    gcpExecutionPerformed: false,
    provisioningModel: request.provisioningModel,
    targetApplications: resolvedApps
      .map(a => ({
        applicationId: String(a.applicationId),
        version: a.applicationId === primaryApp?.applicationId ? targetApplicationVersion : a.version,
        isSampleDemo: a.isSampleDemo,
        productionEligible: a.productionEligible
      }))
      .sort((a, b) => a.applicationId.localeCompare(b.applicationId)),
    resolvedFeatureOrder: [...topologicalOrder],
    requiredMigrations: stableUniqueSorted(requiredMigrations),
    requiredDatabaseSchemas: stableUniqueSorted(requiredDatabaseSchemas),
    requiredDatabaseTables: stableUniqueSorted(requiredDatabaseTables),
    requiredBackendServices: stableUniqueSorted(requiredBackendServices),
    requiredSharedServices: stableUniqueSorted(requiredSharedServices),
    requiredStorageCapabilities: stableUniqueSorted(requiredStorageCapabilities),
    requiredMessagingCapabilities: stableUniqueSorted(requiredMessagingCapabilities),
    requiredIamBoundaries: stableUniqueSorted(requiredIamBoundaries),
    requiredPermissions: stableUniqueSorted(requiredPermissions),
    tenantIsolationRequirements: {
      rlsEnforced: true,
      applicationInstanceIsolationRequired: true,
      signedAuthorizationContextRequired: true,
      nonProductionDemoBoundary: isSampleDemo
    },
    deploymentTarget,
    ...(request.provisioningModel === 'new_school_application_instance'
      ? {
          schoolInstanceBootstrapRequirements: {
            siratFoundationF0Required: true,
            authenticationConfigVerified:
              validateNewSchoolAuthenticationConfig(request.authenticationConfig).length === 0,
            landingPageConfigVerified:
              validateNewSchoolLandingPageConfig(request.landingPageConfig).length === 0,
            ...(request.landingPageConfig?.canonicalHostname
              ? { canonicalHostname: request.landingPageConfig.canonicalHostname.trim().toLowerCase() }
              : {}),
            ...(request.authenticationConfig?.mfaPolicy
              ? { mfaPolicy: request.authenticationConfig.mfaPolicy }
              : {})
          }
        }
      : {}),
    ...(request.provisioningModel === 'existing_application'
      ? {
          existingInstanceInspection: {
            verified: existingInstanceInspectionVerified,
            applicationInstanceId: request.existingInstanceContext?.applicationInstanceId ?? null,
            tenantId: request.existingInstanceContext?.tenantId ?? null,
            currentCompositionVersion:
              request.existingInstanceContext?.currentCompositionVersion ?? null,
            currentCompositionHash:
              request.existingInstanceContext?.currentCompositionHash ?? null,
            currentlyInstalledFeatures: [
              ...(request.existingInstanceContext?.installedFeatures ?? [])
            ]
          }
        }
      : {})
  };

  const manifest: CsIimeInfrastructureRequirementsManifest = {
    ...manifestBody,
    manifestHash: computeManifestHash(manifestBody)
  };

  return {
    provisioningModel: request.provisioningModel,
    overallStatus,
    provisionable,
    existingInstanceInspectionVerified,
    targetApplications: targetAppsList,
    targetApplicationVersion,
    deploymentTarget,
    requestedFeatures: uniqueRequested,
    resolvedFeatures: topologicalOrder,
    autoIncludedDependencies: Array.from(autoIncludedDependencies),
    featureEvaluations,
    circularDependencies,
    conflicts,
    missingDependencies,
    missingInfrastructurePrerequisites: stableUniqueSorted(allMissingInfra),
    configValidationErrors,
    blockingReasons,
    warnings,
    manifest
  };
}

/**
 * Returns the software-only feature intelligence catalog snapshot, explicitly classifying
 * unverified catalog entries as FEATURE_AVAILABLE (never ACTIVATION_VERIFIED).
 */
export function getFeatureIntelligenceCatalogSnapshot() {
  return {
    readinessStatuses: FEATURE_INTELLIGENCE_READINESS_STATUSES,
    provisioningModels: FEATURE_INTELLIGENCE_PROVISIONING_MODELS,
    applications: getExtendedApplicationCatalog().map(app => ({
      applicationId: app.applicationId,
      displayName: app.displayName,
      version: app.version,
      supportedAppVersionRange: app.supportedAppVersionRange,
      provisionable: app.provisionable,
      isSampleDemo: app.isSampleDemo,
      productionEligible: app.productionEligible,
      supportedDeploymentTargets: app.supportedDeploymentTargets
    })),
    applicationSuites: CFIPRE_APPLICATION_SUITES,
    featureSuites: CANONICAL_FEATURE_SUITES.map(s => ({
      suiteId: s.suiteId,
      name: s.name,
      version: s.version,
      requiredFeatureIds: s.requiredFeatureIds,
      optionalFeatureIds: s.optionalFeatureIds
    })),
    features: CFIPRE_15_FEATURE_INVENTORY.map(f => ({
      code: f.code,
      featureId: f.featureId,
      displayName: f.displayName,
      templateVersion: f.templateVersion,
      mandatoryDependencies: f.mandatoryDependencies,
      incompatibleWith: f.incompatibleWith,
      requiredSharedServices: f.requiredSharedServices,
      migrationVersions: f.migrationVersions,
      // Registry presence alone ONLY qualifies as FEATURE_AVAILABLE, never PROVISIONING_SUPPORTED or ACTIVATION_VERIFIED
      catalogStatus: 'FEATURE_AVAILABLE' as FeatureIntelligenceReadinessStatus
    }))
  };
}
