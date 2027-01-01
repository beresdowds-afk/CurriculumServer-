/**
 * Authoritative Canonical Composition Builder & Deterministic Composition Delta Engine
 *
 * Delegates ALL composition construction and validation to the single authoritative
 * Provisioning Composition Engine (`src/data/provisioningCompositionEngine.ts`) —
 * NEVER creating a competing composition engine.
 *
 * Enforces every Mode B upgrade safety invariant:
 *  - Mandatory foundation F0 (`school_instance_iam`) can NEVER be removed or disabled.
 *  - Dependencies required by remaining active features can NEVER be removed.
 *  - Feature disable/deprovision ALWAYS preserves school user data (read-locked archive,
 *    NEVER deletes tenant data).
 *  - Detects database architecture/provider/storage/deployment/central-service shifts,
 *    required forward migrations, PIAM triggers, CS-IIME scope, and Cloud Build scope.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  CANONICAL_FOUNDATION_ID,
  type CampusLogisticsCapabilityId,
  type CanonicalApplicationId,
  type CanonicalFeatureOrFoundationId,
  type CanonicalFeatureSuiteId,
  type CanonicalSchoolFeatureId,
  type DatabaseProvisioningStrategy,
  type ProvisioningCompositionModel,
  type ProvisioningCompositionRequest,
  type ProvisioningCompositionResult,
  type StorageStrategy
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  resolveCanonicalMigrationClosure
} from '../../packages/shared-types/src/canonicalMigrationRegistry';
import type {
  CanonicalInstanceCompositionRecord,
  CompositionDeltaCommercialImpact,
  CompositionDeltaFeatureAction,
  CompositionDeltaInfrastructureChange,
  CompositionDeltaPlan,
  SchoolApplicationDatabaseStrategy,
  SchoolStorageStrategy,
  UnifiedDatabaseProvider,
  UnifiedDeploymentTarget
} from '../../packages/shared-types/src/unifiedSchoolLifecycle';
import {
  CANONICAL_FEATURE_MANIFEST_VERSION,
  PROVISIONING_COMPOSITION_VERSION,
  SUITE_REGISTRY_VERSION,
  composeSchoolApplicationProvisioning,
  type CompositionEvaluationOptions
} from '../../src/data/provisioningCompositionEngine';
import {
  getCanonicalFeatureDefinition
} from '../../src/data/canonicalSchoolFeatureCatalog';

export interface BuildCanonicalCompositionInput {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  compositionVersion: number;
  previousCompositionVersion?: number | null;
  applicationId?: CanonicalApplicationId;
  applicationVersion?: string;
  iiapeProfileId?: string | null;
  iiapeProfileVersion?: number | null;
  provisioningModel: ProvisioningCompositionModel;
  selectedSuites?: CanonicalFeatureSuiteId[];
  selectedFeatures?: string[];
  selectedOptionalSuiteFeatures?: CanonicalSchoolFeatureId[];
  selectedCampusLogisticsCapabilities?: string[];
  deploymentArchitecture?: UnifiedDeploymentTarget;
  databaseStrategy?: SchoolApplicationDatabaseStrategy;
  databaseProvider?: UnifiedDatabaseProvider;
  storageStrategy?: SchoolStorageStrategy;
  entitledSuites?: CanonicalFeatureSuiteId[];
  entitledFeatures?: string[];
  entitledChildCapabilities?: string[];
  configurationVersions?: Record<string, string>;
  featureVersions?: Record<string, string>;
  suiteVersions?: Record<string, string>;
  approvalReference?: string | null;
  commercialEntitlementReferences?: string[];
  compositionOptions?: CompositionEvaluationOptions;
}

export interface BuiltCanonicalComposition {
  compositionResult: ProvisioningCompositionResult;
  record: CanonicalInstanceCompositionRecord;
}

function sha256Hex(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function resolveDatabaseProviderFromInputs(
  deploymentArchitecture: UnifiedDeploymentTarget,
  databaseStrategy: SchoolApplicationDatabaseStrategy,
  explicitProvider?: UnifiedDatabaseProvider
): UnifiedDatabaseProvider {
  if (explicitProvider) return explicitProvider;
  if (deploymentArchitecture === 'dedicated_gcp_project') return 'cloud_sql_postgres';
  if (databaseStrategy === 'dedicated_customer_gcp_project') return 'cloud_sql_postgres';
  return 'supabase_postgres';
}

function resolveDatabaseStrategyFromInputs(
  deploymentArchitecture: UnifiedDeploymentTarget,
  explicitStrategy?: SchoolApplicationDatabaseStrategy
): SchoolApplicationDatabaseStrategy {
  if (explicitStrategy) return explicitStrategy;
  if (deploymentArchitecture === 'dedicated_gcp_project') {
    return 'dedicated_customer_gcp_project';
  }
  if (deploymentArchitecture === 'dedicated_cloud_run') {
    return 'dedicated_database';
  }
  return 'shared_schema_isolated';
}

function computeRequiredMigrationsForFeatures(
  features: readonly CanonicalFeatureOrFoundationId[],
  options?: {
    childCapabilities?: readonly CampusLogisticsCapabilityId[];
    standaloneSchoolDatabaseOnly?: boolean;
  }
): number[] {
  const closure = resolveCanonicalMigrationClosure({
    features,
    childCapabilities: options?.childCapabilities,
    standaloneSchoolDatabaseOnly: options?.standaloneSchoolDatabaseOnly ?? false
  });
  return [...closure.orderedMigrations];
}

/**
 * Evaluates and constructs an authoritative CanonicalInstanceCompositionRecord
 * exclusively via `composeSchoolApplicationProvisioning`.
 */
