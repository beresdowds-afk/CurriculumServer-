import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMPUS_LOGISTICS_CAPABILITY_IDS,
  CANONICAL_APPLICATION_IDS,
  CANONICAL_CENTRAL_SERVICE_IDS,
  CANONICAL_FEATURE_CODES,
  CANONICAL_FEATURE_LIFECYCLE_STAGES,
  CANONICAL_FEATURE_SUITE_IDS,
  CANONICAL_FOUNDATION_ID,
  CANONICAL_SCHOOL_FEATURE_IDS,
  type CampusLogisticsCapabilityId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  ALL_CANONICAL_FEATURES_AND_FOUNDATION,
  CAMPUS_LOGISTICS_CHILD_CAPABILITIES,
  CANONICAL_APPLICATION_OWNERSHIP_MAP,
  CANONICAL_CENTRAL_SERVICES,
  CANONICAL_FEATURE_SUITES,
  CANONICAL_FOUNDATION_DEFINITION,
  CANONICAL_SCHOOL_FEATURES,
  RETIRED_FEATURE_CONSOLIDATION_MAP,
  evaluateCanonicalFeatureEntitlements,
  evaluateCanonicalFeatureEvidenceReadiness,
  evaluateChildCapabilityEvidenceReadiness,
  getCampusLogisticsChildCapability,
  getCanonicalApplicationOwnership,
  getCanonicalFeatureDefinition,
  getCanonicalFeatureSuite,
  resolveToCanonicalIdentity,
  validateCampusLogisticsChildConfiguration,
  validateCanonicalFeatureConfiguration
} from '../../src/data/canonicalSchoolFeatureCatalog';
import {
  CURRICULUM_FLOW_BUNDLES,
  expandBundlesToCanonicalFeatures
} from '../../src/data/bundleArchitectureData';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import { validateApplicationInstanceConfiguration } from '../../src/data/applicationInstanceConfiguration';
import { EntitlementEnforcementService } from '../../src/services/entitlementEnforcementService';
import {
  evaluateAllCanonicalFeaturesReadiness,
  evaluateCampusLogisticsChildReadiness,
  evaluateCanonicalFeatureReadiness
} from './provisioningReadinessEngine';
import {
  CANONICAL_CENTRAL_SERVICE_REGISTRY,
  getCanonicalCentralService
} from '../sharedServices/registry';
import { SIRAT_AUTHENTICATION_TEMPLATE } from '../../packages/shared-types/src/schoolInstanceAuthTemplate';
import { HR_MANAGEMENT_FEATURE_TEMPLATE } from '../../src/data/hrManagementFeatureTemplate';
import {
  signCentralOwnershipAssertion,
  verifyCentralOwnershipAssertionToken
} from '../authorization/centralOwnershipAssertionService';

// ============================================================================
// TEST 1 — CANONICAL INVENTORY (F0 + F1–F10, F12–F15, F20, F21 = 17 ACTIVE IDENTITIES)
// ============================================================================

test('Test 1: Canonical inventory establishes F0 mandatory foundation + 17 unique active school features (18 total, zero F16/F17)', () => {
  assert.equal(CANONICAL_FOUNDATION_DEFINITION.code, 'F0');
  assert.equal(CANONICAL_FOUNDATION_DEFINITION.canonicalId, CANONICAL_FOUNDATION_ID);
  assert.equal(CANONICAL_SCHOOL_FEATURES.length, 17);
  assert.equal(CANONICAL_SCHOOL_FEATURE_IDS.length, 17);
  assert.equal(ALL_CANONICAL_FEATURES_AND_FOUNDATION.length, 18);
  assert.equal(CANONICAL_FEATURE_CODES.length, 18);

  const uniqueIds = new Set(ALL_CANONICAL_FEATURES_AND_FOUNDATION.map(f => f.canonicalId));
  assert.equal(uniqueIds.size, 18, 'Every canonical feature must have exactly one unique identity');

  const uniqueCodes = new Set(ALL_CANONICAL_FEATURES_AND_FOUNDATION.map(f => f.code));
  assert.equal(uniqueCodes.size, 18, 'Every canonical feature must have a unique canonical feature code');

  // Zero F16 or F17 active features anywhere in the authoritative inventory
  assert.equal(uniqueCodes.has('F16' as never), false);
  assert.equal(uniqueCodes.has('F17' as never), false);
  assert.equal(uniqueIds.has('digital_library' as never), false);
  assert.equal(uniqueIds.has('boarding_hostel' as never), false);
  assert.equal(uniqueIds.has('school_transport' as never), false);
  assert.equal(uniqueIds.has('campus_logistics'), true);
  assert.equal(uniqueIds.has('school_legacy_data_migration'), true);
  assert.equal(uniqueIds.has('staff_payroll_management'), true);

  for (const feature of ALL_CANONICAL_FEATURES_AND_FOUNDATION) {
    assert.ok(feature.owner.trim().length > 0, `Owner missing for ${feature.canonicalId}`);
    assert.ok(feature.responsibility.trim().length > 0, `Responsibility missing for ${feature.canonicalId}`);
    assert.ok(feature.capabilities.length > 0, `Capabilities missing for ${feature.canonicalId}`);
    assert.ok(Array.isArray(feature.dependencies), `Dependencies missing for ${feature.canonicalId}`);
    assert.ok(Array.isArray(feature.centralServiceDependencies), `Central services missing for ${feature.canonicalId}`);
    assert.ok(feature.iamRequirements.requiredPermissions.length > 0, `IAM permissions missing for ${feature.canonicalId}`);
    assert.equal(feature.iamRequirements.consumesSchoolInstanceIam, true);
    assert.equal(feature.iamRequirements.independentAuthProhibited, true);
    assert.equal(feature.iamRequirements.jobTitlesNeverGrantPermissions, true);
    assert.equal(feature.dataBoundary.dataOwnership, 'school_local');
    assert.equal(feature.dataBoundary.crossTenantIsolation, 'forced_rls_tenant_scoped');
    assert.equal(feature.dataBoundary.sharedCrossSchoolPoolProhibited, true);

    const defaultValidation = validateCanonicalFeatureConfiguration(feature.canonicalId, feature.defaultConfiguration);
    assert.equal(
      defaultValidation.valid,
      true,
      `Default configuration failed for ${feature.canonicalId}: ${defaultValidation.errors.join(', ')}`
    );

    const secretValidation = validateCanonicalFeatureConfiguration(feature.canonicalId, {
      ...feature.defaultConfiguration,
      apiKey: 'sk_live_forbidden_secret_in_feature_config'
    });
    assert.equal(
      secretValidation.valid,
      false,
      `Configuration schema for ${feature.canonicalId} must reject embedded secrets`
    );
  }
});

