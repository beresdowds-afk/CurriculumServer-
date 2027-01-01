/**
 * Authoritative Provisioning Composition Engine (F0–F15 Canonical Architecture)
 *
 * Supports all 4 canonical school provisioning models:
 *  - Model A: application_only (app + mandatory Foundation F0: school_instance_iam)
 *  - Model B: application_plus_suites (app + F0 + selected standardised suites + optional suite features)
 *  - Model C: application_plus_features (app + F0 + individual canonical features + optional/child capabilities)
 *  - Model D: application_plus_suites_and_features (app + F0 + suites + individual features, cleanly deduplicated)
 *
 * Architectural Guarantees:
 *  1. Mandatory Foundation F0 (school_instance_iam) is ALWAYS injected for school applications.
 *  2. F15 (campus_logistics) distinguishes parent feature from its 4 independently configurable,
 *     independently entitled, and independently readiness-evaluable child capabilities:
 *     digital_library, boarding_hostel, school_transport, central_vehicle_tracking_integration.
 *  3. Selecting F15 or logistics_support alone NEVER auto-activates unselected child capabilities.
 *  4. Legacy/retired feature IDs (including old F15–F17 IDs) cannot be independently provisioned
 *     unless resolveLegacyAliases=true, in which case they map strictly to canonical parent + exact
 *     child capability with compatibility warnings (never activating unselected siblings).
 *  5. Central shared services are evaluated per active parent feature AND per active child capability
 *     so Digital Library storage never blocks Boarding-only or Transport-only schools, and deferred
 *     central_vehicle_tracking blocks only central_vehicle_tracking_integration.
 *  6. Evidence-based readiness cannot be bypassed by publication/provisionable flags.
 */

