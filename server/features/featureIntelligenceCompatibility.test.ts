import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  evaluateFeatureCompatibility,
  getFeatureIntelligenceCatalogSnapshot,
  parseSemVer,
  satisfiesSemVerRange,
  SAMPLE_DEMO_APPLICATION_ID,
  FEATURE_INTELLIGENCE_PROVISIONING_MODELS,
  FEATURE_INTELLIGENCE_READINESS_STATUSES,
  type NewSchoolAuthenticationConfig,
  type NewSchoolLandingPageConfig
} from './featureIntelligenceCompatibilityEngine';
import { createFeaturesRouter } from './routes';

const VALID_AUTH_CONFIG: NewSchoolAuthenticationConfig = {
  siratFoundationEnabled: true,
  allowedAuthMethods: ['password_mfa', 'oidc_sso'],
  mfaPolicy: 'required_for_privileged',
  sessionIsolationMode: 'per_application_instance',
  adminEmail: 'principal@greenfield.edu',
  idpIssuerUrl: 'https://idp.greenfield.edu'
};

const VALID_LANDING_PAGE_CONFIG: NewSchoolLandingPageConfig = {
  schoolDisplayName: 'Greenfield International Academy',
  canonicalHostname: 'portal.greenfield.edu',
  brandingPrimaryColor: '#0F4C81',
  publicPortalEnabled: true,
  loginEntryPath: '/login',
  supportEmail: 'support@greenfield.edu'
};

// ============================================================================
// 1. UNIT TESTS: CATALOG, SEMVER, ALL 7 PROVISIONING MODELS & 8 READINESS STATES
// ============================================================================

test('WP-F: catalog exposes all 7 provisioning models and 8 readiness statuses, never inflating registry presence to ACTIVATION_VERIFIED', () => {
  const catalog = getFeatureIntelligenceCatalogSnapshot();
  assert.equal(catalog.provisioningModels.length, 7);
  assert.deepEqual([...catalog.provisioningModels], [...FEATURE_INTELLIGENCE_PROVISIONING_MODELS]);
  assert.equal(catalog.readinessStatuses.length, 8);
  assert.deepEqual([...catalog.readinessStatuses], [...FEATURE_INTELLIGENCE_READINESS_STATUSES]);
  assert.ok(catalog.features.length >= 16);
  for (const f of catalog.features) {
    assert.equal(f.catalogStatus, 'FEATURE_AVAILABLE');
  }
  const demoApp = catalog.applications.find(a => a.applicationId === SAMPLE_DEMO_APPLICATION_ID);
  assert.ok(demoApp);
  assert.equal(demoApp.isSampleDemo, true);
  assert.equal(demoApp.productionEligible, false);
});

test('WP-F: SemVer parser and range comparator handle exact, caret, tilde, and compound bounds', () => {
  assert.deepEqual(parseSemVer('1.4.2'), { major: 1, minor: 4, patch: 2 });
  assert.equal(parseSemVer('not-a-semver'), null);
  assert.equal(satisfiesSemVerRange('1.2.3', '>=1.0.0 <2.0.0'), true);
  assert.equal(satisfiesSemVerRange('2.0.0', '>=1.0.0 <2.0.0'), false);
  assert.equal(satisfiesSemVerRange('1.5.0', '^1.0.0'), true);
  assert.equal(satisfiesSemVerRange('0.9.9', '^1.0.0'), false);
  assert.equal(satisfiesSemVerRange('1.0.8', '~1.0.0'), true);
  assert.equal(satisfiesSemVerRange('1.1.0', '~1.0.0'), false);
});

test('WP-F Model 1: valid existing_application (app_curriculum_flow) produces PROVISIONING_SUPPORTED and deterministic CS-IIME manifest', () => {
  const res = evaluateFeatureCompatibility({
    provisioningModel: 'existing_application',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_administration', 'student_guardian_management']
  });

  assert.equal(res.overallStatus, 'PROVISIONING_SUPPORTED');
  assert.equal(res.provisionable, true);
  assert.ok(res.resolvedFeatures.includes('school_instance_iam'));
  assert.ok(res.autoIncludedDependencies.includes('school_instance_iam'));
  assert.equal(res.manifest.gcpExecutionPerformed, false);
  assert.equal(res.manifest.mode, 'software_compatibility_and_requirements_only');
  assert.equal(res.manifest.tenantIsolationRequirements.rlsEnforced, true);
  assert.equal(res.manifest.tenantIsolationRequirements.applicationInstanceIsolationRequired, true);
  assert.ok(res.manifest.requiredMigrations.includes(64));
  assert.match(res.manifest.manifestHash, /^[a-f0-9]{64}$/);
});

