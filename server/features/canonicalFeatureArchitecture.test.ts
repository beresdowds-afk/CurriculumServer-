import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_APPLICATION_IDS,
  CANONICAL_CENTRAL_SERVICE_IDS,
  CANONICAL_FEATURE_LIFECYCLE_STAGES,
  CANONICAL_FEATURE_SUITE_IDS,
  CANONICAL_FOUNDATION_ID,
  CANONICAL_SCHOOL_FEATURE_IDS
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  ALL_CANONICAL_FEATURES_AND_FOUNDATION,
  CANONICAL_APPLICATION_OWNERSHIP_MAP,
  CANONICAL_CENTRAL_SERVICES,
  CANONICAL_FEATURE_SUITES,
  CANONICAL_FOUNDATION_DEFINITION,
  CANONICAL_SCHOOL_FEATURES,
  RETIRED_FEATURE_CONSOLIDATION_MAP,
  evaluateCanonicalFeatureEvidenceReadiness,
  getCanonicalApplicationOwnership,
  getCanonicalCentralServiceDefinition,
  getCanonicalFeatureDefinition,
  getCanonicalFeatureSuite,
  resolveToCanonicalIdentity,
  validateCanonicalFeatureConfiguration
} from '../../src/data/canonicalSchoolFeatureCatalog';
import {
  CURRICULUM_FLOW_BUNDLES,
  expandBundlesToCanonicalFeatures
} from '../../src/data/bundleArchitectureData';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import { validateApplicationInstanceConfiguration } from '../../src/data/applicationInstanceConfiguration';
import {
  evaluateAllCanonicalFeaturesReadiness,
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
// 10.1 CANONICAL FEATURE REGISTRY TESTS
// ============================================================================

test('10.1 canonical feature registry establishes F0 mandatory foundation + 17 unique canonical school features', () => {
  assert.equal(CANONICAL_FOUNDATION_DEFINITION.code, 'F0');
  assert.equal(CANONICAL_FOUNDATION_DEFINITION.canonicalId, CANONICAL_FOUNDATION_ID);
  assert.equal(CANONICAL_SCHOOL_FEATURES.length, 17);
  assert.equal(CANONICAL_SCHOOL_FEATURE_IDS.length, 17);
  assert.equal(ALL_CANONICAL_FEATURES_AND_FOUNDATION.length, 18);

  const uniqueIds = new Set(ALL_CANONICAL_FEATURES_AND_FOUNDATION.map(f => f.canonicalId));
  assert.equal(uniqueIds.size, 18, 'Every canonical feature must have exactly one unique identity');

  const uniqueCodes = new Set(ALL_CANONICAL_FEATURES_AND_FOUNDATION.map(f => f.code));
  assert.equal(uniqueCodes.size, 18, 'Every canonical feature must have a unique F0-F17 code');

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

    // Every feature has a valid configuration schema accepting default settings and rejecting secrets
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

test('10.1 retired feature IDs map accurately to canonical destinations and cannot be independently provisioned', () => {
  const expectedMappings: Record<string, string> = {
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
    feat_logistics_elibrary: 'digital_library',
    feat_logistics_boarding_house: 'boarding_hostel',
    feat_logistics_transportation: 'school_transport',
    feat_central_storage_services: 'central_storage',
    feat_payment_provider_connectivity: 'central_payment_connectivity',
    feat_custom_domain_whitelabel: 'central_custom_domain_whitelabel',
    feat_hybrid_edge_synchronisation: 'central_hybrid_edge_sync'
  };

  for (const [legacyId, expectedCanonical] of Object.entries(expectedMappings)) {
    const resolved = resolveToCanonicalIdentity(legacyId);
    assert.equal(resolved.found, true, `Retired ID '${legacyId}' should resolve`);
    assert.equal(resolved.wasRetiredAlias, true, `Retired ID '${legacyId}' must be flagged as retired alias`);
    assert.equal(resolved.canonicalId, expectedCanonical, `Retired ID '${legacyId}' mapped to wrong destination`);
    assert.equal(resolved.consolidationEntry?.allowDirectIndependentProvisioning, false);
  }

  // Ensure no retired ID is silently registered as a second active canonical feature
  const canonicalIdSet = new Set<string>(ALL_CANONICAL_FEATURES_AND_FOUNDATION.map(f => f.canonicalId));
  for (const entry of RETIRED_FEATURE_CONSOLIDATION_MAP) {
    assert.equal(
      canonicalIdSet.has(entry.previousFeatureId),
      false,
      `Retired ID '${entry.previousFeatureId}' must not appear as a duplicate active canonical feature`
    );
  }
});

test('10.1 evidence-based 11-stage lifecycle and on-disk readiness cannot be bypassed by registry flags', async () => {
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

  // Alias lookup in readiness engine resolves cleanly to canonical definition
  const aliasReport = await evaluateCanonicalFeatureReadiness('feat_hr_management');
  assert.ok(aliasReport);
  assert.equal(aliasReport.canonicalId, 'cf_hr');
  assert.equal(aliasReport.wasRetiredAlias, true);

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
});

// ============================================================================
// 10.2 FEATURE SUITE TESTS
// ============================================================================

test('10.2 five standardised feature suites expand accurately to canonical feature IDs with optional features strictly optional', () => {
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

  // Logistics Support Suite: F14, F15, F16, F17
  assert.deepEqual(expandBundlesToCanonicalFeatures(['logistics_support']), [
    'gate_security_pickup',
    'digital_library',
    'boarding_hostel',
    'school_transport'
  ]);

  // Every CURRICULUM_FLOW_BUNDLES entry aligns with CANONICAL_FEATURE_SUITES
  for (const bundle of CURRICULUM_FLOW_BUNDLES) {
    const suite = getCanonicalFeatureSuite(bundle.key);
    assert.ok(suite, `Missing canonical suite for bundle ${bundle.key}`);
    assert.deepEqual(bundle.canonicalFeatureIds, suite.requiredFeatureIds);
    assert.deepEqual(bundle.optionalCanonicalFeatureIds, suite.optionalFeatureIds);
  }

  // Selecting all 5 suites yields zero duplicates
  const allExpanded = expandBundlesToCanonicalFeatures(CANONICAL_FEATURE_SUITE_IDS, ['cf_hr', 'secure_cbt']);
  assert.equal(new Set(allExpanded).size, allExpanded.length, 'Suites must never produce duplicate features');
});

test('10.2 invalid suite and optional feature combinations are rejected', () => {
  // Requesting cf_hr as an optional suite feature when administration suite is NOT selected
  const invalidOpt = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['assessment'],
    optionalSuiteFeatures: ['cf_hr']
  });
  assert.equal(invalidOpt.valid, false);
  assert.ok(invalidOpt.errors.some(e => e.includes("Optional suite feature 'cf_hr'")));

  // Unknown suite
  const unknownSuite = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['nonexistent_suite' as never]
  });
  assert.equal(unknownSuite.valid, false);
  assert.ok(unknownSuite.errors.some(e => e.includes("Unknown feature suite 'nonexistent_suite'")));
});