// ============================================================================
// TEST 2 — F15 CAMPUS LOGISTICS IDENTITY & 4 INDEPENDENT CHILD CAPABILITIES
// ============================================================================

test('Test 2: F15 campus_logistics owns 4 unique child capabilities, all disabled by default, independently configurable and readiness-evaluable', async () => {
  const f15 = getCanonicalFeatureDefinition('campus_logistics')!;
  assert.ok(f15);
  assert.equal(f15.code, 'F15');
  assert.equal(f15.canonicalId, 'campus_logistics');
  assert.equal(CAMPUS_LOGISTICS_CAPABILITY_IDS.length, 4);
  assert.equal(CAMPUS_LOGISTICS_CHILD_CAPABILITIES.length, 4);
  assert.equal(f15.childCapabilities?.length, 4);

  const expectedChildIds: CampusLogisticsCapabilityId[] = [
    'digital_library',
    'boarding_hostel',
    'school_transport',
    'central_vehicle_tracking_integration'
  ];
  assert.deepEqual(
    CAMPUS_LOGISTICS_CHILD_CAPABILITIES.map(c => c.capabilityId),
    expectedChildIds
  );

  for (const child of CAMPUS_LOGISTICS_CHILD_CAPABILITIES) {
    assert.equal(child.parentFeatureId, 'campus_logistics');
    assert.equal(child.defaultEnabled, false, `Child '${child.capabilityId}' must be disabled by default`);
    assert.equal(child.independentlySelectable, true);
    assert.equal(child.independentlyConfigurable, true);
    assert.equal(child.independentlyEntitleable, true);
    assert.equal(child.independentlyReadinessEvaluable, true);

    // Independent configuration validation
    const okCfg = validateCampusLogisticsChildConfiguration(child.capabilityId, child.defaultConfiguration);
    assert.equal(okCfg.valid, true, `Default config failed for ${child.capabilityId}: ${okCfg.errors.join(', ')}`);

    const secretCfg = validateCampusLogisticsChildConfiguration(child.capabilityId, {
      ...child.defaultConfiguration,
      webhookSecret: 'super-secret-value'
    });
    assert.equal(secretCfg.valid, false, `Child ${child.capabilityId} config must reject secrets`);

    // Independent on-disk readiness check
    const childReport = await evaluateCampusLogisticsChildReadiness(child.capabilityId);
    assert.ok(childReport);
    assert.equal(childReport.migrationsVerifiedOnDisk, true, `Missing migrations for ${child.capabilityId}`);
    assert.equal(childReport.acceptanceTestsVerifiedOnDisk, true, `Missing tests for ${child.capabilityId}`);
    if (child.capabilityId === 'central_vehicle_tracking_integration') {
      assert.equal(childReport.productionProvisioningAllowed, false);
      assert.equal(childReport.operationalStatus, 'readiness_gated_deferred');
    } else {
      assert.equal(childReport.productionProvisioningAllowed, true);
      assert.equal(childReport.operationalStatus, 'provisionable');
    }
  }
});

// ============================================================================
// TEST 3 — FIVE STANDARDISED SUITES & LOGISTICS SUITE EXPANSION
// ============================================================================

test('Test 3: Five standardised feature suites expand strictly to canonical F1-F15 IDs; logistics_support emits [gate_security_pickup, campus_logistics] without auto-enabling children', () => {
  assert.equal(CANONICAL_FEATURE_SUITES.length, 5);
  assert.deepEqual(
    CANONICAL_FEATURE_SUITES.map(s => s.suiteId),
    [...CANONICAL_FEATURE_SUITE_IDS]
  );
  assert.equal(CURRICULUM_FLOW_BUNDLES.length, 5);

  // Administration Suite: F1, F2, F4 required; F3 (cf_hr) strictly optional
  const adminDefault = expandBundlesToCanonicalFeatures(['administration']);
  assert.deepEqual(adminDefault, ['school_administration', 'student_guardian_management', 'attendance_punctuality']);
  assert.equal(adminDefault.includes('cf_hr'), false, 'CF-HR must NOT be auto-included in Administration Suite');

  const adminWithHr = expandBundlesToCanonicalFeatures(['administration'], ['cf_hr']);
  assert.deepEqual(adminWithHr, ['school_administration', 'student_guardian_management', 'attendance_punctuality', 'cf_hr']);

  // Teaching Suite: F5, F6, F9
  assert.deepEqual(expandBundlesToCanonicalFeatures(['teaching']), [
    'curriculum_intelligence',
    'lesson_planning_delivery',
    'adaptive_learning_remedial'
  ]);

  // Assessment Suite: F7, F10 required; F8 (secure_cbt) strictly optional
  const assessDefault = expandBundlesToCanonicalFeatures(['assessment']);
  assert.deepEqual(assessDefault, ['question_bank_assessment', 'academic_records_reporting']);
  assert.equal(assessDefault.includes('secure_cbt'), false, 'Secure CBT must remain optional in Assessment Suite');

  const assessWithCbt = expandBundlesToCanonicalFeatures(['assessment'], ['secure_cbt']);
  assert.deepEqual(assessWithCbt, ['question_bank_assessment', 'academic_records_reporting', 'secure_cbt']);

  // Accounts & Billing Suite: F11
  assert.deepEqual(expandBundlesToCanonicalFeatures(['accounts_billing']), ['school_finance']);

  // Logistics Support Suite: strictly [gate_security_pickup, campus_logistics] — NEVER legacy IDs!
  const logisticsExpanded = expandBundlesToCanonicalFeatures(['logistics_support']);
  assert.deepEqual(logisticsExpanded, ['gate_security_pickup', 'campus_logistics']);
  assert.equal(logisticsExpanded.includes('digital_library' as never), false);
  assert.equal(logisticsExpanded.includes('boarding_hostel' as never), false);
  assert.equal(logisticsExpanded.includes('school_transport' as never), false);

  const logisticsSuite = getCanonicalFeatureSuite('logistics_support')!;
  assert.deepEqual(logisticsSuite.provisioningConfiguration.defaultChildCapabilities?.campus_logistics, []);
  assert.deepEqual(
    logisticsSuite.provisioningConfiguration.selectableChildCapabilities?.campus_logistics,
    [...CAMPUS_LOGISTICS_CAPABILITY_IDS]
  );

  // Every CURRICULUM_FLOW_BUNDLES entry aligns with CANONICAL_FEATURE_SUITES
  for (const bundle of CURRICULUM_FLOW_BUNDLES) {
    const suite = getCanonicalFeatureSuite(bundle.key);
    assert.ok(suite, `Missing canonical suite for bundle ${bundle.key}`);
    assert.deepEqual(bundle.canonicalFeatureIds, suite.requiredFeatureIds);
    assert.deepEqual(bundle.optionalCanonicalFeatureIds, suite.optionalFeatureIds);
  }

  // Selecting all 5 suites yields zero duplicates and zero legacy IDs
  const allExpanded = expandBundlesToCanonicalFeatures(CANONICAL_FEATURE_SUITE_IDS, ['cf_hr', 'secure_cbt']);
  assert.equal(new Set(allExpanded).size, allExpanded.length, 'Suites must never produce duplicate features');

  // Composing logistics_support suite alone MUST NOT auto-enable any F15 child capability
  const suiteOnlyComp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['logistics_support']
  });
  assert.equal(suiteOnlyComp.valid, true, suiteOnlyComp.errors.join('; '));
  assert.ok(suiteOnlyComp.resolvedInstallOrder.includes('gate_security_pickup'));
  assert.ok(suiteOnlyComp.resolvedInstallOrder.includes('campus_logistics'));
  assert.deepEqual(suiteOnlyComp.resolvedCampusLogisticsCapabilities, []);
});