test('WP-F Model 2: sample_demo_application enforces non-production demo boundary and rejects unsupported features', () => {
  const validDemo = evaluateFeatureCompatibility({
    provisioningModel: 'sample_demo_application',
    selectedFeatures: ['school_administration', 'attendance_punctuality']
  });
  assert.equal(validDemo.overallStatus, 'PROVISIONING_SUPPORTED');
  assert.equal(validDemo.provisionable, true);
  assert.equal(validDemo.manifest.tenantIsolationRequirements.nonProductionDemoBoundary, true);
  assert.ok(validDemo.manifest.requiredIamBoundaries.includes('non_production_sample_demo_isolation_boundary'));
  assert.ok(validDemo.warnings.some(w => /non-production/i.test(w)));

  // Requesting a feature not supported by the sample demo app (e.g. secure_cbt) must block
  const unsupportedDemo = evaluateFeatureCompatibility({
    provisioningModel: 'sample_demo_application',
    selectedFeatures: ['secure_cbt']
  });
  assert.equal(unsupportedDemo.overallStatus, 'PROVISIONING_BLOCKED');
  assert.equal(unsupportedDemo.provisionable, false);
  const cbtEval = unsupportedDemo.featureEvaluations.find(f => f.featureId === 'secure_cbt');
  assert.equal(cbtEval?.status, 'FEATURE_INCOMPATIBLE');
});

test('WP-F Model 3: application_suite (suite_sovereign_assessment_campus) resolves multi-application compatibility cleanly', () => {
  const res = evaluateFeatureCompatibility({
    provisioningModel: 'application_suite',
    applicationSuiteId: 'suite_sovereign_assessment_campus',
    deploymentTarget: 'dedicated_cloud_run_service'
  });
  assert.equal(res.overallStatus, 'PROVISIONING_SUPPORTED');
  assert.equal(res.provisionable, true);
  assert.ok(res.targetApplications.includes('app_curriculum_flow'));
  assert.ok(res.targetApplications.includes('app_cbt_sovereign'));
  assert.ok(res.resolvedFeatures.includes('secure_cbt'));
  assert.ok(res.resolvedFeatures.includes('question_bank_assessment'));
});

test('WP-F Model 4: feature_suite expands canonical suite features and optional opt-in features', () => {
  const res = evaluateFeatureCompatibility({
    provisioningModel: 'feature_suite',
    applicationId: 'app_curriculum_flow',
    featureSuiteId: 'administration',
    optionalSuiteFeatures: ['cf_hr']
  });
  assert.equal(res.overallStatus, 'PROVISIONING_SUPPORTED');
  assert.ok(res.resolvedFeatures.includes('school_administration'));
  assert.ok(res.resolvedFeatures.includes('student_guardian_management'));
  assert.ok(res.resolvedFeatures.includes('attendance_punctuality'));
  assert.ok(res.resolvedFeatures.includes('cf_hr'));
});

test('WP-F Model 5: individual_feature_combination resolves dependencies and checks bursary/finance boundaries', () => {
  const res = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_finance', 'school_communications']
  });
  assert.equal(res.overallStatus, 'PROVISIONING_SUPPORTED');
  assert.ok(res.manifest.requiredDatabaseSchemas.includes('school_finance'));
  assert.ok(res.manifest.requiredMessagingCapabilities.includes('cmag_tenant_scoped_messaging_gateway'));
  assert.ok(res.manifest.requiredIamBoundaries.includes('psp_webhook_signature_and_db_derived_tenant_binding'));
});

test('WP-F Model 6: complete_feature_suite includes F0 + all 15 canonical features in deterministic order', () => {
  const res = evaluateFeatureCompatibility({
    provisioningModel: 'complete_feature_suite',
    applicationId: 'app_curriculum_flow'
  });
  assert.equal(res.overallStatus, 'PROVISIONING_SUPPORTED');
  assert.equal(res.resolvedFeatures.length, 16);
  assert.equal(res.resolvedFeatures[0], 'school_instance_iam');
  assert.ok(res.manifest.requiredStorageCapabilities.includes('central_tenant_isolated_object_storage'));
  assert.ok(res.manifest.requiredMessagingCapabilities.includes('cmag_tenant_scoped_messaging_gateway'));
});