// ============================================================================
// 10.3 CF-HR TESTS (School-Local Ownership & Zero Shared Staff Pool)
// ============================================================================

test('10.3 CF-HR enforces school-local records, documents, IAM separation, zero central staff pool, and school messaging', () => {
  const cfHr = getCanonicalFeatureDefinition('cf_hr')!;
  assert.equal(cfHr.code, 'F3');
  assert.equal(cfHr.dataBoundary.dataOwnership, 'school_local');
  assert.equal(cfHr.dataBoundary.crossTenantIsolation, 'forced_rls_tenant_scoped');
  assert.equal(cfHr.dataBoundary.sharedCrossSchoolPoolProhibited, true);
  assert.equal(cfHr.dataBoundary.storageNamespacePattern, 'tenants/{tenantId}/hr-documents/*');

  // Verify all required school-local HR tables are owned by CF-HR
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

  // Must consume School Instance IAM; must NEVER depend on Central IAM or shared staff pool
  assert.ok(cfHr.dependencies.includes('school_instance_iam'));
  assert.equal(cfHr.iamRequirements.consumesSchoolInstanceIam, true);
  assert.equal(cfHr.iamRequirements.jobTitlesNeverGrantPermissions, true);
  assert.equal(
    cfHr.centralServiceDependencies.some(c => c.serviceId === 'central_iam'),
    false,
    'CF-HR must not depend on Central IAM'
  );
  assert.equal(
    cfHr.centralServiceDependencies.some(c => c.serviceId === 'central_messaging'),
    false,
    'CF-HR uses school-provisioned HR communication channels, not a central staff messaging pool'
  );
  assert.ok(cfHr.optionalDependencies.includes('school_communications'));

  // Verify underlying HR template enforces zero cross-tenant access and strict school isolation
  assert.equal(HR_MANAGEMENT_FEATURE_TEMPLATE.authRequirements.tenantIsolation, 'forced_rls_tenant_scoped');
  assert.equal(HR_MANAGEMENT_FEATURE_TEMPLATE.authRequirements.crossTenantAccessAllowed, false);
  assert.equal(HR_MANAGEMENT_FEATURE_TEMPLATE.defaultSettings.prohibitAutomatedRejections, true);
  assert.equal(HR_MANAGEMENT_FEATURE_TEMPLATE.defaultSettings.requireMalwareScanBeforeDownload, true);

  // Verify separation/transfer rule explicitly documented & enforced in isolation boundary
  assert.ok(
    cfHr.dataBoundary.documentIsolationRules.some(r => r.includes('School A') && r.includes('School B')),
    'CF-HR must explicitly prohibit cross-school employee record migration on departure'
  );
});