test('Test 3b: Invalid suite and optional feature combinations are rejected', () => {
  const invalidOpt = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['assessment'],
    optionalSuiteFeatures: ['cf_hr']
  });
  assert.equal(invalidOpt.valid, false);
  assert.ok(invalidOpt.errors.some(e => e.includes("Optional suite feature 'cf_hr'")));

  const unknownSuite = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['nonexistent_suite' as never]
  });
  assert.equal(unknownSuite.valid, false);
  assert.ok(unknownSuite.errors.some(e => e.includes("Unknown feature suite 'nonexistent_suite'")));
});

// ============================================================================
// TEST 4 — ALL 7 F15 INDIVIDUAL & COMBINATION SELECTIONS (+ F15 ALONE)
// ============================================================================

test('Test 4: F15 campus_logistics alone activates zero children; all 7 individual and combination child selections resolve cleanly', () => {
  // 0. F15 alone -> zero child capabilities auto-activated
  const alone = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['campus_logistics']
  });
  assert.equal(alone.valid, true, alone.errors.join('; '));
  assert.ok(alone.resolvedInstallOrder.includes('campus_logistics'));
  assert.deepEqual(alone.resolvedCampusLogisticsCapabilities, []);
  assert.equal(
    alone.centralServiceAssessments.some(a => a.serviceId === 'central_storage' && a.mode === 'mandatory'),
    false
  );

  // All 7 provisionable combinations of {digital_library, boarding_hostel, school_transport}
  const combinations: readonly (readonly CampusLogisticsCapabilityId[])[] = [
    ['digital_library'],
    ['boarding_hostel'],
    ['school_transport'],
    ['digital_library', 'boarding_hostel'],
    ['digital_library', 'school_transport'],
    ['boarding_hostel', 'school_transport'],
    ['digital_library', 'boarding_hostel', 'school_transport']
  ];

  for (const combo of combinations) {
    const res = composeSchoolApplicationProvisioning({
      applicationId: 'app_curriculum_flow',
      compositionModel: 'application_plus_features',
      selectedFeatures: ['campus_logistics'],
      campusLogisticsCapabilities: combo
    });
    assert.equal(res.valid, true, `Combination [${combo.join(', ')}] failed: ${res.errors.join('; ')}`);
    assert.ok(res.resolvedInstallOrder.includes('campus_logistics'));
    assert.deepEqual(res.resolvedCampusLogisticsCapabilities, [...combo]);
    assert.equal(
      res.resolvedCampusLogisticsCapabilities.includes('central_vehicle_tracking_integration'),
      false,
      'Vehicle tracking must NEVER be auto-enabled'
    );

    // Verify storage isolation: digital-library bucket & central_storage ONLY when digital_library is selected
    const hasLib = combo.includes('digital_library');
    assert.equal(
      res.storageArchitecture.schoolIsolatedBuckets.includes('tenants/{tenantId}/digital-library/*'),
      hasLib
    );
    assert.equal(
      res.centralServiceAssessments.some(a => a.serviceId === 'central_storage' && a.mode === 'mandatory'),
      hasLib
    );

    // Verify template bindings include ONLY selected children
    const childBindingIds = res.resolvedTemplateBindings
      .filter(b => b.childCapabilityId)
      .map(b => b.childCapabilityId);
    assert.deepEqual(childBindingIds, [...combo]);

    // Builder configuration passes legacy validator
    assert.ok(res.builderConfiguration);
    assert.equal(validateApplicationInstanceConfiguration(res.builderConfiguration).valid, true);
  }
});

// ============================================================================
// TEST 5 — VEHICLE TRACKING READINESS GATE & NON-BLOCKING ISOLATION
// ============================================================================

test('Test 5: central_vehicle_tracking_integration is disabled by default, blocks when deferred, and never blocks sibling logistics capabilities', () => {
  const trackingChild = getCampusLogisticsChildCapability('central_vehicle_tracking_integration')!;
  assert.equal(trackingChild.defaultEnabled, false);
  assert.equal(trackingChild.operationalStatus, 'readiness_gated_deferred');
  assert.ok(
    trackingChild.centralServiceDependencies.some(
      c => c.serviceId === 'central_vehicle_tracking' && c.mode === 'mandatory'
    )
  );

  // 5a. Requesting central_vehicle_tracking_integration alone fails closed
  const trackingBlocked = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['campus_logistics'],
    campusLogisticsCapabilities: ['central_vehicle_tracking_integration']
  });
  assert.equal(trackingBlocked.valid, false);
  assert.ok(trackingBlocked.errors.some(e => e.includes('central_vehicle_tracking')));
  assert.equal(
    trackingBlocked.childCapabilityReadiness.find(c => c.capabilityId === 'central_vehicle_tracking_integration')?.status,
    'blocked_deferred'
  );

  // 5b. Requesting live GPS telemetry via school_transport config also fails closed
  const transportGpsBlocked = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['campus_logistics'],
    campusLogisticsCapabilities: ['school_transport'],
    childCapabilityConfigurations: {
      school_transport: {
        telemetryMode: 'central_vehicle_tracking',
        enableLiveGpsTelemetry: true,
        enforceVehicleSeatCapacity: true
      }
    }
  });
  assert.equal(transportGpsBlocked.valid, false);
  assert.ok(transportGpsBlocked.errors.some(e => e.includes('central_vehicle_tracking')));

  // 5c. Partial-ready mode: requesting boarding + transport + vehicle tracking does NOT block boarding or transport!
  const partialReady = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['campus_logistics'],
    campusLogisticsCapabilities: ['boarding_hostel', 'school_transport', 'central_vehicle_tracking_integration'],
    allowPartialReadyChildCapabilities: true
  });
  assert.equal(partialReady.valid, true, partialReady.errors.join('; '));
  assert.deepEqual(partialReady.resolvedCampusLogisticsCapabilities, ['boarding_hostel', 'school_transport']);
  assert.equal(
    partialReady.childCapabilityReadiness.find(c => c.capabilityId === 'boarding_hostel')?.status,
    'ready'
  );
  assert.equal(
    partialReady.childCapabilityReadiness.find(c => c.capabilityId === 'school_transport')?.status,
    'ready'
  );
  assert.equal(
    partialReady.childCapabilityReadiness.find(c => c.capabilityId === 'central_vehicle_tracking_integration')?.status,
    'blocked_deferred'
  );
  assert.equal(
    partialReady.builderConfiguration?.centralServiceDependencies?.includes('central_vehicle_tracking'),
    false
  );
});