test('WP-F Model 7: new_school_application_instance succeeds ONLY when BOTH authenticationConfig and landingPageConfig are valid', () => {
  const validInstance = evaluateFeatureCompatibility({
    provisioningModel: 'new_school_application_instance',
    applicationId: 'app_curriculum_flow',
    featureSuiteId: 'administration',
    authenticationConfig: VALID_AUTH_CONFIG,
    landingPageConfig: VALID_LANDING_PAGE_CONFIG
  });
  assert.equal(validInstance.overallStatus, 'PROVISIONING_SUPPORTED');
  assert.equal(validInstance.provisionable, true);
  assert.equal(validInstance.configValidationErrors.length, 0);
  assert.equal(validInstance.manifest.schoolInstanceBootstrapRequirements?.authenticationConfigVerified, true);
  assert.equal(validInstance.manifest.schoolInstanceBootstrapRequirements?.landingPageConfigVerified, true);
  assert.equal(validInstance.manifest.schoolInstanceBootstrapRequirements?.canonicalHostname, 'portal.greenfield.edu');

  // Missing authenticationConfig -> PROVISIONING_BLOCKED
  const missingAuth = evaluateFeatureCompatibility({
    provisioningModel: 'new_school_application_instance',
    applicationId: 'app_curriculum_flow',
    landingPageConfig: VALID_LANDING_PAGE_CONFIG
  });
  assert.equal(missingAuth.overallStatus, 'PROVISIONING_BLOCKED');
  assert.equal(missingAuth.provisionable, false);
  assert.ok(missingAuth.configValidationErrors.some(e => /authenticationConfig/i.test(e)));

  // Missing landingPageConfig -> PROVISIONING_BLOCKED
  const missingLanding = evaluateFeatureCompatibility({
    provisioningModel: 'new_school_application_instance',
    applicationId: 'app_curriculum_flow',
    authenticationConfig: VALID_AUTH_CONFIG
  });
  assert.equal(missingLanding.overallStatus, 'PROVISIONING_BLOCKED');
  assert.equal(missingLanding.provisionable, false);
  assert.ok(missingLanding.configValidationErrors.some(e => /landingPageConfig/i.test(e)));

  // Invalid hostname, missing IdP URL for OIDC SSO, disabled SIRAT -> PROVISIONING_BLOCKED
  const invalidBoth = evaluateFeatureCompatibility({
    provisioningModel: 'new_school_application_instance',
    applicationId: 'app_curriculum_flow',
    authenticationConfig: {
      siratFoundationEnabled: false,
      allowedAuthMethods: ['oidc_sso'],
      mfaPolicy: 'required_for_privileged',
      sessionIsolationMode: 'per_application_instance',
      adminEmail: 'invalid-email'
    },
    landingPageConfig: {
      schoolDisplayName: 'A',
      canonicalHostname: 'https://bad host/path',
      brandingPrimaryColor: 'blue',
      publicPortalEnabled: true,
      loginEntryPath: 'login-without-slash'
    }
  });
  assert.equal(invalidBoth.overallStatus, 'PROVISIONING_BLOCKED');
  assert.ok(invalidBoth.configValidationErrors.length >= 6);
});

// ============================================================================
// 2. NEGATIVE / ADVERSARIAL COMPATIBILITY, DEPENDENCY, VERSION & INFRA TESTS
// ============================================================================

test('WP-F Adversarial: missing mandatory dependencies (autoResolveDependencies=false) returns FEATURE_DEPENDENCY_MISSING', () => {
  const res = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['secure_cbt'],
    autoResolveDependencies: false
  });
  assert.equal(res.overallStatus, 'FEATURE_DEPENDENCY_MISSING');
  assert.equal(res.provisionable, false);
  assert.ok(res.missingDependencies.some(m => m.featureId === 'secure_cbt'));
  const cbtEval = res.featureEvaluations.find(f => f.featureId === 'secure_cbt');
  assert.equal(cbtEval?.status, 'FEATURE_DEPENDENCY_MISSING');
});