import {
  CANONICAL_CENTRAL_SERVICE_IDS,
  CANONICAL_FOUNDATION_ID,
  isCampusLogisticsCapabilityId,
  isCanonicalFeatureOrFoundationId,
  type CampusLogisticsCapabilityId,
  type CanonicalCentralServiceId,
  type CanonicalChildCapabilityDefinition,
  type CanonicalFeatureDefinition,
  type CanonicalFeatureOrFoundationId,
  type CentralServiceAssessmentItem,
  type ChildCapabilityCompositionReadiness,
  type ProvisioningCompositionRequest,
  type ProvisioningCompositionResult
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import { resolveCanonicalMigrationClosure } from '../../packages/shared-types/src/canonicalMigrationRegistry';
import {
  evaluateCanonicalFeatureEntitlements,
  evaluateCanonicalFeatureEvidenceReadiness,
  evaluateChildCapabilityEvidenceReadiness,
  getCampusLogisticsChildCapability,
  getCanonicalApplicationOwnership,
  getCanonicalCentralServiceDefinition,
  getCanonicalFeatureDefinition,
  getCanonicalFeatureSuite,
  resolveToCanonicalIdentity
} from './canonicalSchoolFeatureCatalog';
import {
  AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE,
  SUPPORTED_APPLICATION_TEMPLATES,
  buildApplicationInstanceConfiguration,
  resolveAuthoritativeApplicationTemplate,
  resolveDatabaseProviderForArchitecture,
  type ApplicationInstanceConfiguration,
  type DeploymentArchitecture
} from './applicationInstanceConfiguration';
import { INITIAL_REGISTERED_FEATURES, deriveFeatureReadiness } from './applicationRegistryData';

export const PROVISIONING_COMPOSITION_VERSION = '2026.12.20-v2';
export const CANONICAL_FEATURE_MANIFEST_VERSION = 'f0-f15-v2.0.0';
export const SUITE_REGISTRY_VERSION = 'five-suites-v1.0.0';
export const COMMERCIAL_CONTRACT_VERSION = 'commercial-v1';

/**
 * Pure deterministic 64-bit hex fingerprint (browser- and Node-safe, zero Node crypto dependency)
 * so composition hashes are 100% reproducible across frontend previews and backend validation.
 */
function computeDeterministicCompositionHash(payload: unknown): string {
  const serialized = JSON.stringify(payload);
  let h1 = 0xdeadbeef ^ serialized.length;
  let h2 = 0x41c6ce57 ^ serialized.length;
  for (let i = 0; i < serialized.length; i += 1) {
    const ch = serialized.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const part1 = (h2 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h1 >>> 0).toString(16).padStart(8, '0');
  return `comp_${part1}${part2}`;
}

export interface CompositionEvaluationOptions {
  /** Optional feature definition overrides (used for unit tests simulating unready or incompatible states) */
  featureOverrides?: Partial<Record<CanonicalFeatureOrFoundationId, Partial<CanonicalFeatureDefinition>>>;
  /** Optional child capability definition overrides for testing independent F15 child readiness */
  childCapabilityOverrides?: Partial<Record<CampusLogisticsCapabilityId, Partial<CanonicalChildCapabilityDefinition>>>;
  /** Optional custom dependency overrides (used to verify cycle detection) */
  customDependencies?: Partial<Record<CanonicalFeatureOrFoundationId, readonly CanonicalFeatureOrFoundationId[]>>;
}

function getEffectiveFeature(
  id: CanonicalFeatureOrFoundationId,
  options?: CompositionEvaluationOptions
): CanonicalFeatureDefinition | undefined {
  const base = getCanonicalFeatureDefinition(id);
  if (!base) return undefined;
  const override = options?.featureOverrides?.[id];
  const depOverride = options?.customDependencies?.[id];
  if (!override && !depOverride) return base;
  return {
    ...base,
    ...override,
    dependencies: depOverride ?? override?.dependencies ?? base.dependencies
  };
}

function getEffectiveChildCapability(
  id: CampusLogisticsCapabilityId,
  options?: CompositionEvaluationOptions
): CanonicalChildCapabilityDefinition | undefined {
  const base = getCampusLogisticsChildCapability(id);
  if (!base) return undefined;
  const override = options?.childCapabilityOverrides?.[id];
  if (!override) return base;
  return {
    ...base,
    ...override
  };
}

function toLegacyCapabilities(
  canonicalIds: readonly CanonicalFeatureOrFoundationId[],
  activeCampusLogisticsChildren: readonly CampusLogisticsCapabilityId[],
  enabledOptionalCapabilities?: Record<string, string[]>
): string[] {
  const map: Record<CanonicalFeatureOrFoundationId, string[]> = {
    school_instance_iam: ['school_instance_authentication_template'],
    school_administration: ['feat_school_administration_identity'],
    student_guardian_management: ['feat_student_registration', 'parent_ward_security_hub'],
    cf_hr: ['feat_hr_management'],
    attendance_punctuality: ['feat_biometric_attendance'],
    curriculum_intelligence: ['ai_curriculum_advisor'],
    lesson_planning_delivery: ['feat_lesson_planning_approval', 'feat_teacher_delivery_tracking'],
    question_bank_assessment: ['feat_question_bank'],
    secure_cbt: ['secure_cbt_lockdown'],
    adaptive_learning_remedial: ['adaptive_remedial_engine'],
    academic_records_reporting: ['feat_academic_analytics'],
    // Canonical F20 School Finance (never maps to retired legacy feat_bursary_billing)
    school_finance: ['school_finance'],
    parent_guardian_engagement: ['parent_ward_security_hub'],
    school_communications: ['whatsapp_sms_broadcast'],
    gate_security_pickup: ['feat_logistics_gate_security'],
    campus_logistics: [],
    staff_payroll_management: ['staff_payroll_management']
  };

  const childMap: Record<CampusLogisticsCapabilityId, string[]> = {
    digital_library: ['feat_logistics_elibrary'],
    boarding_hostel: ['feat_logistics_boarding_house'],
    school_transport: ['feat_logistics_transportation'],
    central_vehicle_tracking_integration: []
  };

  const legacy = new Set<string>();
  for (const id of canonicalIds) {
    for (const item of map[id] || []) {
      legacy.add(item);
    }
  }
  if (
    canonicalIds.includes('school_finance') &&
    enabledOptionalCapabilities?.school_finance?.includes('bursary_psp_multi_split')
  ) {
    legacy.add('bursary_psp_multi_split');
  }
  if (canonicalIds.includes('campus_logistics')) {
    for (const childId of activeCampusLogisticsChildren) {
      for (const item of childMap[childId] || []) {
        legacy.add(item);
      }
    }
  }
  return [...legacy];
}

function toLegacySharedServiceId(id: CanonicalCentralServiceId): string | null {
  switch (id) {
    case 'central_curriculum':
    case 'central_textbooks':
    case 'central_messaging':
    case 'central_ai_gateway':
      return id;
    default:
      return null;
  }
}

export function composeSchoolApplicationProvisioning(
  request: ProvisioningCompositionRequest,
  options?: CompositionEvaluationOptions
): ProvisioningCompositionResult {
  const errors: string[] = [];
  const migrationWarnings: string[] = [];
  const legacyAliasResolutions: ProvisioningCompositionResult['legacyAliasResolutions'] = [];

  const deploymentStrategy = request.deploymentArchitecture ?? 'shared_schema_isolated';
  const storageStrategy = request.storageStrategy ?? 'platform_storage';

  // 1. Validate target application ownership and provisioning readiness
  const appDef = getCanonicalApplicationOwnership(request.applicationId);
  if (!appDef) {
    errors.push(`Unknown application '${request.applicationId}'.`);
  } else if (appDef.provisioningReadinessStatus !== 'production_provisionable') {
    errors.push(
      `Application '${appDef.appId}' (${appDef.name}) has provisioning status '${appDef.provisioningReadinessStatus}' and cannot be provisioned as a school instance.`
    );
  }

  const mandatoryFoundations = appDef ? [...appDef.mandatoryFoundationIds] : [CANONICAL_FOUNDATION_ID];

  // 2. Validate composition model inputs
  const selectedSuites = [...new Set(request.selectedSuites ?? [])];
  const selectedFeaturesRaw = [...(request.selectedFeatures ?? [])];
  const optionalSuiteFeaturesRaw = [...(request.optionalSuiteFeatures ?? [])];

  if (request.compositionModel === 'application_only') {
    if (selectedSuites.length > 0 || selectedFeaturesRaw.length > 0) {
      errors.push('Model A (application_only) does not permit selectedSuites or selectedFeatures.');
    }
  } else if (request.compositionModel === 'application_plus_suites') {
    if (selectedSuites.length === 0) {
      errors.push('Model B (application_plus_suites) requires at least one selected suite.');
    }
    if (selectedFeaturesRaw.length > 0) {
      errors.push(
        'Model B (application_plus_suites) does not permit individual selectedFeatures; use application_plus_suites_and_features (Model D) instead.'
      );
    }
  } else if (request.compositionModel === 'application_plus_features') {
    if (selectedFeaturesRaw.length === 0) {
      errors.push('Model C (application_plus_features) requires at least one selected feature.');
    }
    if (selectedSuites.length > 0) {
      errors.push(
        'Model C (application_plus_features) does not permit selectedSuites; use application_plus_suites_and_features (Model D) instead.'
      );
    }
  } else if (request.compositionModel === 'application_plus_suites_and_features') {
    if (selectedSuites.length === 0 && selectedFeaturesRaw.length === 0) {
      errors.push(
        'Model D (application_plus_suites_and_features) requires at least one selected suite or individual feature.'
      );
    }
  }

  // 3. Expand suites & resolve individual selections with strict deduplication
  const requestedCanonicalOrder: CanonicalFeatureOrFoundationId[] = [];
  const seenCounts = new Map<CanonicalFeatureOrFoundationId, number>();
  const enabledOptionalCapabilities: Record<string, string[]> = {};
  const requestedCampusLogisticsChildren = new Set<CampusLogisticsCapabilityId>();

  const recordSelection = (id: CanonicalFeatureOrFoundationId) => {
    const count = seenCounts.get(id) ?? 0;
    seenCounts.set(id, count + 1);
    if (count === 0) requestedCanonicalOrder.push(id);
  };

  const addCampusLogisticsChild = (rawCap: string, sourceLabel: string) => {
    const trimmed = rawCap.trim();
    if (!trimmed) return;
    if (!isCampusLogisticsCapabilityId(trimmed)) {
      errors.push(`Unsupported Campus Logistics child capability '${trimmed}' supplied in ${sourceLabel}.`);
      return;
    }
    requestedCampusLogisticsChildren.add(trimmed);
  };

  // Inject mandatory foundations (F0)
  for (const foundationId of mandatoryFoundations) {
    recordSelection(foundationId);
  }

  // Expand selected suites (never auto-includes optional suite features OR unselected F15 children)
  const allowedOptionalFromSelectedSuites = new Set<CanonicalFeatureOrFoundationId>();
  for (const suiteId of selectedSuites) {
    const suite = getCanonicalFeatureSuite(suiteId);
    if (!suite) {
      errors.push(`Unknown feature suite '${suiteId}'.`);
      continue;
    }
    if (appDef && suite.owningApplicationId !== appDef.appId) {
      errors.push(`Feature suite '${suiteId}' belongs to '${suite.owningApplicationId}', not '${appDef.appId}'.`);
    }
    for (const fid of suite.requiredFeatureIds) {
      recordSelection(fid);
    }
    for (const optId of suite.optionalFeatureIds) {
      allowedOptionalFromSelectedSuites.add(optId);
    }
    const defaultChildCaps = suite.provisioningConfiguration.defaultChildCapabilities?.campus_logistics ?? [];
    for (const capId of defaultChildCaps) {
      requestedCampusLogisticsChildren.add(capId);
    }
  }

  // Explicitly selected optional suite features (e.g., cf_hr in administration, secure_cbt in assessment)
  for (const optFid of optionalSuiteFeaturesRaw) {
    if (!allowedOptionalFromSelectedSuites.has(optFid)) {
      errors.push(
        `Optional suite feature '${optFid}' is not an eligible optional feature of the selected suites [${selectedSuites.join(', ')}].`
      );
      continue;
    }
    recordSelection(optFid);
  }

  // Resolve individual selected features (rejecting retired IDs unless resolveLegacyAliases=true)
  for (const rawFeatureId of selectedFeaturesRaw) {
    if (rawFeatureId.trim() === 'school_question_bank_content_provisioning') {
      recordSelection('question_bank_assessment');
      const list = enabledOptionalCapabilities.question_bank_assessment ?? [];
      if (!list.includes('school_question_bank_content_provisioning')) {
        list.push('school_question_bank_content_provisioning');
      }
      enabledOptionalCapabilities.question_bank_assessment = list;
      continue;
    }
    const resolution = resolveToCanonicalIdentity(rawFeatureId);
    if (!resolution.found || !resolution.canonicalId) {
      errors.push(`Unknown feature '${rawFeatureId}'.`);
      continue;
    }
    if (resolution.destinationKind === 'central_service') {
      errors.push(
        `Central shared service '${resolution.canonicalId}' (from '${rawFeatureId}') cannot be provisioned as a school-owned feature; consume it via central service entitlement contracts.`
      );
      continue;
    }
    if (resolution.wasRetiredAlias) {
      if (!request.resolveLegacyAliases) {
        errors.push(
          `Retired feature ID '${rawFeatureId}' cannot be independently provisioned. Use canonical feature '${resolution.canonicalId}'${resolution.childCapabilityId ? ` with child capability '${resolution.childCapabilityId}'` : resolution.optionalCapabilityId ? ` with optional capability '${resolution.optionalCapabilityId}'` : ''} (or pass resolveLegacyAliases=true for controlled migration).`
        );
        continue;
      }
      const warning =
        resolution.compatibilityWarning ||
        `Migrated retired feature ID '${rawFeatureId}' to canonical feature '${resolution.canonicalId}'${resolution.childCapabilityId ? ` (child capability '${resolution.childCapabilityId}')` : resolution.optionalCapabilityId ? ` (optional capability '${resolution.optionalCapabilityId}')` : ''}.`;
      migrationWarnings.push(warning);
      if (isCanonicalFeatureOrFoundationId(resolution.canonicalId)) {
        legacyAliasResolutions.push({
          inputId: rawFeatureId,
          canonicalId: resolution.canonicalId,
          ...(resolution.childCapabilityId ? { childCapabilityId: resolution.childCapabilityId } : {}),
          ...(resolution.optionalCapabilityId ? { optionalCapabilityId: resolution.optionalCapabilityId } : {}),
          warning
        });
      }
    }
    if (isCanonicalFeatureOrFoundationId(resolution.canonicalId)) {
      recordSelection(resolution.canonicalId);
      if (resolution.canonicalId === 'campus_logistics' && resolution.childCapabilityId) {
        requestedCampusLogisticsChildren.add(resolution.childCapabilityId);
      } else if (resolution.optionalCapabilityId) {
        const list = enabledOptionalCapabilities[resolution.canonicalId] ?? [];
        if (!list.includes(resolution.optionalCapabilityId)) {
          list.push(resolution.optionalCapabilityId);
        }
        enabledOptionalCapabilities[resolution.canonicalId] = list;
      }
    }
  }

  // Collect explicit F15 child capabilities from all supported request fields
  for (const rawCap of request.campusLogisticsCapabilities ?? []) {
    addCampusLogisticsChild(rawCap, 'campusLogisticsCapabilities');
  }
  for (const rawCap of request.childCapabilities?.campus_logistics ?? []) {
    addCampusLogisticsChild(rawCap, 'childCapabilities.campus_logistics');
  }
  for (const rawCap of request.optionalCapabilities?.campus_logistics ?? []) {
    addCampusLogisticsChild(rawCap, 'optionalCapabilities.campus_logistics');
  }
  const parentLogisticsCfg = request.featureConfigurations?.campus_logistics;
  if (parentLogisticsCfg && Array.isArray(parentLogisticsCfg.enabledChildCapabilities)) {
    for (const rawCap of parentLogisticsCfg.enabledChildCapabilities) {
      addCampusLogisticsChild(String(rawCap), 'featureConfigurations.campus_logistics.enabledChildCapabilities');
    }
  }

  // If child capabilities were explicitly requested for campus_logistics, ensure parent F15 is selected
  if (requestedCampusLogisticsChildren.size > 0 && !seenCounts.has('campus_logistics')) {
    recordSelection('campus_logistics');
  }

  // If school_transport child configuration explicitly turns on live GPS telemetry, engage central_vehicle_tracking_integration
  const transportChildCfg = request.childCapabilityConfigurations?.school_transport;
  if (
    transportChildCfg &&
    (transportChildCfg.enableLiveGpsTelemetry === true ||
      transportChildCfg.telemetryMode === 'central_vehicle_tracking')
  ) {
    requestedCampusLogisticsChildren.add('central_vehicle_tracking_integration');
    if (!seenCounts.has('campus_logistics')) {
      recordSelection('campus_logistics');
    }
  }

  // Validate explicit optionalCapabilities for non-F15 features
  for (const [fid, caps] of Object.entries(request.optionalCapabilities ?? {})) {
    if (!caps || fid === 'campus_logistics') continue;
    if (!isCanonicalFeatureOrFoundationId(fid)) {
      errors.push(`Cannot configure optional capabilities for unknown feature '${fid}'.`);
      continue;
    }
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;
    const validCapIds = new Set(def.optionalCapabilities.map(c => c.capabilityId));
    for (const capId of caps) {
      if (!validCapIds.has(capId)) {
        errors.push(`Feature '${fid}' does not declare optional capability '${capId}'.`);
      } else {
        const list = enabledOptionalCapabilities[fid] ?? [];
        if (!list.includes(capId)) list.push(capId);
        enabledOptionalCapabilities[fid] = list;
      }
    }
  }

  // 4. Optional school-level entitlement enforcement (parent + child)
  if (request.entitledFeatures || request.entitledChildCapabilities) {
    const entitlementEval = evaluateCanonicalFeatureEntitlements({
      entitledFeatures: request.entitledFeatures ?? [],
      entitledChildCapabilities: request.entitledChildCapabilities,
      requestedFeatures: requestedCanonicalOrder.filter(id => id !== CANONICAL_FOUNDATION_ID),
      requestedCampusLogisticsCapabilities: [...requestedCampusLogisticsChildren]
    });
    if (!entitlementEval.allowed) {
      errors.push(...entitlementEval.errors);
    }
    for (const mig of entitlementEval.legacyEntitlementMigrations) {
      migrationWarnings.push(mig.warning);
    }
  }

  // 5. Dependency graph resolution, cycle detection, and deterministic topological install order
  const visited = new Set<CanonicalFeatureOrFoundationId>();
  const activeStack: CanonicalFeatureOrFoundationId[] = [];
  const installOrder: CanonicalFeatureOrFoundationId[] = [];
  const autoIncludedDeps = new Set<CanonicalFeatureOrFoundationId>();

  const visit = (fid: CanonicalFeatureOrFoundationId) => {
    const stackIdx = activeStack.indexOf(fid);
    if (stackIdx !== -1) {
      const cycle = [...activeStack.slice(stackIdx), fid];
      errors.push(`Circular dependency detected: ${cycle.join(' -> ')}.`);
      return;
    }
    if (visited.has(fid)) return;

    const def = getEffectiveFeature(fid, options);
    if (!def) {
      errors.push(`Feature '${fid}' is not registered in the canonical catalog.`);
      return;
    }

    activeStack.push(fid);
    for (const dep of def.dependencies) {
      if (!seenCounts.has(dep)) {
        autoIncludedDeps.add(dep);
      }
      visit(dep);
    }
    // Also include mandatory dependencies of any selected F15 child capabilities
    if (fid === 'campus_logistics') {
      for (const capId of requestedCampusLogisticsChildren) {
        const childDef = getEffectiveChildCapability(capId, options);
        for (const dep of childDef?.dependencies ?? []) {
          if (dep !== 'campus_logistics') {
            if (!seenCounts.has(dep)) autoIncludedDeps.add(dep);
            visit(dep);
          }
        }
      }
    }
    activeStack.pop();
    visited.add(fid);
    installOrder.push(fid);
  };

  for (const fid of requestedCanonicalOrder) {
    visit(fid);
  }

  // 6. Check application compatibility & pairwise incompatibilities
  const resolvedSet = new Set<CanonicalFeatureOrFoundationId>(installOrder);
  for (const fid of installOrder) {
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;
    if (appDef && !def.supportedApplications.includes(appDef.appId)) {
      errors.push(`Feature '${fid}' does not support application '${appDef.appId}'.`);
    }
    for (const incompat of def.incompatibleWith) {
      if (resolvedSet.has(incompat) && fid < incompat) {
        errors.push(`Incompatible feature combination: '${fid}' cannot be provisioned alongside '${incompat}'.`);
      }
    }
  }

  // 7. Evidence-based parent readiness + parent configuration validation
  const readinessBlockedFeatures: Array<{ featureId: CanonicalFeatureOrFoundationId; reasons: string[] }> = [];
  for (const fid of installOrder) {
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;

    const readiness = evaluateCanonicalFeatureEvidenceReadiness(def);
    if (!readiness.productionProvisioningAllowed) {
      readinessBlockedFeatures.push({ featureId: fid, reasons: readiness.blockingReasons });
      errors.push(
        `Feature '${fid}' is blocked from production provisioning (stage=${readiness.derivedLifecycleStage}): ${readiness.blockingReasons.join(' ')}`
      );
    }

    const suppliedCfg = request.featureConfigurations?.[fid];
    if (suppliedCfg !== undefined) {
      const cfgValidation = def.validateConfiguration(suppliedCfg);
      if (!cfgValidation.valid) {
        errors.push(`Invalid configuration for '${fid}': ${cfgValidation.errors.join(' ')}`);
      }
    }
  }

  // 8. Independent F15 child capability readiness, configuration, and central service evaluation
  const entitledServicesSet = request.entitledCentralServices
    ? new Set<CanonicalCentralServiceId>(request.entitledCentralServices)
    : new Set<CanonicalCentralServiceId>(CANONICAL_CENTRAL_SERVICE_IDS);

  const childCapabilityReadiness: ChildCapabilityCompositionReadiness[] = [];
  const activeCampusLogisticsCapabilities: CampusLogisticsCapabilityId[] = [];

  if (resolvedSet.has('campus_logistics')) {
    for (const capId of requestedCampusLogisticsChildren) {
      const childDef = getEffectiveChildCapability(capId, options);
      if (!childDef) {
        errors.push(`Unsupported Campus Logistics child capability '${capId}'.`);
        continue;
      }

      const reasons: string[] = [];
      let status: ChildCapabilityCompositionReadiness['status'] = 'ready';

      // Child configuration validation
      const suppliedChildCfg = request.childCapabilityConfigurations?.[capId];
      if (suppliedChildCfg !== undefined) {
        const cfgVal = childDef.validateConfiguration(suppliedChildCfg);
        if (!cfgVal.valid) {
          status = 'blocked_config';
          reasons.push(...cfgVal.errors);
        }
      }

      // Independent child evidence readiness
      const childEvidence = evaluateChildCapabilityEvidenceReadiness(childDef);
      if (!childEvidence.productionProvisioningAllowed) {
        if (childDef.operationalStatus === 'readiness_gated_deferred') {
          status = 'blocked_deferred';
        } else if (status === 'ready') {
          status = 'blocked_evidence';
        }
        reasons.push(...childEvidence.blockingReasons);
      }

      // Independent child mandatory central service checks
      for (const cdep of childDef.centralServiceDependencies) {
        if (cdep.mode !== 'mandatory') continue;
        const svc = getCanonicalCentralServiceDefinition(cdep.serviceId);
        if (!svc || !svc.actuallyOperational || svc.operationalStatus === 'planned_deferred') {
          status = 'blocked_deferred';
          reasons.push(
            `Child capability '${capId}' requires central service '${cdep.serviceId}', which is '${svc?.operationalStatus ?? 'unknown'}' and cannot be provisioned.`
          );
        } else if (!entitledServicesSet.has(cdep.serviceId)) {
          if (status === 'ready') status = 'blocked_entitlement';
          reasons.push(
            `Child capability '${capId}' requires entitlement for mandatory central service '${cdep.serviceId}'.`
          );
        }
      }

      const uniqueReasons = [...new Set(reasons)];
      const ready = uniqueReasons.length === 0;
      childCapabilityReadiness.push({
        parentFeatureId: 'campus_logistics',
        capabilityId: capId,
        templateId: childDef.templateId,
        templateVersion: childDef.templateVersion,
        ready,
        status: ready ? 'ready' : status,
        reasons: uniqueReasons
      });

      if (ready) {
        activeCampusLogisticsCapabilities.push(capId);
      } else if (
        request.allowPartialReadyChildCapabilities &&
        capId === 'central_vehicle_tracking_integration'
      ) {
        migrationWarnings.push(
          `Excluded deferred optional child capability 'central_vehicle_tracking_integration' (${uniqueReasons.join(' ')}); unrelated Campus Logistics capabilities remain provisionable.`
        );
      } else {
        errors.push(`Campus Logistics child capability '${capId}' blocked: ${uniqueReasons.join(' ')}`);
      }
    }
  }

  if (activeCampusLogisticsCapabilities.length > 0) {
    enabledOptionalCapabilities.campus_logistics = [...activeCampusLogisticsCapabilities];
  }

  // 9. Central shared service dependency, entitlement, and honest readiness evaluation
  //    (Aggregated across active parent features AND active child capabilities ONLY!)
  const serviceUsage = new Map<
    CanonicalCentralServiceId,
    { requiredBy: Set<CanonicalFeatureOrFoundationId>; mode: 'mandatory' | 'optional' | 'conditional'; active: boolean }
  >();

  const recordServiceUsage = (
    serviceId: CanonicalCentralServiceId,
    fid: CanonicalFeatureOrFoundationId,
    mode: 'mandatory' | 'optional' | 'conditional',
    active: boolean
  ) => {
    const existing = serviceUsage.get(serviceId);
    if (!existing) {
      serviceUsage.set(serviceId, { requiredBy: new Set([fid]), mode, active });
    } else {
      existing.requiredBy.add(fid);
      if (mode === 'mandatory') existing.mode = 'mandatory';
      else if (mode === 'conditional' && existing.mode === 'optional') existing.mode = 'conditional';
      if (active) existing.active = true;
    }
  };

  for (const fid of installOrder) {
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;

    for (const cdep of def.centralServiceDependencies) {
      let active = cdep.mode === 'mandatory';
      if (cdep.mode === 'conditional') {
        const optCaps = enabledOptionalCapabilities[fid] ?? [];
        const cfg = (request.featureConfigurations?.[fid] ?? def.defaultConfiguration) as Record<string, unknown>;
        if (fid === 'school_finance' && cdep.serviceId === 'central_payment_connectivity') {
          active = optCaps.includes('bursary_psp_multi_split');
        } else if (fid === 'question_bank_assessment') {
          const qbProvCfg =
            (cfg?.questionBankContentProvisioning as Record<string, unknown> | undefined) ??
            ((request.featureConfigurations as Record<string, unknown> | undefined)?.school_question_bank_content_provisioning as
              | Record<string, unknown>
              | undefined);
          const qbProvEnabled =
            optCaps.includes('school_question_bank_content_provisioning') || qbProvCfg?.enabled === true;
          const sourceMode = qbProvCfg?.sourceMode as string | undefined;
          const storageArrangement = qbProvCfg?.storageArrangement as string | undefined;

          if (cdep.serviceId === 'central_ai_gateway') {
            if (qbProvEnabled && sourceMode === 'school_owned_textbooks') {
              active = false;
            } else if (qbProvEnabled && sourceMode === 'central_ai_textbook_bank') {
              active = true;
            } else {
              active = optCaps.includes('ai_question_generation') || cfg?.allowAiGeneration === true;
            }
          } else if (cdep.serviceId === 'central_textbooks') {
            if (qbProvEnabled && sourceMode === 'school_owned_textbooks') {
              active = false;
            } else if (qbProvEnabled && sourceMode === 'central_ai_textbook_bank') {
              active = true;
            } else {
              active = optCaps.includes('ai_question_generation') || cfg?.allowAiGeneration === true;
            }
          } else if (cdep.serviceId === 'central_storage') {
            active =
              qbProvEnabled &&
              sourceMode === 'school_owned_textbooks' &&
              storageArrangement === 'additional_managed_storage';
          }
        }
      }
      recordServiceUsage(cdep.serviceId, fid, cdep.mode, active);
    }

    if (fid === 'campus_logistics') {
      // Evaluate central services ONLY for selected child capabilities (never leak Digital Library's central_storage into Boarding-only!)
      for (const capId of requestedCampusLogisticsChildren) {
        const childDef = getEffectiveChildCapability(capId, options);
        if (!childDef) continue;
        for (const cdep of childDef.centralServiceDependencies) {
          recordServiceUsage(cdep.serviceId, 'campus_logistics', cdep.mode, cdep.mode === 'mandatory');
        }
      }
      // If school_transport is selected without central_vehicle_tracking_integration, disclose central_vehicle_tracking as degraded_deferred
      if (
        requestedCampusLogisticsChildren.has('school_transport') &&
        !requestedCampusLogisticsChildren.has('central_vehicle_tracking_integration')
      ) {
        recordServiceUsage('central_vehicle_tracking', 'campus_logistics', 'conditional', false);
      }
    }
  }

  const centralServiceAssessments: CentralServiceAssessmentItem[] = [];
  for (const [serviceId, usage] of serviceUsage.entries()) {
    const svc = getCanonicalCentralServiceDefinition(serviceId);
    if (!svc) continue;
    const entitled = entitledServicesSet.has(serviceId);
    const requiredBy = [...usage.requiredBy];

    if (svc.operationalStatus === 'planned_deferred' || !svc.actuallyOperational) {
      if (usage.active && !request.allowPartialReadyChildCapabilities) {
        centralServiceAssessments.push({
          serviceId,
          requiredBy,
          mode: usage.mode,
          operationalStatus: svc.operationalStatus,
          entitled,
          status: 'blocked_not_ready',
          explanation: `Central service '${serviceId}' is '${svc.operationalStatus}' and cannot be provisioned.`
        });
        errors.push(
          `Requested capability requires central service '${serviceId}', which is currently '${svc.operationalStatus}' and not operational.`
        );
      } else {
        centralServiceAssessments.push({
          serviceId,
          requiredBy,
          mode: usage.mode,
          operationalStatus: svc.operationalStatus,
          entitled,
          status: 'degraded_deferred',
          explanation: `Central service '${serviceId}' is '${svc.operationalStatus}'; school transport operates in degraded_route_management_only mode while live GPS telemetry remains disabled.`
        });
      }
      continue;
    }

    if (usage.active && !entitled) {
      centralServiceAssessments.push({
        serviceId,
        requiredBy,
        mode: usage.mode,
        operationalStatus: svc.operationalStatus,
        entitled: false,
        status: 'blocked_unentitled',
        explanation: `School lacks required entitlement for mandatory central service '${serviceId}'.`
      });
      errors.push(`Missing entitlement for mandatory central service '${serviceId}' required by [${requiredBy.join(', ')}].`);
      continue;
    }

    centralServiceAssessments.push({
      serviceId,
      requiredBy,
      mode: usage.mode,
      operationalStatus: svc.operationalStatus,
      entitled,
      status: 'ready',
      explanation:
        svc.operationalStatus === 'operational_with_provider_credentials'
          ? `Central service '${serviceId}' is operational (external provider secrets required for live cloud dispatch).`
          : `Central service '${serviceId}' is operational and entitled.`
    });
  }

  // 10. Aggregate database, storage, IAM, and parent-plus-child template bindings
  const requiredMigrations = new Set<number>();
  const databaseTables = new Set<string>();
  const storageBuckets = new Set<string>();
  let storageQuotaEnforced = false;
  const requiredRoles = new Set<string>();
  const requiredPermissions = new Set<string>();
  const resolvedTemplateBindings: ProvisioningCompositionResult['resolvedTemplateBindings'] = [];

  for (const fid of installOrder) {
    const def = getEffectiveFeature(fid, options);
    if (!def) continue;

    resolvedTemplateBindings.push({
      featureId: fid,
      templateId: def.provisioningRequirements.templateId,
      templateVersion: def.provisioningRequirements.templateVersion
    });

    for (const m of def.dataBoundary.requiredMigrations) requiredMigrations.add(m);
    if (fid !== 'campus_logistics') {
      for (const t of def.dataBoundary.databaseTables) databaseTables.add(t);
    }
    if (def.dataBoundary.storageNamespacePattern) {
      storageBuckets.add(def.dataBoundary.storageNamespacePattern);
    }
    if (def.dataBoundary.storageQuotaEnforced) storageQuotaEnforced = true;
    for (const r of def.iamRequirements.requiredRoles) requiredRoles.add(r);
    for (const p of def.iamRequirements.requiredPermissions) requiredPermissions.add(p);

    if (fid === 'campus_logistics') {
      for (const capId of activeCampusLogisticsCapabilities) {
        const childDef = getEffectiveChildCapability(capId, options);
        if (!childDef) continue;
        resolvedTemplateBindings.push({
          featureId: 'campus_logistics',
          childCapabilityId: capId,
          templateId: childDef.templateId,
          templateVersion: childDef.templateVersion
        });
        for (const m of childDef.requiredMigrations) requiredMigrations.add(m);
        for (const t of childDef.databaseTables) databaseTables.add(t);
        if (childDef.storageNamespacePattern) {
          storageBuckets.add(childDef.storageNamespacePattern);
        }
        if (childDef.storageQuotaEnforced) storageQuotaEnforced = true;
        for (const r of childDef.requiredRoles) requiredRoles.add(r);
        for (const p of childDef.requiredPermissions) requiredPermissions.add(p);
      }
    }
  }

  const deduplicatedFeatures = [...seenCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([fid]) => fid);

  // 10b. Validate explicit contractually purchased suites (if supplied) so unpurchased suites cannot be activated
  const contractuallyPurchasedSuites = request.entitledSuites
    ? [...new Set(request.entitledSuites)]
    : [...selectedSuites];
  if (request.entitledSuites) {
    const purchasedSet = new Set(request.entitledSuites);
    const unpurchasedSuites = selectedSuites.filter(s => !purchasedSet.has(s));
    if (unpurchasedSuites.length > 0) {
      errors.push(
        `Requested suite(s) [${unpurchasedSuites.join(', ')}] are not present in contractually purchased/entitled suites [${contractuallyPurchasedSuites.join(', ')}].`
      );
    }
  }

  // 10c. Validate authoritative application template compatibility (rejects deprecated tpl_curriculum_flow_standard@1.0.0)
  const resolvedTemplate = resolveAuthoritativeApplicationTemplate({
    applicationId: request.applicationId,
    templateId: request.templateId ?? (
      request.applicationId === 'app_curriculum_flow'
        ? AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId
        : undefined
    ),
    templateVersion: request.templateVersion ?? (
      request.applicationId === 'app_curriculum_flow'
        ? AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion
        : undefined
    ),
    requestedSuites: selectedSuites,
    entitledSuites: request.entitledSuites
  });
  if (
    request.applicationId === 'app_curriculum_flow' &&
    !resolvedTemplate.valid
  ) {
    errors.push(resolvedTemplate.message);
  }

  const effectiveDeploymentArch: DeploymentArchitecture =
    deploymentStrategy === 'dedicated_database'
      ? 'dedicated_database'
      : deploymentStrategy === 'dedicated_infrastructure'
        ? 'dedicated_infrastructure'
        : 'shared_database';
  const resolvedDatabaseProvider = resolveDatabaseProviderForArchitecture(effectiveDeploymentArch);

  let uniqueErrors = [...new Set(errors)];
  let valid = uniqueErrors.length === 0;

  // 11. Build compatible ApplicationInstanceConfiguration for downstream builders
  //     CRITICAL: Never silently strip canonical features such as F20 'school_finance' from
  //     builderConfiguration! If a feature is provisionable but lacks formal human
  //     'production_approved' sign-off:
  //       - When request.requireProductionApproval === true: FAIL EXPLICITLY with a governance blocker.
  //       - Otherwise: RETAIN the canonical feature in builderConfiguration with explicit
  //         pendingProductionApprovalFeatures disclosure (never faking production_approved).
  let builderConfiguration: ApplicationInstanceConfiguration | null = null;
  const pendingProductionApprovalFeatures: CanonicalFeatureOrFoundationId[] = [];
  if (valid && appDef) {
    const appTemplate = SUPPORTED_APPLICATION_TEMPLATES.find(t => t.applicationId === appDef.appId);
    const legacyCapsSet = new Set<string>(
      toLegacyCapabilities(installOrder, activeCampusLogisticsCapabilities, enabledOptionalCapabilities)
    );
    if (legacyCapsSet.size === 0) {
      legacyCapsSet.add('feat_school_administration_identity');
    }
    const registeredById = new Map(INITIAL_REGISTERED_FEATURES.map(f => [f.featureId, f]));

    const isBuilderCompatible = (featureId: string): boolean => {
      const reg = registeredById.get(featureId);
      if (!reg) return false;
      if (reg.applicationAssociation !== appDef.appId) return false;
      const readiness = deriveFeatureReadiness(reg);
      if (readiness.productionReady) return true;
      if (readiness.reachedStage === 'provisionable' && !request.requireProductionApproval) {
        return true;
      }
      return false;
    };

    for (const capId of [...legacyCapsSet]) {
      const reg = registeredById.get(capId);
      if (!reg) {
        legacyCapsSet.delete(capId);
        continue;
      }
      if (reg.applicationAssociation !== appDef.appId) {
        legacyCapsSet.delete(capId);
        continue;
      }
      const readiness = deriveFeatureReadiness(reg);
      if (!readiness.productionReady) {
        if (readiness.reachedStage === 'provisionable') {
          if (request.requireProductionApproval) {
            errors.push(
              `Governance approval required: feature '${capId}' is provisionable (stage=${readiness.reachedStage}) but lacks formal human 'production_approved' sign-off.`
            );
            legacyCapsSet.delete(capId);
          } else {
            if (isCanonicalFeatureOrFoundationId(capId)) {
              pendingProductionApprovalFeatures.push(capId);
            }
            migrationWarnings.push(
              `Feature '${capId}' is retained in builderConfiguration pending formal human 'production_approved' governance sign-off (never silently omitted and never falsely marked production_approved).`
            );
          }
        } else {
          legacyCapsSet.delete(capId);
        }
      }
    }

    uniqueErrors = [...new Set(errors)];
    valid = uniqueErrors.length === 0;

    if (valid) {
      let added = true;
      while (added) {
        added = false;
        for (const capId of [...legacyCapsSet]) {
          const reg = registeredById.get(capId);
          if (!reg) {
            legacyCapsSet.delete(capId);
            continue;
          }
          const incompatibleDep = reg.dependencies.find(dep => !isBuilderCompatible(dep));
          if (incompatibleDep) {
            legacyCapsSet.delete(capId);
            continue;
          }
          for (const dep of reg.dependencies) {
            if (!legacyCapsSet.has(dep)) {
              legacyCapsSet.add(dep);
              added = true;
            }
          }
        }
      }
      if (legacyCapsSet.size === 0) {
        legacyCapsSet.add('feat_school_administration_identity');
      }

      const legacyCentralServices = [
        ...new Set(
          centralServiceAssessments
            .filter(a => a.status === 'ready')
            .map(a => toLegacySharedServiceId(a.serviceId))
            .filter((s): s is string => s !== null)
        )
      ];

      if (appTemplate) {
        const built = buildApplicationInstanceConfiguration({
          applicationId: appDef.appId,
          templateId: resolvedTemplate.resolvedTemplateId ?? appTemplate.templateId,
          templateVersion: resolvedTemplate.resolvedTemplateVersion ?? appTemplate.versions[0],
          enabledCapabilities: [...legacyCapsSet],
          centralServiceDependencies: legacyCentralServices,
          // CRITICAL: Preserve requested dedicated_database / dedicated_infrastructure; never silently fall back to shared_database!
          deploymentArchitecture: effectiveDeploymentArch,
          allowProvisionablePendingApproval: !request.requireProductionApproval && pendingProductionApprovalFeatures.length > 0
        });
        builderConfiguration = {
          ...built,
          compositionModel: request.compositionModel,
          selectedSuites,
          canonicalFeatures: installOrder,
          campusLogisticsCapabilities: [...activeCampusLogisticsCapabilities],
          optionalCapabilities: enabledOptionalCapabilities
        };
      }
    }
  }

  const resolvedChildCapabilities: Record<string, string[]> =
    resolvedSet.has('campus_logistics')
      ? { campus_logistics: [...activeCampusLogisticsCapabilities] }
      : {};

  const billableFeatures = installOrder.filter(
    (fid): fid is Exclude<CanonicalFeatureOrFoundationId, 'school_instance_iam'> =>
      fid !== CANONICAL_FOUNDATION_ID
  );

  const deferredOrUnavailableCapabilities = [
    ...childCapabilityReadiness
      .filter(c => !c.ready)
      .map(c => ({
        capabilityId: `campus_logistics:${c.capabilityId}`,
        status: c.status,
        reason: c.reasons.join(' ')
      })),
    ...centralServiceAssessments
      .filter(a => a.status === 'degraded_deferred' || a.status === 'blocked_not_ready')
      .map(a => ({
        capabilityId: `central_service:${a.serviceId}`,
        status: a.status,
        reason: a.explanation
      }))
  ];

  const standaloneSchoolDatabaseOnly = effectiveDeploymentArch !== 'shared_database';
  const migrationClosure = resolveCanonicalMigrationClosure({
    features: installOrder,
    childCapabilities: activeCampusLogisticsCapabilities,
    standaloneSchoolDatabaseOnly
  });
  const featureSpecificSet = new Set<number>(migrationClosure.featureSpecificMigrations);
  const featureBrokenDeps = migrationClosure.brokenStandaloneDependencies.filter(v =>
    featureSpecificSet.has(v.migrationVersion)
  );
  if (featureBrokenDeps.length > 0) {
    errors.push(
      `Standalone school migration closure has broken feature dependencies: ${featureBrokenDeps
        .map(v => `${v.migrationVersion}->${v.excludedDependencyVersion}`)
        .join(', ')}.`
    );
  }
  const baselineBrokenDeps = migrationClosure.brokenStandaloneDependencies.filter(
    v => !featureSpecificSet.has(v.migrationVersion)
  );
  if (baselineBrokenDeps.length > 0) {
    migrationWarnings.push(
      `Non-feature baseline standalone dependency notices: ${baselineBrokenDeps
        .map(v => `${v.migrationVersion}->${v.excludedDependencyVersion}`)
        .join(', ')}.`
    );
  }
  const excludedControlPlaneSet = new Set<number>(migrationClosure.excludedControlPlaneOnlyMigrations);
  for (const m of migrationClosure.orderedMigrations) {
    requiredMigrations.add(m);
  }
  for (const excluded of excludedControlPlaneSet) {
    requiredMigrations.delete(excluded);
  }
  const sortedMigrations = [...requiredMigrations].sort((a, b) => a - b);
  const compositionHash = computeDeterministicCompositionHash({
    compositionVersion: PROVISIONING_COMPOSITION_VERSION,
    applicationId: request.applicationId,
    compositionModel: request.compositionModel,
    selectedSuites: [...selectedSuites].sort(),
    installOrder: [...installOrder].sort(),
    activeCampusLogisticsCapabilities: [...activeCampusLogisticsCapabilities].sort(),
    deploymentStrategy,
    provider: resolvedDatabaseProvider,
    storageStrategy,
    requiredMigrations: sortedMigrations,
    templateId: resolvedTemplate.resolvedTemplateId ?? resolvedTemplate.requestedTemplateId,
    templateVersion: resolvedTemplate.resolvedTemplateVersion ?? resolvedTemplate.requestedTemplateVersion
  });

  return {
    valid,
    applicationId: request.applicationId,
    compositionModel: request.compositionModel,
    mandatoryFoundations,
    selectedSuites,
    directlySelectedFeatures: requestedCanonicalOrder,
    autoIncludedDependencies: [...autoIncludedDeps],
    deduplicatedFeatures,
    resolvedInstallOrder: installOrder,
    resolvedRollbackOrder: [...installOrder].reverse(),
    enabledOptionalCapabilities,
    resolvedCampusLogisticsCapabilities: activeCampusLogisticsCapabilities,
    resolvedChildCapabilities,
    childCapabilityReadiness,
    resolvedTemplateBindings,
    centralServiceAssessments,
    databaseArchitecture: {
      strategy: deploymentStrategy,
      provider: resolvedDatabaseProvider,
      tenantIsolationMode: 'forced_rls_tenant_scoped',
      requiredMigrations: sortedMigrations,
      databaseTables: [...databaseTables]
    },
    storageArchitecture: {
      strategy: storageStrategy,
      schoolIsolatedBuckets: [...storageBuckets],
      quotaEnforced: storageQuotaEnforced
    },
    iamRequirements: {
      mandatoryFoundation: CANONICAL_FOUNDATION_ID,
      requiredRoles: [...requiredRoles],
      requiredPermissions: [...requiredPermissions]
    },
    readinessBlockedFeatures,
    legacyAliasResolutions,
    migrationWarnings: [...new Set(migrationWarnings)],
    errors: uniqueErrors,
    builderConfiguration,
    compositionVersion: PROVISIONING_COMPOSITION_VERSION,
    canonicalFeatureManifestVersion: CANONICAL_FEATURE_MANIFEST_VERSION,
    suiteRegistryVersion: SUITE_REGISTRY_VERSION,
    commercialContractVersion: COMMERCIAL_CONTRACT_VERSION,
    compositionHash,
    commerciallySelectedSuites: [...selectedSuites],
    contractuallyPurchasedSuites,
    billableFeatures,
    deferredOrUnavailableCapabilities,
    applicationTemplate: {
      applicationId: request.applicationId,
      templateId: resolvedTemplate.resolvedTemplateId ?? resolvedTemplate.requestedTemplateId,
      templateVersion: resolvedTemplate.resolvedTemplateVersion ?? resolvedTemplate.requestedTemplateVersion,
      status: resolvedTemplate.status,
      valid: resolvedTemplate.valid
    },
    explanation: {
      accepted: valid,
      summary: valid
        ? `Composition accepted (${installOrder.length} canonical capabilities, ${selectedSuites.length} suite(s), ${effectiveDeploymentArch} via ${resolvedDatabaseProvider}).`
        : `Composition rejected with ${uniqueErrors.length} blocking error(s).`,
      reasons: valid
        ? [
            `Mandatory Foundation F0 (${CANONICAL_FOUNDATION_ID}) included.`,
            `Database architecture '${effectiveDeploymentArch}' pinned to '${resolvedDatabaseProvider}' without fallback.`,
            ...(autoIncludedDeps.size > 0
              ? [`Auto-included mandatory dependencies: [${[...autoIncludedDeps].join(', ')}].`]
              : [])
          ]
        : uniqueErrors
    },
    ...(pendingProductionApprovalFeatures.length > 0
      ? { pendingProductionApprovalFeatures: [...new Set(pendingProductionApprovalFeatures)] }
      : {})
  };
}