// ============================================================================
// TEST 6 — LEGACY COMPATIBILITY (ALL 7 LOGISTICS ALIASES + ALL NON-LOGISTICS ALIASES)
// ============================================================================

test('Test 6: All legacy logistics and non-logistics aliases resolve accurately with warning & independentProvisioningProhibited=true and cannot be independently provisioned', () => {
  // All 7 mandatory legacy logistics aliases -> campus_logistics + exact child capability
  const expectedLogisticsAliases: Record<string, CampusLogisticsCapabilityId> = {
    digital_library: 'digital_library',
    boarding_hostel: 'boarding_hostel',
    school_transport: 'school_transport',
    feat_logistics_elibrary: 'digital_library',
    feat_logistics_boarding_house: 'boarding_hostel',
    feat_logistics_transportation: 'school_transport',
    feat_gps_telemetry: 'central_vehicle_tracking_integration'
  };

  for (const [legacyId, expectedChild] of Object.entries(expectedLogisticsAliases)) {
    const resolved = resolveToCanonicalIdentity(legacyId);
    assert.equal(resolved.found, true, `Legacy logistics ID '${legacyId}' must resolve`);
    assert.equal(resolved.wasRetiredAlias, true, `Legacy logistics ID '${legacyId}' must be flagged retired`);
    assert.equal(resolved.independentProvisioningProhibited, true);
    assert.equal(resolved.canonicalId, 'campus_logistics', `Legacy ID '${legacyId}' must map to campus_logistics`);
    assert.equal(resolved.childCapabilityId, expectedChild, `Legacy ID '${legacyId}' must map to child '${expectedChild}'`);
    assert.ok(resolved.compatibilityWarning && resolved.compatibilityWarning.length > 0);
    assert.equal(resolved.consolidationEntry?.allowDirectIndependentProvisioning, false);

    // Direct independent provisioning without resolveLegacyAliases=true is rejected
    const directBlocked = composeSchoolApplicationProvisioning({
      applicationId: 'app_curriculum_flow',
      compositionModel: 'application_plus_features',
      selectedFeatures: [legacyId]
    });
    assert.equal(directBlocked.valid, false, `Legacy ID '${legacyId}' must be rejected from independent provisioning`);
  }

  // Non-logistics legacy aliases
  const expectedOtherMappings: Record<string, string> = {
    feat_school_administration_identity: 'school_administration',
    feat_student_registration: 'student_guardian_management',
    feat_admin_student_record: 'student_guardian_management',
    parent_ward_security_hub: 'student_guardian_management',
    feat_hr_management: 'cf_hr',
    feat_admin_staff_record: 'cf_hr',
    feat_admin_attendance: 'attendance_punctuality',
    feat_admin_punctuality: 'attendance_punctuality',
    feat_biometric_attendance: 'attendance_punctuality',
    ai_curriculum_advisor: 'curriculum_intelligence',
    feat_ai_curriculum_advisor: 'curriculum_intelligence',
    feat_lesson_planning_approval: 'lesson_planning_delivery',
    feat_teacher_delivery_tracking: 'lesson_planning_delivery',
    feat_teach_lesson_notes: 'lesson_planning_delivery',
    feat_teach_delivery: 'lesson_planning_delivery',
    feat_teach_monitoring: 'lesson_planning_delivery',
    feat_teach_feedback: 'lesson_planning_delivery',
    feat_question_bank: 'question_bank_assessment',
    feat_exam_management: 'question_bank_assessment',
    feat_assess_question_bank: 'question_bank_assessment',
    feat_assess_tests: 'question_bank_assessment',
    feat_assess_exams: 'question_bank_assessment',
    secure_cbt_lockdown: 'secure_cbt',
    cbt_examination: 'secure_cbt',
    adaptive_remedial_engine: 'adaptive_learning_remedial',
    feat_results_processing: 'academic_records_reporting',
    feat_academic_analytics: 'academic_records_reporting',
    feat_assess_results: 'academic_records_reporting',
    feat_bursary_billing: 'school_finance',
    bursary_psp_multi_split: 'school_finance',
    feat_acct_fee_schedules: 'school_finance',
    feat_acct_bursary_ledger: 'school_finance',
    feat_acct_payroll_expenses: 'school_finance',
    whatsapp_sms_broadcast: 'school_communications',
    feat_logistics_gate_security: 'gate_security_pickup',
    feat_central_storage_services: 'central_storage',
    feat_payment_provider_connectivity: 'central_payment_connectivity',
    feat_custom_domain_whitelabel: 'central_custom_domain_whitelabel',
    feat_hybrid_edge_synchronisation: 'central_hybrid_edge_sync'
  };

  for (const [legacyId, expectedCanonical] of Object.entries(expectedOtherMappings)) {
    const resolved = resolveToCanonicalIdentity(legacyId);
    assert.equal(resolved.found, true, `Retired ID '${legacyId}' should resolve`);
    assert.equal(resolved.wasRetiredAlias, true, `Retired ID '${legacyId}' must be flagged as retired alias`);
    assert.equal(resolved.independentProvisioningProhibited, true);
    assert.equal(resolved.canonicalId, expectedCanonical, `Retired ID '${legacyId}' mapped to wrong destination`);
    assert.equal(resolved.consolidationEntry?.allowDirectIndependentProvisioning, false);
  }

  // Ensure no retired ID is registered as an active canonical feature
  const canonicalIdSet = new Set<string>(ALL_CANONICAL_FEATURES_AND_FOUNDATION.map(f => f.canonicalId));
  for (const entry of RETIRED_FEATURE_CONSOLIDATION_MAP) {
    assert.equal(
      canonicalIdSet.has(entry.previousFeatureId),
      false,
      `Retired ID '${entry.previousFeatureId}' must not appear as an active canonical feature`
    );
  }
});