// ============================================================================
// 10.4 SCHOOL IAM TESTS (Mandatory Foundation & Central IAM Boundary)
// ============================================================================

test('10.4 School Instance IAM is mandatory F0, independent from Central IAM, enforces RBAC, ward isolation, and token rotation', () => {
  const f0 = CANONICAL_FOUNDATION_DEFINITION;
  assert.equal(f0.code, 'F0');
  assert.equal(f0.canonicalId, 'school_instance_iam');
  assert.equal(f0.kind, 'mandatory_foundation');

  // Verify template enforces mandatory foundation & zero shared staff DB
  assert.equal(SIRAT_AUTHENTICATION_TEMPLATE.templateId, 'school_instance_authentication_template');
  assert.equal(SIRAT_AUTHENTICATION_TEMPLATE.mandatoryForSchoolInstances, true);

  // Central IAM ownership assertion verification is school-instance bound and NEVER establishes a school session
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

    // Valid for School A, explicitly marked notASchoolSessionToken & requiresLocalAuthentication
    const verifiedSchoolA = verifyCentralOwnershipAssertionToken(signed.assertionToken, {
      schoolInstanceId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333'
    });
    assert.equal(verifiedSchoolA.valid, true);
    if (verifiedSchoolA.valid) {
      assert.equal(verifiedSchoolA.payload.notASchoolSessionToken, true);
      assert.equal(verifiedSchoolA.payload.requiresLocalAuthentication, true);
    }

    // Rejected for School B (cross-school boundary enforced)
    const crossSchoolVerify = verifyCentralOwnershipAssertionToken(signed.assertionToken, {
      schoolInstanceId: '99999999-9999-4999-8999-999999999999',
      tenantId: '33333333-3333-4333-8333-333333333333'
    });
    assert.equal(crossSchoolVerify.valid, false);
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }

  // F0 configuration rejects disabling refresh-token rotation
  const badIamConfig = validateCanonicalFeatureConfiguration('school_instance_iam', {
    ...f0.defaultConfiguration,
    enforceRefreshTokenRotation: false
  });
  assert.equal(badIamConfig.valid, false);
  assert.ok(badIamConfig.errors.some(e => e.includes('enforceRefreshTokenRotation')));

  // Every school feature F1-F17 depends directly on F0 school_instance_iam and prohibits independent auth
  for (const feat of CANONICAL_SCHOOL_FEATURES) {
    assert.ok(
      feat.dependencies.includes('school_instance_iam'),
      `Feature ${feat.canonicalId} must declare dependency on school_instance_iam`
    );
    assert.equal(feat.iamRequirements.independentAuthProhibited, true);
    assert.equal(feat.iamRequirements.jobTitlesNeverGrantPermissions, true);
  }
});

// ============================================================================
// 10.5 FEATURE BOUNDARY & CENTRAL SHARED-SERVICE TESTS
// ============================================================================