test('WP-F Adversarial: circular feature dependencies are detected and block provisioning', () => {
  const res = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['custom_feat_a'],
    customDependencyOverrides: {
      custom_feat_a: ['custom_feat_b'],
      custom_feat_b: ['custom_feat_c'],
      custom_feat_c: ['custom_feat_a']
    }
  });
  assert.equal(res.overallStatus, 'PROVISIONING_BLOCKED');
  assert.equal(res.provisionable, false);
  assert.ok(res.circularDependencies.length >= 1);
  assert.ok(res.blockingReasons.some(r => /circular/i.test(r)));
});

test('WP-F Adversarial: conflicting features and mutually incompatible applications are rejected', () => {
  const featureConflict = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_administration', 'secure_cbt'],
    customConflictOverrides: {
      secure_cbt: ['school_administration']
    }
  });
  assert.equal(featureConflict.overallStatus, 'PROVISIONING_BLOCKED');
  assert.equal(featureConflict.conflicts.length, 1);
  assert.equal(
    featureConflict.featureEvaluations.find(f => f.featureId === 'secure_cbt')?.status,
    'FEATURE_INCOMPATIBLE'
  );

  // Non-provisionable control plane application (app_curriculum_server) must be blocked
  const controlPlaneAttempt = evaluateFeatureCompatibility({
    provisioningModel: 'existing_application',
    applicationId: 'app_curriculum_server'
  });
  assert.equal(controlPlaneAttempt.overallStatus, 'PROVISIONING_BLOCKED');
  assert.equal(controlPlaneAttempt.provisionable, false);
  assert.ok(controlPlaneAttempt.blockingReasons.some(r => /not provisionable/i.test(r)));
});

test('WP-F Adversarial: unsupported SemVer application version or feature version range returns FEATURE_INCOMPATIBLE / PROVISIONING_BLOCKED', () => {
  const badAppVersion = evaluateFeatureCompatibility({
    provisioningModel: 'existing_application',
    applicationId: 'app_curriculum_flow',
    targetApplicationVersion: '3.0.0',
    selectedFeatures: ['school_administration']
  });
  assert.equal(badAppVersion.overallStatus, 'PROVISIONING_BLOCKED');
  assert.equal(badAppVersion.provisionable, false);
  assert.ok(badAppVersion.featureEvaluations.every(f => f.status === 'FEATURE_INCOMPATIBLE'));

  const badFeatureRange = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_administration'],
    requestedFeatureVersions: { school_administration: '>=2.5.0' }
  });
  assert.equal(badFeatureRange.overallStatus, 'PROVISIONING_BLOCKED');
  const adminEval = badFeatureRange.featureEvaluations.find(f => f.featureId === 'school_administration');
  assert.equal(adminEval?.status, 'FEATURE_INCOMPATIBLE');
});

test('WP-F Adversarial: missing infrastructure prerequisites return INFRASTRUCTURE_PREREQUISITE_MISSING', () => {
  const res = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_finance', 'school_communications'],
    environmentCapabilities: {
      availableMigrationVersions: [1, 2, 3], // missing required migrations
      availableSharedServices: ['central_iam'], // missing messaging/payment
      availableDatabaseSchemas: ['production'], // missing school_finance schema
      messagingConfigured: false,
      tenantInstanceIsolationEnabled: false
    }
  });
  assert.equal(res.overallStatus, 'INFRASTRUCTURE_PREREQUISITE_MISSING');
  assert.equal(res.provisionable, false);
  assert.ok(res.missingInfrastructurePrerequisites.includes('db_schema:school_finance'));
  assert.ok(res.missingInfrastructurePrerequisites.includes('capability:messaging_transport'));
  assert.ok(res.missingInfrastructurePrerequisites.includes('isolation:tenant_application_instance_rls'));
});