// ============================================================================
// TEST 7 — EXISTING SCHOOL INSTALLATIONS MIGRATE WITHOUT UNINTENDED ACTIVATION
// ============================================================================

test('Test 7: Existing school legacy configs migrate cleanly to campus_logistics + exact matching child capabilities only', () => {
  const existingSchools: ReadonlyArray<{
    label: string;
    legacyFeatures: readonly string[];
    expectedChildren: readonly CampusLogisticsCapabilityId[];
  }> = [
    { label: 'Library-only legacy school', legacyFeatures: ['digital_library'], expectedChildren: ['digital_library'] },
    { label: 'Boarding-only legacy school', legacyFeatures: ['boarding_hostel'], expectedChildren: ['boarding_hostel'] },
    { label: 'Transport-only legacy school', legacyFeatures: ['school_transport'], expectedChildren: ['school_transport'] },
    { label: 'Library + Transport legacy school (feat_* IDs)', legacyFeatures: ['feat_logistics_elibrary', 'feat_logistics_transportation'], expectedChildren: ['digital_library', 'school_transport'] },
    { label: 'Boarding + Transport legacy school', legacyFeatures: ['boarding_hostel', 'school_transport'], expectedChildren: ['boarding_hostel', 'school_transport'] }
  ];

  for (const school of existingSchools) {
    const migrated = composeSchoolApplicationProvisioning({
      applicationId: 'app_curriculum_flow',
      compositionModel: 'application_plus_features',
      selectedFeatures: school.legacyFeatures,
      resolveLegacyAliases: true
    });
    assert.equal(migrated.valid, true, `${school.label} failed: ${migrated.errors.join('; ')}`);
    assert.ok(migrated.resolvedInstallOrder.includes('campus_logistics'));
    assert.deepEqual(migrated.resolvedCampusLogisticsCapabilities, [...school.expectedChildren]);
    assert.equal(migrated.legacyAliasResolutions.length, school.legacyFeatures.length);
    assert.ok(migrated.migrationWarnings.length >= school.legacyFeatures.length);
  }
});

// ============================================================================
// TEST 8 — ENTITLEMENTS (PARENT NEVER AUTO-ACTIVATES CHILDREN; CHILD ENFORCED; LEGACY RESOLVED)
// ============================================================================

test('Test 8: Entitlement enforcement isolates F15 parent vs child entitlements and resolves legacy entitlements cleanly', () => {
  // 8a. Parent campus_logistics entitlement does NOT auto-activate or entitle unselected children
  const parentOnly = EntitlementEnforcementService.evaluateCanonicalEntitlements({
    entitledFeatures: ['campus_logistics'],
    requestedFeatures: ['campus_logistics'],
    requestedCampusLogisticsCapabilities: ['boarding_hostel']
  });
  assert.equal(parentOnly.allowed, false);
  assert.deepEqual(parentOnly.normalizedEntitledCampusLogisticsCapabilities, []);
  assert.equal(parentOnly.deniedChildCapabilities.length, 1);
  assert.equal(parentOnly.deniedChildCapabilities[0].capabilityId, 'boarding_hostel');

  // 8b. Individual child entitlement allows entitled child and blocks unentitled sibling
  const partialEntitled = evaluateCanonicalFeatureEntitlements({
    entitledFeatures: ['campus_logistics'],
    entitledChildCapabilities: { campus_logistics: ['digital_library'] },
    requestedFeatures: ['campus_logistics'],
    requestedCampusLogisticsCapabilities: ['digital_library', 'school_transport']
  });
  assert.equal(partialEntitled.allowed, false);
  assert.deepEqual(partialEntitled.activatedCampusLogisticsCapabilities, ['digital_library']);
  assert.equal(partialEntitled.deniedChildCapabilities.length, 1);
  assert.equal(partialEntitled.deniedChildCapabilities[0].capabilityId, 'school_transport');

  // 8c. Legacy entitlement ('boarding_hostel') grants campus_logistics + boarding_hostel ONLY (not library/transport)
  const legacyEntitled = evaluateCanonicalFeatureEntitlements({
    entitledFeatures: ['boarding_hostel'],
    requestedFeatures: ['campus_logistics'],
    requestedCampusLogisticsCapabilities: ['boarding_hostel']
  });
  assert.equal(legacyEntitled.allowed, true);
  assert.ok(legacyEntitled.normalizedEntitledFeatures.includes('campus_logistics'));
  assert.deepEqual(legacyEntitled.normalizedEntitledCampusLogisticsCapabilities, ['boarding_hostel']);
  assert.equal(legacyEntitled.legacyEntitlementMigrations.length, 1);

  const legacyDeniedSibling = evaluateCanonicalFeatureEntitlements({
    entitledFeatures: ['boarding_hostel'],
    requestedFeatures: ['campus_logistics'],
    requestedCampusLogisticsCapabilities: ['digital_library']
  });
  assert.equal(legacyDeniedSibling.allowed, false);
  assert.equal(legacyDeniedSibling.deniedChildCapabilities[0].capabilityId, 'digital_library');

  // 8d. Composition engine enforces feature & child entitlements end-to-end
  const compUnentitledChild = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['campus_logistics'],
    campusLogisticsCapabilities: ['digital_library', 'boarding_hostel'],
    entitledFeatures: ['school_instance_iam', 'school_administration', 'student_guardian_management', 'campus_logistics'],
    entitledChildCapabilities: { campus_logistics: ['digital_library'] }
  });
  assert.equal(compUnentitledChild.valid, false);
  assert.ok(compUnentitledChild.errors.some(e => e.includes('boarding_hostel')));
});

// ============================================================================
// TEST 9 — DEPENDENCY & READINESS EVALUATION (INDEPENDENT CHILD READINESS + NO FLAG BYPASS)
// ============================================================================