test('10.5 feature boundaries and 10 central shared services are strictly enforced', () => {
  // 10 platform-owned central shared services exist in both catalog and server registry
  assert.equal(CANONICAL_CENTRAL_SERVICES.length, 10);
  assert.equal(CANONICAL_CENTRAL_SERVICE_REGISTRY.length, 10);
  assert.deepEqual(
    CANONICAL_CENTRAL_SERVICES.map(s => s.serviceId),
    [...CANONICAL_CENTRAL_SERVICE_IDS]
  );

  // Central Vehicle Tracking remains honestly planned/deferred
  const tracking = getCanonicalCentralService('central_vehicle_tracking')!;
  assert.equal(tracking.operationalStatus, 'planned_deferred');
  assert.equal(tracking.actuallyOperational, false);
  assert.equal(tracking.healthStatus, 'not_ready');

  // Student attendance = F4; Staff attendance = F3 (cf_hr)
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

  // F7 (question_bank_assessment) and F8 (secure_cbt) remain strictly separate
  const f7 = getCanonicalFeatureDefinition('question_bank_assessment')!;
  const f8 = getCanonicalFeatureDefinition('secure_cbt')!;
  assert.notEqual(f7.canonicalId, f8.canonicalId);
  assert.ok(f8.dependencies.includes('question_bank_assessment'));
  assert.equal(
    f8.dataBoundary.databaseTables.some(t => t.includes('question_items')),
    false,
    'Secure CBT must not duplicate question-bank tables'
  );

  // Single authoritative F10 (academic_records_reporting) owns results + analytics
  const f10 = getCanonicalFeatureDefinition('academic_records_reporting')!;
  assert.ok(f10.capabilities.includes('results_processing'));
  assert.ok(f10.capabilities.includes('academic_analytics'));
  assert.equal(resolveToCanonicalIdentity('feat_results_processing').canonicalId, 'academic_records_reporting');
  assert.equal(resolveToCanonicalIdentity('feat_academic_analytics').canonicalId, 'academic_records_reporting');

  // F13 consumes CMAG (central_messaging)
  const f13 = getCanonicalFeatureDefinition('school_communications')!;
  assert.ok(f13.centralServiceDependencies.some(c => c.serviceId === 'central_messaging' && c.mode === 'mandatory'));

  // F17 consumes central_vehicle_tracking through conditional readiness gate
  const f17 = getCanonicalFeatureDefinition('school_transport')!;
  assert.ok(f17.centralServiceDependencies.some(c => c.serviceId === 'central_vehicle_tracking' && c.mode === 'conditional'));

  // F11 consumes central_payment_connectivity
  const f11 = getCanonicalFeatureDefinition('school_finance')!;
  assert.ok(f11.centralServiceDependencies.some(c => c.serviceId === 'central_payment_connectivity'));
  assert.ok(f11.optionalCapabilities.some(c => c.capabilityId === 'bursary_psp_multi_split'));

  // F5 and F7 consume central_ai_gateway
  const f5 = getCanonicalFeatureDefinition('curriculum_intelligence')!;
  assert.ok(f5.centralServiceDependencies.some(c => c.serviceId === 'central_ai_gateway' && c.mode === 'mandatory'));
  assert.ok(f7.centralServiceDependencies.some(c => c.serviceId === 'central_ai_gateway'));

  // Application ownership distinction preserved across all 4 apps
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

// ============================================================================
// 10.6 PROVISIONING COMPOSITION TESTS (ALL 4 MODELS A, B, C, D)
// ============================================================================

test('10.6 Model A (Application only) provisions app_curriculum_flow with mandatory F0 foundation and valid builder config', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_only',
    deploymentArchitecture: 'shared_database',
    storageStrategy: 'platform_storage'
  });

  assert.equal(result.valid, true, result.errors.join('; '));
  assert.deepEqual(result.mandatoryFoundations, ['school_instance_iam']);
  assert.deepEqual(result.resolvedInstallOrder, ['school_instance_iam']);
  assert.equal(result.selectedSuites.length, 0);
  assert.ok(result.builderConfiguration);
  assert.equal(result.builderConfiguration.compositionModel, 'application_only');
  assert.equal(result.builderConfiguration.authenticationFoundation?.mandatory, true);
  assert.equal(result.databaseArchitecture.tenantIsolationMode, 'forced_rls_tenant_scoped');

  // Builder configuration passes existing validator
  const legacyValidation = validateApplicationInstanceConfiguration(result.builderConfiguration);
  assert.equal(legacyValidation.valid, true, legacyValidation.errors.join('; '));
});

