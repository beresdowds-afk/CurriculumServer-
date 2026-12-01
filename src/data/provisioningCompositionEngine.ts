/**
 * Authoritative Provisioning Composition Engine (Models A, B, C, D)
 *
 * Resolves school application provisioning requests using the Canonical School Feature
 * Architecture (F0 - F17), Standardised Feature Suites (5), and Central Shared Services (10):
 *  - Model A: Application only (+ mandatory foundation F0 school_instance_iam)
 *  - Model B: Application + feature suites
 *  - Model C: Application + individual features
 *  - Model D: Application + feature suites + individual features
 *
 * Guarantees:
 *  - Mandatory foundation F0 (school_instance_iam) is always injected for school apps.
 *  - Duplicate selections across suites and individual features are automatically deduplicated.
 *  - Retired feature IDs are blocked from silent independent provisioning.
 *  - Optional suite features (cf_hr in Administration, secure_cbt in Assessment) remain strictly optional.
 *  - Transitive dependencies are resolved in deterministic topological order.
 *  - Incompatible feature combinations & non-provisionable apps are rejected with explanations.
 *  - Unavailable/deferred central services (e.g. central_vehicle_tracking) produce explicit
 *    readiness blocks or explicitly supported degraded configurations — never silent false success.
 *  - Evidence-based readiness cannot be bypassed by bare published/provisionable flags.
 */