test('Test 9: Evidence-based 11-stage lifecycle, on-disk readiness, and independent F15 child readiness cannot be bypassed by flags', async () => {
  assert.equal(CANONICAL_FEATURE_LIFECYCLE_STAGES.length, 11);

  const reports = await evaluateAllCanonicalFeaturesReadiness();
  assert.equal(reports.length, 18);
  for (const report of reports) {
    assert.equal(
      report.migrationsVerifiedOnDisk,
      true,
      `Migrations missing on disk for ${report.canonicalId}: ${report.missingDiskArtifacts.join(', ')}`
    );
    assert.equal(
      report.acceptanceTestsVerifiedOnDisk,
      true,
      `Acceptance tests missing on disk for ${report.canonicalId}: ${report.missingDiskArtifacts.join(', ')}`
    );
    assert.equal(report.productionProvisioningAllowed, true, `Readiness blocked for ${report.canonicalId}: ${report.blockingReasons.join('; ')}`);
  }

  // F15 report carries independent childCapabilityReadiness for all 4 children
  const f15Report = reports.find(r => r.canonicalId === 'campus_logistics')!;
  assert.equal(f15Report.childCapabilityReadiness?.length, 4);

  // Alias lookup in readiness engine resolves cleanly to canonical parent + child
  const aliasReport = await evaluateCanonicalFeatureReadiness('feat_hr_management');
  assert.ok(aliasReport);
  assert.equal(aliasReport.canonicalId, 'cf_hr');
  assert.equal(aliasReport.wasRetiredAlias, true);
  assert.equal(aliasReport.independentProvisioningProhibited, true);

  const libAliasReport = await evaluateCanonicalFeatureReadiness('feat_logistics_elibrary');
  assert.ok(libAliasReport);
  assert.equal(libAliasReport.canonicalId, 'campus_logistics');
  assert.equal(libAliasReport.childCapabilityId, 'digital_library');
  assert.equal(libAliasReport.productionProvisioningAllowed, true);

  // Proof that publishedFlag: true + provisionableFlag: true CANNOT bypass missing evidence
  const tamperedFeature = {
    ...getCanonicalFeatureDefinition('school_finance')!,
    publishedFlag: true,
    provisionableFlag: true,
    readinessEvidence: {
      ...getCanonicalFeatureDefinition('school_finance')!.readinessEvidence,
      tenantIsolationTests: { verified: false, artifacts: [], notes: 'Not yet executed' },
      securityTests: { verified: false, artifacts: [], notes: 'Pending audit' }
    }
  };
  const tamperedEval = evaluateCanonicalFeatureEvidenceReadiness(tamperedFeature);
  assert.equal(tamperedEval.productionReady, false);
  assert.equal(tamperedEval.productionProvisioningAllowed, false);
  assert.equal(tamperedEval.flagBypassPrevented, true);
  assert.ok(tamperedEval.missingEvidenceKeys.includes('tenantIsolationTests'));
  assert.ok(tamperedEval.missingEvidenceKeys.includes('securityTests'));

  // Proof that missing child evidence blocks ONLY that child capability
  const tamperedChild = {
    ...getCampusLogisticsChildCapability('digital_library')!,
    readinessEvidence: {
      ...getCampusLogisticsChildCapability('digital_library')!.readinessEvidence,
      acceptanceTests: { verified: false, artifacts: [], notes: 'Missing' }
    }
  };
  const childEval = evaluateChildCapabilityEvidenceReadiness(tamperedChild);
  assert.equal(childEval.productionProvisioningAllowed, false);
  assert.ok(childEval.missingEvidenceKeys.includes('acceptanceTests'));

  // Missing central_storage entitlement blocks digital_library ONLY, NOT boarding_hostel!
  const boardingNoStorage = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['campus_logistics'],
    campusLogisticsCapabilities: ['boarding_hostel'],
    entitledCentralServices: ['central_iam'] // no central_storage
  });
  assert.equal(boardingNoStorage.valid, true, boardingNoStorage.errors.join('; '));

  const libraryNoStorage = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['campus_logistics'],
    campusLogisticsCapabilities: ['digital_library'],
    entitledCentralServices: ['central_iam'] // missing mandatory central_storage for library
  });
  assert.equal(libraryNoStorage.valid, false);
  assert.ok(libraryNoStorage.errors.some(e => e.includes('central_storage')));
});

// ============================================================================
// ARCHITECTURAL BOUNDARIES (CF-HR, F0 SIRAT, 10 CENTRAL SERVICES, 4 COMPOSITION MODELS)
// ============================================================================

test('CF-HR enforces school-local records, documents, IAM separation, zero central staff pool, and school messaging', () => {
  const cfHr = getCanonicalFeatureDefinition('cf_hr')!;
  assert.equal(cfHr.code, 'F3');
  assert.equal(cfHr.dataBoundary.dataOwnership, 'school_local');
  assert.equal(cfHr.dataBoundary.crossTenantIsolation, 'forced_rls_tenant_scoped');
  assert.equal(cfHr.dataBoundary.sharedCrossSchoolPoolProhibited, true);
  assert.equal(cfHr.dataBoundary.storageNamespacePattern, 'tenants/{tenantId}/hr-documents/*');

  for (const tbl of [
    'production.staff',
    'production.hr_applicants',
    'production.hr_employment_history',
    'production.hr_employee_documents',
    'production.hr_separation_records',
    'production.hr_audit_logs'
  ]) {
    assert.ok(cfHr.dataBoundary.databaseTables.includes(tbl), `CF-HR must own ${tbl}`);
  }

  assert.ok(cfHr.dependencies.includes('school_instance_iam'));
  assert.equal(cfHr.iamRequirements.consumesSchoolInstanceIam, true);
  assert.equal(cfHr.iamRequirements.jobTitlesNeverGrantPermissions, true);
  assert.equal(cfHr.centralServiceDependencies.some(c => c.serviceId === 'central_iam'), false);
  assert.equal(cfHr.centralServiceDependencies.some(c => c.serviceId === 'central_messaging'), false);
  assert.ok(cfHr.optionalDependencies.includes('school_communications'));

  assert.equal(HR_MANAGEMENT_FEATURE_TEMPLATE.authRequirements.tenantIsolation, 'forced_rls_tenant_scoped');
  assert.equal(HR_MANAGEMENT_FEATURE_TEMPLATE.authRequirements.crossTenantAccessAllowed, false);
  assert.equal(HR_MANAGEMENT_FEATURE_TEMPLATE.defaultSettings.prohibitAutomatedRejections, true);
  assert.equal(HR_MANAGEMENT_FEATURE_TEMPLATE.defaultSettings.requireMalwareScanBeforeDownload, true);
  assert.ok(
    cfHr.dataBoundary.documentIsolationRules.some(r => r.includes('School A') && r.includes('School B'))
  );
});