test('10.6 Model B (Application + feature suites) expands suites cleanly and keeps cf_hr & secure_cbt optional', () => {
  const withoutOptionals = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration', 'assessment']
  });
  assert.equal(withoutOptionals.valid, true, withoutOptionals.errors.join('; '));
  assert.ok(withoutOptionals.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(withoutOptionals.resolvedInstallOrder.includes('school_administration'));
  assert.ok(withoutOptionals.resolvedInstallOrder.includes('student_guardian_management'));
  assert.ok(withoutOptionals.resolvedInstallOrder.includes('attendance_punctuality'));
  assert.ok(withoutOptionals.resolvedInstallOrder.includes('question_bank_assessment'));
  assert.ok(withoutOptionals.resolvedInstallOrder.includes('academic_records_reporting'));
  assert.equal(withoutOptionals.resolvedInstallOrder.includes('cf_hr'), false);
  assert.equal(withoutOptionals.resolvedInstallOrder.includes('secure_cbt'), false);

  const withOptionals = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration', 'assessment'],
    optionalSuiteFeatures: ['cf_hr', 'secure_cbt']
  });
  assert.equal(withOptionals.valid, true, withOptionals.errors.join('; '));
  assert.ok(withOptionals.resolvedInstallOrder.includes('cf_hr'));
  assert.ok(withOptionals.resolvedInstallOrder.includes('secure_cbt'));
  // F7 must install before F8
  assert.ok(
    withOptionals.resolvedInstallOrder.indexOf('question_bank_assessment') <
      withOptionals.resolvedInstallOrder.indexOf('secure_cbt')
  );
});

test('10.6 Model C (Application + individual features) auto-resolves dependencies, preserves storage isolation, and checks entitlements', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['school_finance', 'digital_library'],
    optionalCapabilities: {
      school_finance: ['bursary_psp_multi_split']
    }
  });

  assert.equal(result.valid, true, result.errors.join('; '));
  // Auto-resolved F0, F1, F2
  assert.ok(result.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(result.autoIncludedDependencies.includes('school_administration'));
  assert.ok(result.autoIncludedDependencies.includes('student_guardian_management'));
  assert.deepEqual(result.enabledOptionalCapabilities.school_finance, ['bursary_psp_multi_split']);
  assert.ok(result.storageArchitecture.schoolIsolatedBuckets.includes('tenants/{tenantId}/digital-library/*'));
  assert.ok(result.storageArchitecture.schoolIsolatedBuckets.includes('tenants/{tenantId}/finance/*'));
  assert.ok(result.centralServiceAssessments.some(a => a.serviceId === 'central_storage' && a.status === 'ready'));
  assert.ok(
    result.centralServiceAssessments.some(a => a.serviceId === 'central_payment_connectivity' && a.status === 'ready')
  );
  assert.ok(result.builderConfiguration);
  assert.equal(validateApplicationInstanceConfiguration(result.builderConfiguration).valid, true);
});

test('10.6 Model D (Application + suites + individual features) deduplicates overlapping selections cleanly', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites_and_features',
    selectedSuites: ['administration', 'logistics_support'],
    selectedFeatures: ['student_guardian_management', 'cf_hr', 'school_communications']
  });

  assert.equal(result.valid, true, result.errors.join('; '));
  // student_guardian_management came from BOTH administration suite and individual selection -> deduplicated!
  assert.ok(result.deduplicatedFeatures.includes('student_guardian_management'));
  assert.equal(
    result.resolvedInstallOrder.filter(id => id === 'student_guardian_management').length,
    1,
    'Duplicate feature must never be provisioned twice'
  );
  assert.ok(result.resolvedInstallOrder.includes('cf_hr'));
  assert.ok(result.resolvedInstallOrder.includes('school_communications'));
  // School transport in logistics_support must honestly report central_vehicle_tracking as degraded_deferred
  const trackingAssessment = result.centralServiceAssessments.find(a => a.serviceId === 'central_vehicle_tracking');
  assert.ok(trackingAssessment);
  assert.equal(trackingAssessment.status, 'degraded_deferred');
  assert.equal(
    result.builderConfiguration?.centralServiceDependencies?.includes('central_vehicle_tracking'),
    false,
    'Deferred central_vehicle_tracking must NEVER be falsely listed as a provisioned ready dependency'
  );
});