import {
  CANONICAL_FOUNDATION_ID,
  isCanonicalCentralServiceId,
  isCanonicalFeatureOrFoundationId,
  isCanonicalFeatureSuiteId,
  type CanonicalCentralServiceId,
  type CanonicalFeatureDefinition,
  type CanonicalFeatureOrFoundationId,
  type CanonicalFeatureSuiteId,
  type CentralServiceProvisioningAssessment,
  type ProvisioningCompositionRequest,
  type ProvisioningCompositionResult
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import type { ApplicationBuilderConfigurationV1 } from '../../packages/shared-types/src/apiContracts';
import {
  evaluateCanonicalFeatureEvidenceReadiness,
  getCanonicalApplicationOwnership,
  getCanonicalCentralServiceDefinition,
  getCanonicalFeatureDefinition,
  getCanonicalFeatureSuite,
  resolveToCanonicalIdentity
} from './canonicalSchoolFeatureCatalog';
import { SIRAT_AUTHENTICATION_TEMPLATE } from '../../packages/shared-types/src/schoolInstanceAuthTemplate';
import {
  INITIAL_REGISTERED_APPLICATIONS,
  INITIAL_REGISTERED_FEATURES,
  deriveFeatureReadiness
} from './applicationRegistryData';

export interface ComposeProvisioningOptions {
  /** Optional feature definition override map (used for testing evidence bypass & custom incompatibilities). */
  featureOverrides?: Readonly<Record<string, Partial<CanonicalFeatureDefinition>>>;
}

function getEffectiveFeature(
  id: CanonicalFeatureOrFoundationId,
  options?: ComposeProvisioningOptions
): CanonicalFeatureDefinition | undefined {
  const base = getCanonicalFeatureDefinition(id);
  if (!base) return undefined;
  const override = options?.featureOverrides?.[id];
  if (!override) return base;
  return {
    ...base,
    ...override,
    readinessEvidence: override.readinessEvidence
      ? { ...base.readinessEvidence, ...override.readinessEvidence }
      : base.readinessEvidence
  };
}

/**
 * Maps canonical features back to production-approved legacy capability IDs when emitting
 * a backward-compatible ApplicationBuilderConfigurationV1 for existing provisioning pipelines.
 */
function resolveBackwardCompatibleLegacyCapabilities(
  applicationId: string,
  canonicalIds: readonly CanonicalFeatureOrFoundationId[]
): { legacyCapabilities: string[]; legacyDependencies: Record<string, string[]> } {
  const legacySet = new Set<string>();
  const regMap = new Map(INITIAL_REGISTERED_FEATURES.map(f => [f.featureId, f]));

  const addWithDeps = (legacyId: string): boolean => {
    const reg = regMap.get(legacyId);
    if (!reg || !deriveFeatureReadiness(reg).productionReady || reg.applicationAssociation !== applicationId) {
      return false;
    }
    // Only include if all its legacy dependencies are also compatible with this application
    for (const dep of reg.dependencies) {
      const depReg = regMap.get(dep);
      if (!depReg || !deriveFeatureReadiness(depReg).productionReady || depReg.applicationAssociation !== applicationId) {
        return false;
      }
    }
    for (const dep of reg.dependencies) {
      addWithDeps(dep);
    }
    legacySet.add(legacyId);
    return true;
  };

  for (const cid of canonicalIds) {
    if (cid === CANONICAL_FOUNDATION_ID) continue;
    const def = getCanonicalFeatureDefinition(cid);
    if (!def) continue;
    for (const legacyId of def.provisioningRequirements.legacyCompatibilityIds) {
      if (addWithDeps(legacyId)) break;
    }
  }

  if (legacySet.size === 0 || canonicalIds.includes('school_administration')) {
    addWithDeps('feat_school_administration_identity');
  }

  const legacyCapabilities = [...legacySet];
  const legacyDependencies: Record<string, string[]> = {};
  for (const id of legacyCapabilities) {
    legacyDependencies[id] = [...(regMap.get(id)?.dependencies ?? [])];
  }
  return { legacyCapabilities, legacyDependencies };
}

export function composeSchoolApplicationProvisioning(
  request: ProvisioningCompositionRequest,
  options?: ComposeProvisioningOptions
): ProvisioningCompositionResult {
  const errors: string[] = [];
  const migrationWarnings: string[] = [];
  const deploymentArch = request.deploymentArchitecture ?? 'shared_database';
  const storageStrategy = request.storageStrategy ?? 'platform_storage';
  const requireReadiness = request.requireProductionReadiness !== false;

  const emptyResult = (): ProvisioningCompositionResult => ({
    valid: false,
    applicationId: request.applicationId,
    compositionModel: request.compositionModel,
    mandatoryFoundations: [],
    selectedSuites: [],
    resolvedCanonicalFeatures: [],
    resolvedInstallOrder: [],
    deduplicatedFeatures: [],
    autoIncludedDependencies: [],
    enabledOptionalCapabilities: {},
    centralServiceAssessments: [],
    readinessBlockedFeatures: [],
    migrationWarnings,
    errors: [...new Set(errors)],
    databaseArchitecture: {
      engine: 'postgresql',
      isolation: deploymentArch,
      tenantIsolationMode: 'forced_rls_tenant_scoped',
      schoolLocalTables: []
    },
    storageArchitecture: {
      strategy: storageStrategy,
      schoolIsolatedBuckets: [],
      quotaEnforced: true
    }
  });

  // 1. Validate Application Registration vs Provisioning Readiness
  const appOwnership = getCanonicalApplicationOwnership(request.applicationId);
  if (!appOwnership) {
    errors.push(`Unknown application '${request.applicationId}'.`);
    return emptyResult();
  }
  if (appOwnership.applicationRole === 'control_plane') {
    errors.push(
      `Application '${appOwnership.appId}' is the Curriculum Server control-plane and cannot be provisioned as a school instance.`
    );
    return emptyResult();
  }
  if (appOwnership.provisioningReadinessStatus !== 'production_provisionable' || !appOwnership.provisioningTemplateId) {
    errors.push(
      `Application '${appOwnership.appId}' is registered (${appOwnership.registrationStatus}) but has no production-ready provisioning template (${appOwnership.provisioningReadinessStatus}).`
    );
    return emptyResult();
  }

  // 2. Validate Composition Model semantics
  const rawSuites = request.selectedSuites ?? [];
  const rawFeatures = request.selectedFeatures ?? [];
  const rawOptionalSuiteFeatures = request.optionalSuiteFeatures ?? [];

  if (request.compositionModel === 'application_only' && (rawSuites.length > 0 || rawFeatures.length > 0)) {
    errors.push('Model A (application_only) must not specify selectedSuites or selectedFeatures.');
  }
  if (request.compositionModel === 'application_plus_suites' && rawSuites.length === 0) {
    errors.push('Model B (application_plus_suites) requires at least one feature suite.');
  }
  if (request.compositionModel === 'application_plus_suites' && rawFeatures.length > 0) {
    errors.push('Model B (application_plus_suites) must not specify individual selectedFeatures (use Model D instead).');
  }
  if (request.compositionModel === 'application_plus_features' && rawFeatures.length === 0) {
    errors.push('Model C (application_plus_features) requires at least one individual feature.');
  }
  if (request.compositionModel === 'application_plus_features' && rawSuites.length > 0) {
    errors.push('Model C (application_plus_features) must not specify selectedSuites (use Model D instead).');
  }
  if (request.compositionModel === 'application_plus_suites_and_features' && (rawSuites.length === 0 || rawFeatures.length === 0)) {
    errors.push('Model D (application_plus_suites_and_features) requires both selectedSuites and selectedFeatures.');
  }

  // 3. Always Inject Mandatory Foundations (F0: school_instance_iam)
  const mandatoryFoundations = [...appOwnership.mandatoryFoundationIds];
  const requestedCanonicalOrder: CanonicalFeatureOrFoundationId[] = [];
  const seenCounts = new Map<CanonicalFeatureOrFoundationId, number>();
  const enabledOptionalCapabilities: Record<string, string[]> = {};

  const recordSelection = (id: CanonicalFeatureOrFoundationId) => {
    seenCounts.set(id, (seenCounts.get(id) ?? 0) + 1);
    if (!requestedCanonicalOrder.includes(id)) {
      requestedCanonicalOrder.push(id);
    }
  };

  for (const fnd of mandatoryFoundations) {
    recordSelection(fnd);
  }

  // 4. Expand Selected Suites Strictly to Canonical Feature IDs
  const validatedSuites: CanonicalFeatureSuiteId[] = [];
  const allowedOptionalFromSelectedSuites = new Set<CanonicalFeatureOrFoundationId>();

  for (const suiteId of rawSuites) {
    if (!isCanonicalFeatureSuiteId(suiteId)) {
      errors.push(`Unknown feature suite '${suiteId}'.`);
      continue;
    }
    const suite = getCanonicalFeatureSuite(suiteId);
    if (!suite) {
      errors.push(`Feature suite '${suiteId}' not found in canonical catalog.`);
      continue;
    }
    if (suite.owningApplicationId !== appOwnership.appId) {
      errors.push(`Feature suite '${suiteId}' does not belong to application '${appOwnership.appId}'.`);
      continue;
    }
    if (!validatedSuites.includes(suiteId)) {
      validatedSuites.push(suiteId);
    }
    for (const fid of suite.requiredFeatureIds) {
      recordSelection(fid);
    }
    for (const optFid of suite.optionalFeatureIds) {
      allowedOptionalFromSelectedSuites.add(optFid);
    }
  }

  // Optional suite features (e.g. cf_hr in administration, secure_cbt in assessment)
  for (const optFid of rawOptionalSuiteFeatures) {
    if (!allowedOptionalFromSelectedSuites.has(optFid)) {
      errors.push(
        `Optional suite feature '${optFid}' is not an optional member of any selected suite (${validatedSuites.join(', ') || 'none'}).`
      );
      continue;
    }
    recordSelection(optFid);
  }

  // 5. Resolve Individual Feature Selections (Prevent Silent Provisioning of Retired IDs!)
  for (const rawFeatureId of rawFeatures) {
    const resolution = resolveToCanonicalIdentity(rawFeatureId);
    if (!resolution.found || !resolution.canonicalId) {
      errors.push(`Unknown feature '${rawFeatureId}'.`);
      continue;
    }

    if (resolution.destinationKind === 'central_service') {
      errors.push(
        `Central shared service '${rawFeatureId}' (canonical '${resolution.canonicalId}') cannot be selected as a school-owned feature; consume it via central service contracts.`
      );
      continue;
    }

    if (resolution.wasRetiredAlias) {
      if (!request.resolveLegacyAliases) {
        errors.push(
          `Retired feature ID '${rawFeatureId}' cannot be independently provisioned. Migrate to canonical feature '${resolution.canonicalId}'${resolution.optionalCapabilityId ? ` (optional capability '${resolution.optionalCapabilityId}')` : ''}.`
        );
        continue;
      }
      migrationWarnings.push(
        `Normalized retired feature ID '${rawFeatureId}' -> '${resolution.canonicalId}'${resolution.optionalCapabilityId ? ` [capability: ${resolution.optionalCapabilityId}]` : ''}.`
      );
      if (resolution.optionalCapabilityId) {
        const key = resolution.canonicalId;
        enabledOptionalCapabilities[key] = Array.from(
          new Set([...(enabledOptionalCapabilities[key] ?? []), resolution.optionalCapabilityId])
        );
      }
    }

    if (isCanonicalFeatureOrFoundationId(resolution.canonicalId)) {
      recordSelection(resolution.canonicalId);
    }
  }

  // Merge explicitly requested optional capabilities
  if (request.optionalCapabilities) {
    for (const [fid, caps] of Object.entries(request.optionalCapabilities)) {
      const def = getEffectiveFeature(fid as CanonicalFeatureOrFoundationId, options);
      if (!def) {
        errors.push(`Cannot configure optional capabilities for unknown canonical feature '${fid}'.`);
        continue;
      }
      const validCapIds = new Set(def.optionalCapabilities.map(c => c.capabilityId));
      for (const capId of caps) {
        if (!validCapIds.has(capId)) {
          errors.push(`Unknown optional capability '${capId}' on feature '${fid}'.`);
        } else {
          enabledOptionalCapabilities[fid] = Array.from(
            new Set([...(enabledOptionalCapabilities[fid] ?? []), capId])
          );
        }
      }
    }
  }

  // Track which features appeared more than once across suites + individual selections
  const deduplicatedFeatures = [...seenCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);

  // 6. Resolve Transitive Dependencies in Deterministic Topological Order + Detect Cycles/Incompatibilities
  const visited = new Set<CanonicalFeatureOrFoundationId>();
  const activeStack: CanonicalFeatureOrFoundationId[] = [];
  const installOrder: CanonicalFeatureOrFoundationId[] = [];
  const autoIncludedDeps = new Set<CanonicalFeatureOrFoundationId>();

  const visit = (fid: CanonicalFeatureOrFoundationId) => {
    const stackIdx = activeStack.indexOf(fid);
    if (stackIdx !== -1) {
      errors.push(`Circular feature dependency detected: ${[...activeStack.slice(stackIdx), fid].join(' -> ')}.`);
      return;
    }
    if (visited.has(fid)) return;

    const def = getEffectiveFeature(fid, options);
    if (!def) {
      errors.push(`Canonical feature '${fid}' missing definition.`);
      return;
    }
    if (!def.supportedApplications.includes(appOwnership.appId)) {
      errors.push(`Feature '${fid}' is not compatible with application '${appOwnership.appId}'.`);
      return;
    }

    activeStack.push(fid);
    for (const depId of def.dependencies) {
      if (!requestedCanonicalOrder.includes(depId)) {
        autoIncludedDeps.add(depId);
      }
      visit(depId);
    }
    activeStack.pop();
    visited.add(fid);
    installOrder.push(fid);
  };

  for (const fid of requestedCanonicalOrder) {
    visit(fid);
  }

  const resolvedSet = new Set<CanonicalFeatureOrFoundationId>(installOrder);

  // Check explicit incompatibilities
  for (const fid of installOrder) {
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;
    for (const incompat of def.incompatibleWith) {
      if (resolvedSet.has(incompat) && fid < incompat) {
        errors.push(`Incompatible feature combination: '${fid}' cannot be provisioned alongside '${incompat}'.`);
      }
    }
  }

  // 7. Validate Feature Configurations & Evidence-Based Production Readiness
  const readinessBlockedFeatures: Array<{ featureId: CanonicalFeatureOrFoundationId; reasons: string[] }> = [];
  const resolvedFeatureConfigs: Record<string, { templateId: string; templateVersion: string; settings: Record<string, unknown> }> = {};

  for (const fid of installOrder) {
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;

    // Evidence-based readiness check (cannot be bypassed by publishedFlag/provisionableFlag)
    if (requireReadiness) {
      const readiness = evaluateCanonicalFeatureEvidenceReadiness(def);
      if (!readiness.productionProvisioningAllowed) {
        readinessBlockedFeatures.push({ featureId: fid, reasons: readiness.blockingReasons });
        errors.push(
          `Feature '${fid}' failed evidence-based production readiness gate (${readiness.derivedLifecycleStage}): ${readiness.blockingReasons.join(' ')}`
        );
      }
    }

    // Validate supplied or default configuration
    const suppliedConfig = request.featureConfigurations?.[fid] ?? def.defaultConfiguration;
    const configValidation = def.validateConfiguration(suppliedConfig);
    if (!configValidation.valid) {
      for (const err of configValidation.errors) {
        errors.push(`Configuration error for '${fid}': ${err}`);
      }
    } else {
      resolvedFeatureConfigs[fid] = {
        templateId: def.provisioningRequirements.templateId,
        templateVersion: def.provisioningRequirements.templateVersion,
        settings: configValidation.sanitizedSettings ?? suppliedConfig
      };
    }
  }

  // 8. Evaluate Central Shared-Service Dependencies, Entitlements & Readiness (Honest Deferred Handling!)
  const entitledServices = new Set<CanonicalCentralServiceId>(
    request.entitledCentralServices ?? [
      'central_iam',
      'central_curriculum',
      'central_textbooks',
      'central_ai_gateway',
      'central_messaging',
      'central_storage',
      'central_payment_connectivity',
      'central_custom_domain_whitelabel',
      'central_hybrid_edge_sync'
    ]
  );

  const requiredServiceModes = new Map<CanonicalCentralServiceId, { mode: 'mandatory' | 'optional' | 'conditional'; consumers: string[] }>();

  const registerServiceDep = (
    serviceId: CanonicalCentralServiceId,
    mode: 'mandatory' | 'optional' | 'conditional',
    consumer: string
  ) => {
    const existing = requiredServiceModes.get(serviceId);
    const rank = { optional: 0, conditional: 1, mandatory: 2 };
    if (!existing) {
      requiredServiceModes.set(serviceId, { mode, consumers: [consumer] });
    } else {
      if (rank[mode] > rank[existing.mode]) existing.mode = mode;
      if (!existing.consumers.includes(consumer)) existing.consumers.push(consumer);
    }
  };

  for (const fid of installOrder) {
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;
    const activeCaps = new Set(enabledOptionalCapabilities[fid] ?? []);
    const activeSettings = resolvedFeatureConfigs[fid]?.settings ?? def.defaultConfiguration;

    for (const cdep of def.centralServiceDependencies) {
      let effectiveMode = cdep.mode;
      // Activate conditional dependencies when their triggering setting or optional capability is enabled
      if (fid === 'school_transport' && cdep.serviceId === 'central_vehicle_tracking') {
        const liveGpsRequested =
          activeCaps.has('central_gps_telemetry_tracking') ||
          activeSettings.enableLiveGpsTelemetry === true ||
          activeSettings.telemetryMode === 'central_vehicle_tracking';
        effectiveMode = liveGpsRequested ? 'mandatory' : 'conditional';
      }
      if (fid === 'school_finance' && cdep.serviceId === 'central_payment_connectivity') {
        const pspRequested =
          activeCaps.has('bursary_psp_multi_split') ||
          activeSettings.enableBursaryPspMultiSplit === true;
        effectiveMode = pspRequested ? 'mandatory' : 'conditional';
      }
      if (fid === 'question_bank_assessment' && cdep.serviceId === 'central_ai_gateway') {
        if (activeSettings.enableAiGroundedGeneration === true) {
          effectiveMode = 'conditional';
        }
      }
      registerServiceDep(cdep.serviceId, effectiveMode, fid);
    }
  }

  const centralServiceAssessments: CentralServiceProvisioningAssessment[] = [];
  for (const [serviceId, info] of requiredServiceModes.entries()) {
    const svc = getCanonicalCentralServiceDefinition(serviceId);
    if (!svc) {
      errors.push(`Unknown central shared service dependency '${serviceId}'.`);
      continue;
    }
    const entitled = entitledServices.has(serviceId);

    if (!svc.actuallyOperational || svc.operationalStatus === 'planned_deferred') {
      if (info.mode === 'mandatory') {
        centralServiceAssessments.push({
          serviceId,
          mode: info.mode,
          operationalStatus: svc.operationalStatus,
          entitled,
          status: 'blocked_unavailable',
          detail: `Central service '${serviceId}' is ${svc.operationalStatus} and cannot satisfy mandatory requirement for ${info.consumers.join(', ')}.`
        });
        errors.push(
          `Unavailable central service '${serviceId}' (${svc.operationalStatus}) blocks provisioning of ${info.consumers.join(', ')}.`
        );
      } else {
        centralServiceAssessments.push({
          serviceId,
          mode: info.mode,
          operationalStatus: svc.operationalStatus,
          entitled,
          status: 'degraded_deferred',
          detail: `Central service '${serviceId}' is ${svc.operationalStatus}; ${info.consumers.join(', ')} provisioned in explicitly supported degraded mode without claiming live telemetry.`
        });
      }
      continue;
    }

    if (!entitled) {
      if (info.mode === 'mandatory') {
        centralServiceAssessments.push({
          serviceId,
          mode: info.mode,
          operationalStatus: svc.operationalStatus,
          entitled: false,
          status: 'blocked_not_entitled',
          detail: `Missing required central service entitlement for '${serviceId}' needed by ${info.consumers.join(', ')}.`
        });
        errors.push(
          `Missing entitlement for mandatory central service '${serviceId}' required by ${info.consumers.join(', ')}.`
        );
      } else {
        centralServiceAssessments.push({
          serviceId,
          mode: info.mode,
          operationalStatus: svc.operationalStatus,
          entitled: false,
          status: 'degraded_deferred',
          detail: `Optional/conditional central service '${serviceId}' is not entitled; dependent features operate in degraded mode.`
        });
      }
      continue;
    }

    centralServiceAssessments.push({
      serviceId,
      mode: info.mode,
      operationalStatus: svc.operationalStatus,
      entitled: true,
      status: 'ready',
      detail: `Entitled and operational (${svc.operationalStatus}) for ${info.consumers.join(', ')}.`
    });
  }

  // 9. Aggregate Tenant-Local Database & Storage Architecture Requirements
  const schoolLocalTables = new Set<string>();
  const schoolIsolatedBuckets = new Set<string>();
  for (const fid of installOrder) {
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;
    for (const tbl of def.dataBoundary.databaseTables) schoolLocalTables.add(tbl);
    if (def.dataBoundary.storageInfrastructure === 'central_storage_school_isolated' && def.dataBoundary.storageNamespacePattern) {
      schoolIsolatedBuckets.add(def.dataBoundary.storageNamespacePattern);
    }
  }

  const valid = errors.length === 0;

  // 10. Generate Valid Standardized ApplicationBuilderConfigurationV1
  let builderConfiguration: ApplicationBuilderConfigurationV1 | undefined;
  if (valid) {
    const registeredApp = INITIAL_REGISTERED_APPLICATIONS.find(a => a.appId === appOwnership.appId);
    const { legacyCapabilities, legacyDependencies } = resolveBackwardCompatibleLegacyCapabilities(
      appOwnership.appId,
      installOrder
    );
    const capabilityVersions: Record<string, string> = {};
    for (const fid of installOrder) {
      const def = getEffectiveFeature(fid, options);
      if (!def) continue;
      capabilityVersions[fid] = def.version;
    }

    const readyCentralDeps = centralServiceAssessments
      .filter(a => a.status === 'ready' && isCanonicalCentralServiceId(a.serviceId))
      .map(a => a.serviceId);

    const authConfig = resolvedFeatureConfigs[CANONICAL_FOUNDATION_ID]?.settings ?? {};
    const enabledMethods = Array.isArray(request.authenticationOverrides?.enabledMethods)
      ? request.authenticationOverrides.enabledMethods
      : Array.isArray(authConfig.enabledMethods)
      ? (authConfig.enabledMethods as string[])
      : ['email_password', 'google_sso', 'phone_otp', 'email_otp'];

    builderConfiguration = {
      schemaVersion: 1,
      contractVersion: 1,
      applicationId: appOwnership.appId,
      applicationVersion: registeredApp?.version ?? '2.4.0',
      templates: [{ templateId: appOwnership.provisioningTemplateId, templateVersion: '1' }],
      enabledCapabilities: legacyCapabilities,
      capabilityDependencies: legacyDependencies,
      centralServiceDependencies: readyCentralDeps,
      configurationVersion: 1,
      deploymentArchitecture: deploymentArch,
      databaseStrategy: {
        engine: 'postgresql',
        isolation: deploymentArch
      },
      validationEvidence: {
        validatedAt: new Date().toISOString(),
        validator: 'application-configuration-contract',
        capabilityVersions,
        checks: [
          'canonical_application_ownership_verified',
          'mandatory_foundation_school_instance_iam_included',
          'suite_expansion_deduplicated',
          'feature_dependencies_resolved',
          'evidence_based_readiness_verified',
          'central_service_entitlements_and_readiness_checked',
          'tenant_database_and_storage_isolation_preserved'
        ]
      },
      featureConfigurations: resolvedFeatureConfigs,
      authenticationFoundation: {
        templateId: 'school_instance_authentication_template',
        templateVersion: SIRAT_AUTHENTICATION_TEMPLATE.templateVersion,
        mandatory: true,
        enabledMethods,
        registrationPolicy:
          request.authenticationOverrides?.registrationPolicy ??
          (authConfig.registrationPolicy as 'invitation_only' | 'approved_self_registration' | 'admin_created_only') ??
          'invitation_only',
        loginPolicy:
          request.authenticationOverrides?.loginPolicy ??
          (authConfig.loginPolicy as 'standard' | 'mfa_privileged' | 'mfa_all') ??
          'mfa_privileged'
      },
      compositionModel: request.compositionModel,
      mandatoryFoundations,
      selectedSuites: validatedSuites,
      canonicalFeatures: installOrder,
      optionalCapabilities: enabledOptionalCapabilities,
      storageArchitecture: {
        strategy: storageStrategy,
        schoolIsolatedBuckets: [...schoolIsolatedBuckets],
        quotaEnforced: true
      },
      centralServiceReadiness: centralServiceAssessments.map(a => ({
        serviceId: a.serviceId,
        status: a.status,
        detail: a.detail
      }))
    };
  }

  return {
    valid,
    applicationId: appOwnership.appId,
    compositionModel: request.compositionModel,
    mandatoryFoundations,
    selectedSuites: validatedSuites,
    resolvedCanonicalFeatures: [...installOrder],
    resolvedInstallOrder: installOrder,
    deduplicatedFeatures,
    autoIncludedDependencies: [...autoIncludedDeps],
    enabledOptionalCapabilities,
    centralServiceAssessments,
    readinessBlockedFeatures,
    migrationWarnings,
    errors: [...new Set(errors)],
    databaseArchitecture: {
      engine: 'postgresql',
      isolation: deploymentArch,
      tenantIsolationMode: 'forced_rls_tenant_scoped',
      schoolLocalTables: [...schoolLocalTables]
    },
    storageArchitecture: {
      strategy: storageStrategy,
      schoolIsolatedBuckets: [...schoolIsolatedBuckets],
      quotaEnforced: true
    },
    ...(builderConfiguration ? { builderConfiguration } : {})
  };
}