test('WP-F: ACTIVATION_VERIFIED is ONLY granted when explicit verification evidence covers all resolved features', () => {
  const baseReq = {
    provisioningModel: 'individual_feature_combination' as const,
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_administration']
  };

  // Without evidence -> PROVISIONING_SUPPORTED (NEVER ACTIVATION_VERIFIED)
  const withoutEvidence = evaluateFeatureCompatibility(baseReq);
  assert.equal(withoutEvidence.overallStatus, 'PROVISIONING_SUPPORTED');
  assert.ok(withoutEvidence.featureEvaluations.every(f => f.activationVerified === false));

  // With complete verification evidence for both F0 and F1 -> ACTIVATION_VERIFIED
  const withEvidence = evaluateFeatureCompatibility({
    ...baseReq,
    activationEvidence: [
      {
        featureId: 'school_instance_iam',
        verifiedAt: '2026-12-04T00:00:00Z',
        migrationVersionApplied: 89,
        rlsVerified: true,
        healthCheckPassed: true,
        verifierIdentity: 'ci-acceptance-verifier'
      },
      {
        featureId: 'school_administration',
        verifiedAt: '2026-12-04T00:00:00Z',
        migrationVersionApplied: 89,
        rlsVerified: true,
        healthCheckPassed: true,
        verifierIdentity: 'ci-acceptance-verifier'
      }
    ]
  });
  assert.equal(withEvidence.overallStatus, 'ACTIVATION_VERIFIED');
  assert.ok(withEvidence.featureEvaluations.every(f => f.status === 'ACTIVATION_VERIFIED'));
});

test('WP-F: CS-IIME infrastructure requirements manifest is strictly deterministic across repeated runs and different input orderings', () => {
  const run1 = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_communications', 'school_finance', 'attendance_punctuality']
  });
  const run2 = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['attendance_punctuality', 'school_finance', 'school_communications']
  });
  // Sorted arrays & required migrations/schemas/services match identically regardless of input order
  assert.deepEqual(run1.manifest.requiredMigrations, run2.manifest.requiredMigrations);
  assert.deepEqual(run1.manifest.requiredDatabaseSchemas, run2.manifest.requiredDatabaseSchemas);
  assert.deepEqual(run1.manifest.requiredBackendServices, run2.manifest.requiredBackendServices);
  assert.deepEqual(run1.manifest.requiredSharedServices, run2.manifest.requiredSharedServices);
  assert.deepEqual(run1.manifest.requiredIamBoundaries, run2.manifest.requiredIamBoundaries);

  // Identical input yields identical SHA-256 manifestHash
  const run1Repeat = evaluateFeatureCompatibility({
    provisioningModel: 'individual_feature_combination',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_communications', 'school_finance', 'attendance_punctuality']
  });
  assert.equal(run1.manifest.manifestHash, run1Repeat.manifest.manifestHash);
  assert.equal(run1.manifest.gcpExecutionPerformed, false);
});

// ============================================================================
// 3. INTEGRATION TEST: READ-ONLY HTTP ENDPOINTS ON FEATURES ROUTER
// ============================================================================

test('WP-F Integration: GET /feature-intelligence/catalog and POST /feature-intelligence/compatibility work end-to-end with zero GCP calls', async () => {
  const app = express();
  app.use(express.json());
  const router = createFeaturesRouter({
    getPool: () => undefined,
    authorizationMiddleware: {
      requirePermission: () => (_req, _res, next) => next(),
      platformAdministrator: (_req, _res, next) => next()
    }
  });
  app.use('/api/v1', router);

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;

  try {
    const catResp = await fetch(`http://127.0.0.1:${port}/api/v1/feature-intelligence/catalog`);
    assert.equal(catResp.status, 200);
    const catJson = (await catResp.json()) as { success: boolean; catalog: { provisioningModels: unknown[] } };
    assert.equal(catJson.success, true);
    assert.equal(catJson.catalog.provisioningModels.length, 7);

    const evalResp = await fetch(`http://127.0.0.1:${port}/api/v1/feature-intelligence/compatibility`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provisioningModel: 'new_school_application_instance',
        applicationId: 'app_curriculum_flow',
        featureSuiteId: 'teaching',
        authenticationConfig: VALID_AUTH_CONFIG,
        landingPageConfig: VALID_LANDING_PAGE_CONFIG
      })
    });
    assert.equal(evalResp.status, 200);
    const evalJson = (await evalResp.json()) as { success: boolean; evaluation: { overallStatus: string; manifest: { gcpExecutionPerformed: boolean } } };
    assert.equal(evalJson.success, true);
    assert.equal(evalJson.evaluation.overallStatus, 'PROVISIONING_SUPPORTED');
    assert.equal(evalJson.evaluation.manifest.gcpExecutionPerformed, false);

    // Invalid request missing provisioningModel -> 400
    const badResp = await fetch(`http://127.0.0.1:${port}/api/v1/feature-intelligence/compatibility`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(badResp.status, 400);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