export function buildCanonicalCompositionRecord(
  input: BuildCanonicalCompositionInput
): BuiltCanonicalComposition {
  const applicationId: CanonicalApplicationId = input.applicationId ?? 'app_curriculum_flow';
  const applicationVersion = input.applicationVersion?.trim() || '1.0.0';
  const deploymentArchitecture: UnifiedDeploymentTarget =
    input.deploymentArchitecture ?? 'shared_cloud_run';
  const databaseStrategy = resolveDatabaseStrategyFromInputs(
    deploymentArchitecture,
    input.databaseStrategy
  );
  const databaseProvider = resolveDatabaseProviderFromInputs(
    deploymentArchitecture,
    databaseStrategy,
    input.databaseProvider
  );
  const storageStrategy: SchoolStorageStrategy =
    input.storageStrategy ?? 'central_cloud_storage_tenant_prefix';

  const mappedDbArch: DatabaseProvisioningStrategy =
    deploymentArchitecture === 'dedicated_gcp_project'
      ? 'dedicated_infrastructure'
      : deploymentArchitecture === 'dedicated_cloud_run'
        ? 'dedicated_database'
        : 'shared_database';
  const mappedStorageStrategy: StorageStrategy =
    storageStrategy === 'private_drive' || storageStrategy === 'hybrid'
      ? storageStrategy
      : 'platform_storage';

  const compositionRequest: ProvisioningCompositionRequest = {
    applicationId,
    compositionModel: input.provisioningModel,
    selectedSuites: input.selectedSuites ?? [],
    selectedFeatures: input.selectedFeatures ?? [],
    optionalSuiteFeatures: input.selectedOptionalSuiteFeatures ?? [],
    campusLogisticsCapabilities: input.selectedCampusLogisticsCapabilities ?? [],
    deploymentArchitecture: mappedDbArch,
    storageStrategy: mappedStorageStrategy,
    entitledSuites: input.entitledSuites,
    entitledFeatures: input.entitledFeatures,
    entitledChildCapabilities: input.entitledChildCapabilities
      ? { campus_logistics: input.entitledChildCapabilities }
      : undefined,
    resolveLegacyAliases: true
  };

  const compositionResult = composeSchoolApplicationProvisioning(
    compositionRequest,
    input.compositionOptions
  );

  const resolvedInstallOrder = [...compositionResult.resolvedInstallOrder];
  const mandatoryFoundationFeatures: CanonicalFeatureOrFoundationId[] = [
    CANONICAL_FOUNDATION_ID
  ];
  const selectedOptionalFeatures = resolvedInstallOrder.filter(
    id => id !== CANONICAL_FOUNDATION_ID
  );

  const suiteVersions: Record<string, string> = {};
  for (const suiteId of compositionResult.selectedSuites) {
    suiteVersions[suiteId] =
      input.suiteVersions?.[suiteId] ?? SUITE_REGISTRY_VERSION;
  }

  const featureVersions: Record<string, string> = {};
  for (const featureId of resolvedInstallOrder) {
    featureVersions[featureId] =
      input.featureVersions?.[featureId] ?? CANONICAL_FEATURE_MANIFEST_VERSION;
  }

  const childCapabilities = [...compositionResult.resolvedCampusLogisticsCapabilities].sort();
  const optionalCapabilities = [...(input.selectedOptionalSuiteFeatures ?? [])].sort();

  const configurationVersions: Record<string, string> = {
    compositionEngineVersion: PROVISIONING_COMPOSITION_VERSION,
    deploymentArchitecture,
    databaseStrategy,
    databaseProvider,
    storageStrategy,
    ...(input.configurationVersions ?? {})
  };

  const standaloneSchoolDatabaseOnly = databaseStrategy !== 'shared_schema_isolated';
  const requiredMigrations = computeRequiredMigrationsForFeatures(resolvedInstallOrder, {
    childCapabilities,
    standaloneSchoolDatabaseOnly
  });
  const centralServiceEntitlements = compositionResult.centralServiceAssessments
    .filter(item => item.requiredBy.length > 0 && item.mode === 'mandatory')
    .map(item => item.serviceId)
    .sort();

  const canonicalHashPayload = {
    applicationId,
    applicationVersion,
    compositionModel: input.provisioningModel,
    selectedSuites: [...compositionResult.selectedSuites].sort(),
    suiteVersions,
    mandatoryFoundationFeatures,
    resolvedInstallOrder,
    featureVersions,
    childCapabilities,
    optionalCapabilities,
    configurationVersions,
    requiredMigrations,
    centralServiceEntitlements,
    deploymentArchitecture,
    databaseStrategy,
    databaseProvider,
    storageStrategy
  };

  const compositionHash = `sha256:${sha256Hex(canonicalHashPayload)}`;
  const now = new Date().toISOString();

  const record: CanonicalInstanceCompositionRecord = {
    compositionRecordId: `compv_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
    tenantId: input.tenantId,
    schoolId: input.schoolId,
    applicationInstanceId: input.applicationInstanceId,
    compositionVersion: input.compositionVersion,
    previousCompositionVersion: input.previousCompositionVersion ?? null,
    applicationId,
    applicationVersion,
    iiapeProfileId: input.iiapeProfileId ?? null,
    iiapeProfileVersion: input.iiapeProfileVersion ?? null,
    compositionModel: input.provisioningModel,
    selectedSuites: [...compositionResult.selectedSuites],
    suiteVersions,
    mandatoryFoundationFeatures,
    selectedOptionalFeatures,
    resolvedFeatures: [...resolvedInstallOrder],
    resolvedInstallOrder,
    featureVersions,
    childCapabilities,
    optionalCapabilities,
    configurationVersions,
    requiredMigrations,
    centralServiceEntitlements,
    deploymentArchitecture,
    databaseStrategy,
    databaseProvider,
    storageStrategy,
    compositionHash,
    approvalReference: input.approvalReference ?? null,
    commercialEntitlementReferences: [...(input.commercialEntitlementReferences ?? [])],
    status: 'draft',
    verifiedAt: null,
    activatedAt: null,
    createdAt: now,
    updatedAt: now
  };

  return {
    compositionResult,
    record
  };
}

export interface ComputeCompositionDeltaOptions {
  /** Optional explicit removal requests from operator/customer to validate safety invariants */
  explicitlyRequestedRemovals?: CanonicalFeatureOrFoundationId[];
  /** Whether removed features should be 'deprovision' (unbound runtime) vs 'disable' (soft off). Both preserve user data. */
  removalActionMode?: 'disable' | 'deprovision';
  /** Migrations already applied on the live instance database */
  appliedMigrations?: readonly number[];
  /** Existing commercial entitlements still active on the instance */
  existingEntitledFeatures?: readonly string[];
  existingEntitledSuites?: readonly string[];
}

/**
 * Computes transitive required dependencies for a set of canonical features.
 */
function computeTransitiveDependencies(
  features: readonly CanonicalFeatureOrFoundationId[]
): Set<CanonicalFeatureOrFoundationId> {
  const required = new Set<CanonicalFeatureOrFoundationId>();
  const queue: CanonicalFeatureOrFoundationId[] = [...features];
  const visited = new Set<CanonicalFeatureOrFoundationId>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const def = getCanonicalFeatureDefinition(current);
    if (!def) continue;
    for (const dep of def.dependencies) {
      required.add(dep);
      if (!visited.has(dep)) {
        queue.push(dep);
      }
    }
  }
  return required;
}

/**
 * Computes a deterministic, governance-checked Mode B Composition Delta Plan
 * between an instance's active verified composition and a proposed target composition.
 */
export function computeCompositionDelta(
  current: CanonicalInstanceCompositionRecord,
  target: CanonicalInstanceCompositionRecord,
  options: ComputeCompositionDeltaOptions = {}
): CompositionDeltaPlan {
  const blockingErrors: string[] = [];
  const warnings: string[] = [];

  // Identity invariance check: Mode B MUST NEVER replace tenant, school, or instance identity
  if (
    current.tenantId !== target.tenantId ||
    current.schoolId !== target.schoolId ||
    current.applicationInstanceId !== target.applicationInstanceId
  ) {
    blockingErrors.push(
      `IDENTITY_IMMUTABILITY_VIOLATION: Composition upgrade must target the exact same (tenant_id, school_id, application_instance_id).`
    );
  }

  const removalMode = options.removalActionMode ?? 'disable';
  const explicitRemovals = new Set<CanonicalFeatureOrFoundationId>(
    options.explicitlyRequestedRemovals ?? []
  );

  // Invariant 1: Mandatory foundation F0 can NEVER be removed or disabled
  if (
    explicitRemovals.has(CANONICAL_FOUNDATION_ID) ||
    !target.resolvedFeatures.includes(CANONICAL_FOUNDATION_ID)
  ) {
    blockingErrors.push(
      `MANDATORY_FOUNDATION_REMOVAL_FORBIDDEN: Mandatory foundation feature '${CANONICAL_FOUNDATION_ID}' (F0) cannot be removed or disabled from an existing school instance.`
    );
  }

  const currentFeatureSet = new Set<CanonicalFeatureOrFoundationId>(current.resolvedFeatures);
  const targetFeatureSet = new Set<CanonicalFeatureOrFoundationId>(target.resolvedFeatures);

  // Compute remaining active features (excluding explicitly requested removals)
  const remainingTargetFeatures = target.resolvedFeatures.filter(
    f => !explicitRemovals.has(f)
  );
  const depsRequiredByRemaining = computeTransitiveDependencies(remainingTargetFeatures);

  // Invariant 2: Reject removal of any dependency still required by a remaining active feature
  for (const requestedRemoval of explicitRemovals) {
    if (requestedRemoval === CANONICAL_FOUNDATION_ID) continue;
    if (depsRequiredByRemaining.has(requestedRemoval)) {
      const dependentFeatures = remainingTargetFeatures.filter(featureId => {
        if (featureId === requestedRemoval) return false;
        const deps = computeTransitiveDependencies([featureId]);
        return deps.has(requestedRemoval);
      });
      blockingErrors.push(
        `ACTIVE_DEPENDENCY_REMOVAL_FORBIDDEN: Cannot remove feature '${requestedRemoval}' because it is required by remaining active feature(s): ${dependentFeatures.join(', ')}.`
      );
    }
  }

  // Also detect implicit omission of a feature still required by remaining target features
  for (const currentFeature of current.resolvedFeatures) {
    if (
      !targetFeatureSet.has(currentFeature) &&
      depsRequiredByRemaining.has(currentFeature)
    ) {
      blockingErrors.push(
        `ACTIVE_DEPENDENCY_MISSING_IN_TARGET: Target composition omits dependency '${currentFeature}' required by remaining active features.`
      );
    }
  }

  const featureActions: CompositionDeltaFeatureAction[] = [];
  const featuresToInstall: CanonicalFeatureOrFoundationId[] = [];
  const featuresToConfigure: CanonicalFeatureOrFoundationId[] = [];
  const featuresToUpgrade: CanonicalFeatureOrFoundationId[] = [];
  const featuresToRetain: CanonicalFeatureOrFoundationId[] = [];
  const featuresToDisable: CanonicalFeatureOrFoundationId[] = [];
  const featuresToDeprovision: CanonicalFeatureOrFoundationId[] = [];

  const dependenciesToAdd: CanonicalFeatureOrFoundationId[] = [];
  const dependenciesToRetain: CanonicalFeatureOrFoundationId[] = [];
  const dependenciesSafeToRetire: CanonicalFeatureOrFoundationId[] = [];

  const currentDeps = computeTransitiveDependencies(current.resolvedFeatures);
  const targetDeps = computeTransitiveDependencies(target.resolvedFeatures);

  for (const dep of targetDeps) {
    if (!currentFeatureSet.has(dep)) {
      dependenciesToAdd.push(dep);
    } else {
      dependenciesToRetain.push(dep);
    }
  }

  const targetOrderIndex = new Map<CanonicalFeatureOrFoundationId, number>(
    target.resolvedInstallOrder.map((id, idx) => [id, idx])
  );

  // Classify target features in topological install order
  for (const featureId of target.resolvedInstallOrder) {
    const isFoundation = featureId === CANONICAL_FOUNDATION_ID;
    const fromVersion = current.featureVersions[featureId] ?? null;
    const toVersion = target.featureVersions[featureId] ?? CANONICAL_FEATURE_MANIFEST_VERSION;
    const installOrderIndex = targetOrderIndex.get(featureId) ?? 0;

    if (!currentFeatureSet.has(featureId)) {
      featuresToInstall.push(featureId);
      featureActions.push({
        featureId,
        action: 'install',
        fromVersion: null,
        toVersion,
        installOrderIndex,
        isMandatoryFoundation: isFoundation,
        preservesSchoolUserData: true,
        dataRetentionPolicy: 'active_read_write',
        reason: targetDeps.has(featureId)
          ? 'Install new feature and dependency required by target composition.'
          : 'Install newly selected feature in dependency-safe order.'
      });
      continue;
    }

    if (fromVersion && fromVersion !== toVersion) {
      featuresToUpgrade.push(featureId);
      featureActions.push({
        featureId,
        action: 'upgrade',
        fromVersion,
        toVersion,
        installOrderIndex,
        isMandatoryFoundation: isFoundation,
        preservesSchoolUserData: true,
        dataRetentionPolicy: 'active_read_write',
        reason: `Upgrade feature from ${fromVersion} to ${toVersion}.`
      });
      continue;
    }

    // Check if campus_logistics child capabilities or feature-level configuration changed
    const isCampusLogisticsChanged =
      featureId === 'campus_logistics' &&
      JSON.stringify([...current.childCapabilities].sort()) !==
        JSON.stringify([...target.childCapabilities].sort());
    const featureConfigKey = `feature:${featureId}`;
    const configChanged =
      current.configurationVersions[featureConfigKey] !==
      target.configurationVersions[featureConfigKey];

    if (isCampusLogisticsChanged || configChanged) {
      featuresToConfigure.push(featureId);
      featureActions.push({
        featureId,
        action: 'configure',
        fromVersion,
        toVersion,
        installOrderIndex,
        isMandatoryFoundation: isFoundation,
        preservesSchoolUserData: true,
        dataRetentionPolicy: 'active_read_write',
        reason: isCampusLogisticsChanged
          ? 'Reconfigure Campus Logistics (F15) active child capabilities without disrupting existing data.'
          : 'Apply updated feature configuration version.'
      });
      continue;
    }

    featuresToRetain.push(featureId);
    featureActions.push({
      featureId,
      action: 'retain',
      fromVersion,
      toVersion,
      installOrderIndex,
      isMandatoryFoundation: isFoundation,
      preservesSchoolUserData: true,
      dataRetentionPolicy: 'active_read_write',
      reason: 'Already installed at target version and configuration.'
    });
  }

  // Classify removed features (always preserving school user data)
  let removalOrderOffset = target.resolvedInstallOrder.length;
  for (const existingFeature of current.resolvedFeatures) {
    if (targetFeatureSet.has(existingFeature)) continue;
    if (existingFeature === CANONICAL_FOUNDATION_ID) continue;

    if (currentDeps.has(existingFeature) && !depsRequiredByRemaining.has(existingFeature)) {
      dependenciesSafeToRetire.push(existingFeature);
    }

    if (removalMode === 'deprovision') {
      featuresToDeprovision.push(existingFeature);
    } else {
      featuresToDisable.push(existingFeature);
    }

    featureActions.push({
      featureId: existingFeature,
      action: removalMode,
      fromVersion: current.featureVersions[existingFeature] ?? CANONICAL_FEATURE_MANIFEST_VERSION,
      toVersion: null,
      installOrderIndex: removalOrderOffset++,
      isMandatoryFoundation: false,
      preservesSchoolUserData: true,
      dataRetentionPolicy: 'preserve_tenant_data_read_locked',
      reason:
        removalMode === 'deprovision'
          ? 'Deprovision feature runtime binding while preserving all school user data in read-locked archive.'
          : 'Disable feature access while preserving all school user data intact.'
    });
    warnings.push(
      `Feature '${existingFeature}' will be ${removalMode === 'deprovision' ? 'deprovisioned' : 'disabled'} with tenant data strictly preserved (no destructive schema/row drop).`
    );
  }

  // Child capabilities delta (F15)
  const currentChildSet = new Set(current.childCapabilities);
  const targetChildSet = new Set(target.childCapabilities);
  const childCapabilitiesToAdd = target.childCapabilities.filter(c => !currentChildSet.has(c));
  const childCapabilitiesToRetain = target.childCapabilities.filter(c => currentChildSet.has(c));
  const childCapabilitiesToDisable = current.childCapabilities.filter(c => !targetChildSet.has(c));

  // Migrations delta (only forward-only unapplied migrations)
  const appliedMigrationSet = new Set<number>(
    options.appliedMigrations ?? current.requiredMigrations
  );
  const migrationsToRun = target.requiredMigrations
    .filter(v => !appliedMigrationSet.has(v))
    .sort((a, b) => a - b);

  // Infrastructure & architecture shifts
  const infrastructureChanges: CompositionDeltaInfrastructureChange[] = [];
  const piamTriggerReasons: string[] = [];

  if (current.databaseStrategy !== target.databaseStrategy) {
    const needsPiam =
      target.databaseStrategy === 'dedicated_customer_gcp_project' ||
      target.databaseStrategy === 'dedicated_database';
    infrastructureChanges.push({
      category: 'database_architecture',
      fromValue: current.databaseStrategy,
      toValue: target.databaseStrategy,
      requiresCsIimeExecution: true,
      requiresPiamApproval: needsPiam,
      requiresCloudBuildDeployment: true,
      summary: `Database isolation transition from '${current.databaseStrategy}' to '${target.databaseStrategy}'.`
    });
    if (needsPiam) {
      piamTriggerReasons.push(
        `Database architecture upgrade to '${target.databaseStrategy}' requires independent PIAM approval.`
      );
    }
  }

  if (current.databaseProvider !== target.databaseProvider) {
    const needsPiam = target.databaseProvider === 'cloud_sql_postgres';
    infrastructureChanges.push({
      category: 'database_provider',
      fromValue: current.databaseProvider,
      toValue: target.databaseProvider,
      requiresCsIimeExecution: true,
      requiresPiamApproval: needsPiam,
      requiresCloudBuildDeployment: true,
      summary: `Database provider change from '${current.databaseProvider}' to '${target.databaseProvider}'.`
    });
    if (needsPiam) {
      piamTriggerReasons.push(
        `Provisioning Cloud SQL PostgreSQL ('cloud_sql_postgres') requires independent PIAM approval.`
      );
    }
  }

  if (current.deploymentArchitecture !== target.deploymentArchitecture) {
    const needsPiam = target.deploymentArchitecture === 'dedicated_gcp_project';
    infrastructureChanges.push({
      category:
        target.deploymentArchitecture === 'dedicated_gcp_project'
          ? 'gcp_project_isolation'
          : 'deployment_architecture',
      fromValue: current.deploymentArchitecture,
      toValue: target.deploymentArchitecture,
      requiresCsIimeExecution: true,
      requiresPiamApproval: needsPiam,
      requiresCloudBuildDeployment: true,
      summary: `Deployment architecture transition from '${current.deploymentArchitecture}' to '${target.deploymentArchitecture}'.`
    });
    if (needsPiam) {
      piamTriggerReasons.push(
        `Dedicated customer GCP project deployment ('dedicated_gcp_project') requires independent PIAM approval.`
      );
    }
  }

  if (current.storageStrategy !== target.storageStrategy) {
    infrastructureChanges.push({
      category: 'storage_architecture',
      fromValue: current.storageStrategy,
      toValue: target.storageStrategy,
      requiresCsIimeExecution: true,
      requiresPiamApproval: target.storageStrategy === 'dedicated_gcp_bucket',
      requiresCloudBuildDeployment: false,
      summary: `Storage architecture transition from '${current.storageStrategy}' to '${target.storageStrategy}'.`
    });
    if (target.storageStrategy === 'dedicated_gcp_bucket') {
      piamTriggerReasons.push(
        `Dedicated GCP storage bucket provisioning requires independent PIAM approval.`
      );
    }
  }

  const currentCentralSet = new Set(current.centralServiceEntitlements);
  const addedCentralServices = target.centralServiceEntitlements.filter(
    s => !currentCentralSet.has(s)
  );
  for (const serviceId of addedCentralServices) {
    infrastructureChanges.push({
      category: 'central_service_entitlement',
      fromValue: 'unbound',
      toValue: serviceId,
      requiresCsIimeExecution: true,
      requiresPiamApproval: false,
      requiresCloudBuildDeployment: false,
      summary: `Bind central shared service entitlement '${serviceId}'.`
    });
  }

  // Payment / finance feature activation triggers PIAM oversight for privileged PSP/settlement wiring
  if (featuresToInstall.includes('school_finance')) {
    piamTriggerReasons.push(
      `Activating 'school_finance' introduces payment provider and financial ledger bindings requiring PIAM review.`
    );
  }

  const currentSuiteSet = new Set(current.selectedSuites);
  const targetSuiteSet = new Set(target.selectedSuites);
  const addedSuites = target.selectedSuites.filter(s => !currentSuiteSet.has(s));
  const removedSuites = current.selectedSuites.filter(s => !targetSuiteSet.has(s));

  const existingEntitledFeatureSet = new Set(options.existingEntitledFeatures ?? []);
  const existingEntitledSuiteSet = new Set(options.existingEntitledSuites ?? []);
  const hasUncoveredNewFeatures =
    existingEntitledFeatureSet.size > 0
      ? featuresToInstall.some(f => !existingEntitledFeatureSet.has(f))
      : featuresToInstall.length > 0;
  const hasUncoveredNewSuites =
    existingEntitledSuiteSet.size > 0
      ? addedSuites.some(s => !existingEntitledSuiteSet.has(s))
      : addedSuites.length > 0;

  const requiresEntitlementExpansion =
    addedSuites.length > 0 ||
    featuresToInstall.length > 0 ||
    addedCentralServices.length > 0 ||
    infrastructureChanges.some(c => c.category === 'deployment_architecture' || c.category === 'gcp_project_isolation');

  const commercialImpact: CompositionDeltaCommercialImpact = {
    addedSuites,
    removedSuites,
    addedFeatures: [...featuresToInstall],
    removedFeatures: [...featuresToDisable, ...featuresToDeprovision],
    addedCentralServices,
    requiresEntitlementExpansion,
    requiresCommercialReauthorization:
      hasUncoveredNewFeatures ||
      hasUncoveredNewSuites ||
      infrastructureChanges.some(c => c.requiresPiamApproval),
    preservesExistingValidEntitlements: true,
    summary: requiresEntitlementExpansion
      ? `Commercial entitlement update required for ${addedSuites.length} suite(s), ${featuresToInstall.length} feature(s), and ${infrastructureChanges.length} infrastructure change(s); existing valid entitlements remain preserved.`
      : 'No additional commercial entitlement expansion required; existing valid entitlements remain preserved.'
  };

  const deploymentChanges: string[] = [];
  if (current.applicationVersion !== target.applicationVersion) {
    deploymentChanges.push(
      `Application runtime version upgrade: ${current.applicationVersion} -> ${target.applicationVersion} via Google Cloud Build.`
    );
  }
  if (featuresToInstall.length > 0 || featuresToUpgrade.length > 0) {
    deploymentChanges.push(
      `Reconcile school application runtime composition manifest (${featuresToInstall.length} install, ${featuresToUpgrade.length} upgrade).`
    );
  }
  if (infrastructureChanges.some(c => c.requiresCloudBuildDeployment)) {
    deploymentChanges.push(
      `Redeploy Cloud Run service configuration via Google Cloud Build to bind updated infrastructure architecture.`
    );
  }

  const requiresCsIimeExecution =
    infrastructureChanges.some(c => c.requiresCsIimeExecution) ||
    migrationsToRun.length > 0 ||
    deploymentChanges.length > 0;

  const requiresCloudBuildDeployment =
    deploymentChanges.length > 0 ||
    infrastructureChanges.some(c => c.requiresCloudBuildDeployment);

  const verificationRequirements: string[] = [
    'Verify tenant_id, school_id, and application_instance_id remain unchanged after execution.',
    'Verify mandatory foundation feature F0 (school_instance_iam) remains active and healthy.',
    'Verify all target composition features and dependencies report active/configured state.'
  ];
  if (migrationsToRun.length > 0) {
    verificationRequirements.push(
      `Verify PostgreSQL 17 migrations [${migrationsToRun.join(', ')}] applied cleanly with checksum parity.`
    );
  }
  if (featuresToDisable.length > 0 || featuresToDeprovision.length > 0) {
    verificationRequirements.push(
      'Verify school user data rows for disabled/deprovisioned features remain intact and readable for audit.'
    );
  }
  if (requiresCloudBuildDeployment) {
    verificationRequirements.push(
      'Verify Google Cloud Build deployment completion and post-deployment /health runtime readiness.'
    );
  }

  const rollbackAndRecoveryActions: string[] = [
    `Preserve active composition version v${current.compositionVersion} (${current.compositionHash}) until post-upgrade verification passes.`,
    'Record step-level durable checkpoints to allow idempotent forward resume after partial failure.',
    `On unrecoverable failure, restore previous verified composition v${current.compositionVersion} without deleting school data or rolling back committed forward-only schema migrations.`
  ];

  const noOp =
    blockingErrors.length === 0 &&
    featuresToInstall.length === 0 &&
    featuresToConfigure.length === 0 &&
    featuresToUpgrade.length === 0 &&
    featuresToDisable.length === 0 &&
    featuresToDeprovision.length === 0 &&
    childCapabilitiesToAdd.length === 0 &&
    childCapabilitiesToDisable.length === 0 &&
    migrationsToRun.length === 0 &&
    infrastructureChanges.length === 0 &&
    current.applicationVersion === target.applicationVersion;

  const deltaHashPayload = {
    tenantId: current.tenantId,
    schoolId: current.schoolId,
    applicationInstanceId: current.applicationInstanceId,
    fromCompositionVersion: current.compositionVersion,
    toCompositionVersion: target.compositionVersion,
    fromCompositionHash: current.compositionHash,
    toCompositionHash: target.compositionHash,
    featureActions,
    childCapabilitiesToAdd,
    childCapabilitiesToDisable,
    migrationsToRun,
    infrastructureChanges
  };

  const deltaHash = `sha256:${sha256Hex(deltaHashPayload)}`;

  return {
    deltaId: `delta_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
    tenantId: current.tenantId,
    schoolId: current.schoolId,
    applicationInstanceId: current.applicationInstanceId,
    fromCompositionVersion: current.compositionVersion,
    toCompositionVersion: target.compositionVersion,
    fromCompositionHash: current.compositionHash,
    toCompositionHash: target.compositionHash,
    deltaHash,
    valid: blockingErrors.length === 0,
    noOp,
    blockingErrors,
    warnings,
    featureActions,
    featuresToInstall,
    featuresToConfigure,
    featuresToUpgrade,
    featuresToRetain,
    featuresToDisable,
    featuresToDeprovision,
    dependenciesToAdd,
    dependenciesToRetain,
    dependenciesSafeToRetire,
    childCapabilitiesToAdd,
    childCapabilitiesToRetain,
    childCapabilitiesToDisable,
    migrationsToRun,
    infrastructureChanges,
    deploymentChanges,
    verificationRequirements,
    rollbackAndRecoveryActions,
    commercialImpact,
    requiresPiamApproval: piamTriggerReasons.length > 0,
    piamTriggerReasons,
    requiresCsIimeExecution,
    requiresCloudBuildDeployment,
    preservesTenantIdentity: true,
    preservesSchoolUserData: true,
    computedAt: new Date().toISOString()
  };
}