test('10.6 composition engine rejects retired IDs, deferred live telemetry, missing entitlements, non-provisionable apps, incompatibilities, and missing readiness evidence', () => {
  // 1. Retired feature ID blocked from silent independent provisioning
  const retiredBlocked = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['feat_ai_curriculum_advisor']
  });
  assert.equal(retiredBlocked.valid, false);
  assert.ok(retiredBlocked.errors.some(e => e.includes("Retired feature ID 'feat_ai_curriculum_advisor'")));

  // With explicit resolveLegacyAliases=true, normalizes cleanly with migration warning
  const retiredNormalized = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['feat_ai_curriculum_advisor'],
    resolveLegacyAliases: true
  });
  assert.equal(retiredNormalized.valid, true, retiredNormalized.errors.join('; '));
  assert.ok(retiredNormalized.resolvedInstallOrder.includes('curriculum_intelligence'));
  assert.ok(retiredNormalized.migrationWarnings.some(w => w.includes('feat_ai_curriculum_advisor')));

  // 2. Central shared service cannot be provisioned as a school-owned feature
  const centralAsFeature = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['feat_central_storage_services']
  });
  assert.equal(centralAsFeature.valid, false);
  assert.ok(centralAsFeature.errors.some(e => e.includes('Central shared service')));

  // 3. Requesting live GPS telemetry on school_transport fails closed because central_vehicle_tracking is deferred
  const deferredTelemetryBlocked = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['school_transport'],
    featureConfigurations: {
      school_transport: {
        telemetryMode: 'central_vehicle_tracking',
        enableLiveGpsTelemetry: true,
        enforceVehicleSeatCapacity: true
      }
    }
  });
  assert.equal(deferredTelemetryBlocked.valid, false);
  assert.ok(deferredTelemetryBlocked.errors.some(e => e.includes('central_vehicle_tracking')));

  // 4. Missing mandatory central service entitlement rejected
  const unentitledAi = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['curriculum_intelligence'],
    entitledCentralServices: ['central_iam', 'central_curriculum', 'central_textbooks'] // missing central_ai_gateway
  });
  assert.equal(unentitledAi.valid, false);
  assert.ok(unentitledAi.errors.some(e => e.includes("Missing entitlement for mandatory central service 'central_ai_gateway'")));

  // 5. Non-provisionable registered applications (app_research_analytics, app_cbt_sovereign, app_curriculum_server) rejected
  for (const appId of ['app_research_analytics', 'app_cbt_sovereign', 'app_curriculum_server'] as const) {
    const appBlocked = composeSchoolApplicationProvisioning({
      applicationId: appId,
      compositionModel: 'application_only'
    });
    assert.equal(appBlocked.valid, false, `Expected ${appId} to be rejected from school provisioning`);
  }

  // 6. Incompatible feature combination rejected with explanation
  const incompatResult = composeSchoolApplicationProvisioning(
    {
      applicationId: 'app_curriculum_flow',
      compositionModel: 'application_plus_features',
      selectedFeatures: ['boarding_hostel', 'school_transport']
    },
    {
      featureOverrides: {
        boarding_hostel: { incompatibleWith: ['school_transport'] },
        school_transport: { incompatibleWith: ['boarding_hostel'] }
      }
    }
  );
  assert.equal(incompatResult.valid, false);
  assert.ok(incompatResult.errors.some(e => e.includes('Incompatible feature combination')));

  // 7. Feature missing readiness evidence is blocked even with publishedFlag=true & provisionableFlag=true
  const unreadyFeature = composeSchoolApplicationProvisioning(
    {
      applicationId: 'app_curriculum_flow',
      compositionModel: 'application_plus_features',
      selectedFeatures: ['digital_library']
    },
    {
      featureOverrides: {
        digital_library: {
          publishedFlag: true,
          provisionableFlag: true,
          readinessEvidence: {
            ...getCanonicalFeatureDefinition('digital_library')!.readinessEvidence,
            acceptanceTests: { verified: false, artifacts: [], notes: 'Acceptance tests missing' }
          }
        }
      }
    }
  );
  assert.equal(unreadyFeature.valid, false);
  assert.equal(unreadyFeature.readinessBlockedFeatures.length, 1);
  assert.equal(unreadyFeature.readinessBlockedFeatures[0].featureId, 'digital_library');
});