test('School Instance IAM is mandatory F0, independent from Central IAM, enforces RBAC, ward isolation, and token rotation', () => {
  const f0 = CANONICAL_FOUNDATION_DEFINITION;
  assert.equal(f0.code, 'F0');
  assert.equal(f0.canonicalId, 'school_instance_iam');
  assert.equal(f0.kind, 'mandatory_foundation');
  assert.equal(SIRAT_AUTHENTICATION_TEMPLATE.templateId, 'school_instance_authentication_template');
  assert.equal(SIRAT_AUTHENTICATION_TEMPLATE.mandatoryForSchoolInstances, true);

  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'test-central-ownership-secret-at-least-32-chars!!';
  try {
    const { signed } = signCentralOwnershipAssertion({
      schoolInstanceId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      applicationInstanceId: '66666666-6666-4666-8666-666666666666',
      ownershipRecordId: '11111111-1111-4111-8111-111111111111',
      ownershipRecordVersion: 1,
      verifiedOwnerSubject: 'proprietor@school-a.edu.ng',
      ownershipEntityId: '44444444-4444-4444-8444-444444444444',
      ownershipEntityName: 'School A Educational Trust',
      ownershipType: 'corporate',
      ownershipRelationship: 'registered_proprietor',
      verificationStatus: 'verified',
      authorisationStatus: 'authorised',
      verificationTransactionId: 'TXN-OWN-001',
      intendedOperation: 'complete_school_activation',
      ttlSeconds: 300
    });

    const verifiedSchoolA = verifyCentralOwnershipAssertionToken(signed.assertionToken, {
      schoolInstanceId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333'
    });
    assert.equal(verifiedSchoolA.valid, true);
    if (verifiedSchoolA.valid) {
      assert.equal(verifiedSchoolA.payload.notASchoolSessionToken, true);
      assert.equal(verifiedSchoolA.payload.requiresLocalAuthentication, true);
    }

    const crossSchoolVerify = verifyCentralOwnershipAssertionToken(signed.assertionToken, {
      schoolInstanceId: '99999999-9999-4999-8999-999999999999',
      tenantId: '33333333-3333-4333-8333-333333333333'
    });
    assert.equal(crossSchoolVerify.valid, false);
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }

  const badIamConfig = validateCanonicalFeatureConfiguration('school_instance_iam', {
    ...f0.defaultConfiguration,
    enforceRefreshTokenRotation: false
  });
  assert.equal(badIamConfig.valid, false);
  assert.ok(badIamConfig.errors.some(e => e.includes('enforceRefreshTokenRotation')));

  for (const feat of CANONICAL_SCHOOL_FEATURES) {
    assert.ok(
      feat.dependencies.includes('school_instance_iam'),
      `Feature ${feat.canonicalId} must declare dependency on school_instance_iam`
    );
    assert.equal(feat.iamRequirements.independentAuthProhibited, true);
    assert.equal(feat.iamRequirements.jobTitlesNeverGrantPermissions, true);
  }
});

test('Feature boundaries and 10 central shared services are strictly enforced', () => {
  assert.equal(CANONICAL_CENTRAL_SERVICES.length, 10);
  assert.equal(CANONICAL_CENTRAL_SERVICE_REGISTRY.length, 10);
  assert.deepEqual(
    CANONICAL_CENTRAL_SERVICES.map(s => s.serviceId),
    [...CANONICAL_CENTRAL_SERVICE_IDS]
  );

  const tracking = getCanonicalCentralService('central_vehicle_tracking')!;
  assert.equal(tracking.operationalStatus, 'planned_deferred');
  assert.equal(tracking.actuallyOperational, false);
  assert.equal(tracking.healthStatus, 'not_ready');

  const f4 = getCanonicalFeatureDefinition('attendance_punctuality')!;
  const f3 = getCanonicalFeatureDefinition('cf_hr')!;
  assert.ok(f4.capabilities.includes('student_attendance'));
  assert.equal(f4.capabilities.includes('staff_attendance_and_punctuality'), false);
  assert.ok(f3.capabilities.includes('staff_attendance_and_punctuality'));
  assert.equal(
    validateCanonicalFeatureConfiguration('attendance_punctuality', {
      ...f4.defaultConfiguration,
      routeStaffDeviceEventsToCfHr: false
    }).valid,
    false
  );

  const f7 = getCanonicalFeatureDefinition('question_bank_assessment')!;
  const f8 = getCanonicalFeatureDefinition('secure_cbt')!;
  assert.notEqual(f7.canonicalId, f8.canonicalId);
  assert.ok(f8.dependencies.includes('question_bank_assessment'));
  assert.equal(f8.dataBoundary.databaseTables.some(t => t.includes('question_items')), false);

  const f10 = getCanonicalFeatureDefinition('academic_records_reporting')!;
  assert.ok(f10.capabilities.includes('results_processing'));
  assert.ok(f10.capabilities.includes('academic_analytics'));
  assert.equal(resolveToCanonicalIdentity('feat_results_processing').canonicalId, 'academic_records_reporting');
  assert.equal(resolveToCanonicalIdentity('feat_academic_analytics').canonicalId, 'academic_records_reporting');

  const f13 = getCanonicalFeatureDefinition('school_communications')!;
  assert.ok(f13.centralServiceDependencies.some(c => c.serviceId === 'central_messaging' && c.mode === 'mandatory'));

  // F15 school_transport child operates independently of deferred GPS; central_vehicle_tracking_integration requires it
  const transportChild = getCampusLogisticsChildCapability('school_transport')!;
  assert.equal(transportChild.centralServiceDependencies.length, 0);
  const trackingChildDef = getCampusLogisticsChildCapability('central_vehicle_tracking_integration')!;
  assert.ok(
    trackingChildDef.centralServiceDependencies.some(
      c => c.serviceId === 'central_vehicle_tracking' && c.mode === 'mandatory'
    )
  );

  const f11 = getCanonicalFeatureDefinition('school_finance')!;
  assert.ok(f11.centralServiceDependencies.some(c => c.serviceId === 'central_payment_connectivity'));
  assert.ok(f11.optionalCapabilities.some(c => c.capabilityId === 'bursary_psp_multi_split'));

  const f5 = getCanonicalFeatureDefinition('curriculum_intelligence')!;
  assert.ok(f5.centralServiceDependencies.some(c => c.serviceId === 'central_ai_gateway' && c.mode === 'mandatory'));
  assert.ok(f7.centralServiceDependencies.some(c => c.serviceId === 'central_ai_gateway'));

  assert.equal(CANONICAL_APPLICATION_OWNERSHIP_MAP.length, 4);
  assert.deepEqual(
    CANONICAL_APPLICATION_OWNERSHIP_MAP.map(a => a.appId),
    [...CANONICAL_APPLICATION_IDS]
  );
  assert.equal(getCanonicalApplicationOwnership('app_curriculum_server')?.applicationRole, 'control_plane');
  assert.equal(getCanonicalApplicationOwnership('app_curriculum_flow')?.provisioningReadinessStatus, 'production_provisionable');
  assert.equal(getCanonicalApplicationOwnership('app_cbt_sovereign')?.provisioningReadinessStatus, 'registered_not_provisionable');
  assert.equal(getCanonicalApplicationOwnership('app_research_analytics')?.provisioningReadinessStatus, 'registered_not_provisionable');
});

test('Provisioning composition Models A, B, C, D and fail-closed guardrails operate cleanly on F0-F15', () => {
  // Model A
  const modelA = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_only',
    deploymentArchitecture: 'shared_database',
    storageStrategy: 'platform_storage'
  });
  assert.equal(modelA.valid, true, modelA.errors.join('; '));
  assert.deepEqual(modelA.mandatoryFoundations, ['school_instance_iam']);
  assert.deepEqual(modelA.resolvedInstallOrder, ['school_instance_iam']);
  assert.equal(validateApplicationInstanceConfiguration(modelA.builderConfiguration!).valid, true);

  // Model B
  const modelB = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration', 'assessment'],
    optionalSuiteFeatures: ['cf_hr', 'secure_cbt']
  });
  assert.equal(modelB.valid, true, modelB.errors.join('; '));
  assert.ok(
    modelB.resolvedInstallOrder.indexOf('question_bank_assessment') <
      modelB.resolvedInstallOrder.indexOf('secure_cbt')
  );

  // Model C with F15 campus_logistics + digital_library
  const modelC = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['school_finance', 'campus_logistics'],
    campusLogisticsCapabilities: ['digital_library'],
    optionalCapabilities: {
      school_finance: ['bursary_psp_multi_split']
    }
  });
  assert.equal(modelC.valid, true, modelC.errors.join('; '));
  assert.ok(modelC.autoIncludedDependencies.includes('school_administration'));
  assert.ok(modelC.autoIncludedDependencies.includes('student_guardian_management'));
  assert.deepEqual(modelC.resolvedCampusLogisticsCapabilities, ['digital_library']);
  assert.ok(modelC.storageArchitecture.schoolIsolatedBuckets.includes('tenants/{tenantId}/digital-library/*'));
  assert.ok(modelC.storageArchitecture.schoolIsolatedBuckets.includes('tenants/{tenantId}/finance/*'));
  assert.ok(modelC.centralServiceAssessments.some(a => a.serviceId === 'central_storage' && a.status === 'ready'));
  assert.ok(modelC.centralServiceAssessments.some(a => a.serviceId === 'central_payment_connectivity' && a.status === 'ready'));

  // Model D deduplicates overlapping features + reports school_transport deferred telemetry honestly
  const modelD = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites_and_features',
    selectedSuites: ['administration', 'logistics_support'],
    selectedFeatures: ['student_guardian_management', 'cf_hr', 'school_communications'],
    campusLogisticsCapabilities: ['school_transport']
  });
  assert.equal(modelD.valid, true, modelD.errors.join('; '));
  assert.ok(modelD.deduplicatedFeatures.includes('student_guardian_management'));
  assert.equal(modelD.resolvedInstallOrder.filter(id => id === 'student_guardian_management').length, 1);
  const trackingAssessment = modelD.centralServiceAssessments.find(a => a.serviceId === 'central_vehicle_tracking');
  assert.ok(trackingAssessment);
  assert.equal(trackingAssessment.status, 'degraded_deferred');
  assert.equal(modelD.builderConfiguration?.centralServiceDependencies?.includes('central_vehicle_tracking'), false);

  // Central shared service rejected as school feature
  const centralAsFeature = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['feat_central_storage_services']
  });
  assert.equal(centralAsFeature.valid, false);
  assert.ok(centralAsFeature.errors.some(e => e.includes('Central shared service')));

  // Missing mandatory central service entitlement rejected
  const unentitledAi = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['curriculum_intelligence'],
    entitledCentralServices: ['central_iam', 'central_curriculum', 'central_textbooks']
  });
  assert.equal(unentitledAi.valid, false);
  assert.ok(unentitledAi.errors.some(e => e.includes("Missing entitlement for mandatory central service 'central_ai_gateway'")));

  // Non-provisionable applications rejected
  for (const appId of ['app_research_analytics', 'app_cbt_sovereign', 'app_curriculum_server'] as const) {
    const appBlocked = composeSchoolApplicationProvisioning({
      applicationId: appId,
      compositionModel: 'application_only'
    });
    assert.equal(appBlocked.valid, false, `Expected ${appId} to be rejected from school provisioning`);
  }

  // Incompatible canonical features rejected
  const incompatResult = composeSchoolApplicationProvisioning(
    {
      applicationId: 'app_curriculum_flow',
      compositionModel: 'application_plus_features',
      selectedFeatures: ['school_finance', 'campus_logistics']
    },
    {
      featureOverrides: {
        school_finance: { incompatibleWith: ['campus_logistics'] },
        campus_logistics: { incompatibleWith: ['school_finance'] }
      }
    }
  );
  assert.equal(incompatResult.valid, false);
  assert.ok(incompatResult.errors.some(e => e.includes('Incompatible feature combination')));

  // Unready feature blocked even with publishedFlag=true & provisionableFlag=true
  const unreadyFeature = composeSchoolApplicationProvisioning(
    {
      applicationId: 'app_curriculum_flow',
      compositionModel: 'application_plus_features',
      selectedFeatures: ['campus_logistics'],
      campusLogisticsCapabilities: ['digital_library']
    },
    {
      featureOverrides: {
        campus_logistics: {
          publishedFlag: true,
          provisionableFlag: true,
          readinessEvidence: {
            ...getCanonicalFeatureDefinition('campus_logistics')!.readinessEvidence,
            acceptanceTests: { verified: false, artifacts: [], notes: 'Acceptance tests missing' }
          }
        }
      }
    }
  );
  assert.equal(unreadyFeature.valid, false);
  assert.equal(unreadyFeature.readinessBlockedFeatures.length, 1);
  assert.equal(unreadyFeature.readinessBlockedFeatures[0].featureId, 'campus_logistics');
});
