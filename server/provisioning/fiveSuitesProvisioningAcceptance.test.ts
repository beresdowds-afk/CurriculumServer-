/**
 * Five Application Suites Provisioning Production-Readiness Acceptance Suite
 *
 * Covers 48 authoritative acceptance scenarios across:
 *   01–05: Independent provisioning of each of the 5 canonical suites
 *   06–12: Multi-suite combinations, optional F3/F8 add-ons, and F15 child isolation
 *   13–18: Authoritative Application Template Registry & provisioning contract enforcement
 *   19–24: Commercial entitlement, price book, payment gate & technical vs commercial separation
 *   25–30: Dedicated Cloud SQL PG17 vs Shared Supabase PG17 & SCME isolation (zero fallback)
 *   31–36: Domain/DNS/TLS verification, composition hash determinism & suite activation independence
 *   37–42: 18-Dimension Five-Suite Readiness Engine & 11 explicit lifecycle states
 *   43–48: PIAM/SCME/secret isolation, HTTP dry-run suite APIs, migration integrity & UI hygiene
 *
 * Strictly zero live mutations: no live DB writes, no live GCP/DNS/TLS/payment calls.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';

import {
  CANONICAL_FEATURE_SUITES,
  CAMPUS_LOGISTICS_CHILD_CAPABILITIES
} from '../../src/data/canonicalSchoolFeatureCatalog';
import {
  APPLICATION_TEMPLATE_REGISTRY,
  AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE,
  resolveAuthoritativeApplicationTemplate,
  resolveDatabaseProviderForArchitecture
} from '../../src/data/applicationInstanceConfiguration';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import {
  CANONICAL_MIGRATION_REGISTRY,
  resolveCanonicalMigrationClosure
} from '../../packages/shared-types/src/canonicalMigrationRegistry';
import type {
  CampusLogisticsCapabilityId,
  CanonicalCentralServiceId,
  CanonicalFeatureOrFoundationId,
  CanonicalFeatureSuiteId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  EIGHTEEN_READINESS_DIMENSIONS,
  FIVE_SUITE_READINESS_STATES,
  evaluateFiveSuiteReadiness,
  evaluateSingleSuiteReadiness
} from '../features/fiveSuiteReadinessEvaluator';
import { createSignedCiAcceptanceEvidenceRecord } from '../cfipre/acceptanceEvidenceService';
import {
  generateSecretFreeConfiguration,
  runCfipreMigrationPlanDryRun
} from '../cfipre/readinessAndConfigService';
import { createCfipreRouter } from '../cfipre/routes';
import { validateSchoolProvisioningRequest } from '../schoolProvisioning';
import type { DatabasePool } from '../db/postgres';
import type { CfipreCiAcceptanceEvidenceRecord } from '../../packages/shared-types/src/cfipre';
import type { SharedServiceProbeSnapshot } from '../cfipre/sharedServiceReadinessVerifier';

process.env.CONTROL_PLANE_SECRET = 'five_suites_acceptance_test_secret_minimum_32_chars_2026';

const ALL_FIVE_SUITES: readonly CanonicalFeatureSuiteId[] = [
  'administration',
  'teaching',
  'assessment',
  'accounts_billing',
  'logistics_support'
];

const ALL_F0_F15_FEATURES: readonly CanonicalFeatureOrFoundationId[] = [
  'school_instance_iam',
  'school_administration',
  'student_guardian_management',
  'cf_hr',
  'attendance_punctuality',
  'curriculum_intelligence',
  'lesson_planning_delivery',
  'question_bank_assessment',
  'secure_cbt',
  'adaptive_learning_remedial',
  'academic_records_reporting',
  'school_finance',
  'parent_guardian_engagement',
  'school_communications',
  'gate_security_pickup',
  'campus_logistics'
];

const VERIFIED_COMMIT_SHA = 'a1b2c3d4e5f678901234567890abcdef12345678';

function buildFullSignedCiEvidence(commitSha = VERIFIED_COMMIT_SHA): CfipreCiAcceptanceEvidenceRecord[] {
  const executedAt = new Date().toISOString();
  return ALL_F0_F15_FEATURES.map((featureId, idx) =>
    createSignedCiAcceptanceEvidenceRecord({
      evidenceId: `ev-5suite-${idx}-${featureId}`,
      featureId,
      suiteId: 'five-suite-ci-acceptance',
      testName: `${featureId}-acceptance`,
      commitSha,
      environment: 'ci',
      executedAt,
      result: 'passed',
      passedCount: 12,
      failedCount: 0,
      skippedCount: 0,
      source: 'cloud_build_ci',
      validityPeriodMs: 14 * 24 * 60 * 60 * 1000,
      evidenceClass: 'e2e_acceptance_test'
    })
  );
}

function buildHealthySharedServiceProbes(): Partial<Record<CanonicalCentralServiceId, SharedServiceProbeSnapshot>> {
  const readyServices: CanonicalCentralServiceId[] = [
    'central_iam',
    'central_curriculum',
    'central_textbooks',
    'central_ai_gateway',
    'central_messaging',
    'central_storage',
    'central_payment_connectivity',
    'central_custom_domain_whitelabel',
    'central_hybrid_edge_sync'
  ];
  return Object.fromEntries(
    readyServices.map(serviceId => [
      serviceId,
      {
        implemented: true,
        internalHealthOk: true,
        providerCredentialsConfigured: true,
        connectivityVerified: true,
        productionVerified: true,
        detail: 'Injected healthy test probe (zero live mutation).'
      } satisfies SharedServiceProbeSnapshot
    ])
  );
}

function buildValidProvisioningPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    school: {
      name: 'Crestview Model Academy',
      displayName: 'Crestview Model Academy',
      shortName: 'Crestview',
      slug: 'crestview-model-academy',
      schoolType: 'Comprehensive Secondary School',
      country: 'Nigeria',
      stateProvince: 'Lagos State',
      city: 'Lagos',
      physicalAddress: '12 Adeola Odeku Street, Victoria Island',
      officialContactEmail: 'admin@crestview.edu.ng',
      telephone: '+2348091112233',
      principalName: 'Dr. Amina Bello',
      principalEmail: 'principal@crestview.edu.ng'
    },
    configuration: {
      timeZone: 'Africa/Lagos',
      currency: 'NGN',
      language: 'en-NG',
      academicSession: '2026-2027',
      academicTermStructure: [{ name: 'Term 1' }, { name: 'Term 2' }, { name: 'Term 3' }],
      educationLevels: ['Primary', 'Secondary'],
      gradingConfiguration: {}
    },
    administrator: {
      fullName: 'Dr. Amina Bello',
      email: 'principal@crestview.edu.ng'
    },
    applicationId: 'app_curriculum_flow',
    architecture: 'dedicated_database',
    templateId: 'school-standard',
    templateVersion: '1',
    enabledFeatures: ['feat_school_administration_identity'],
    selectedSuites: ['administration'],
    commercial: {
      commercialModel: 'annual',
      planReference: 'PLAN_PRO_COLLEGE',
      priceReference: 'NG-2026.1',
      currency: 'NGN',
      billingInterval: 'year',
      agreedAmountMinor: 45000000
    },
    deployment: {
      requestedSubdomain: 'crestview-model-academy'
    },
    ...overrides
  };
}

async function withExpressApp<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = await new Promise<ReturnType<express.Express['listen']>>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Unable to resolve ephemeral test port');
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(err => (err ? reject(err) : resolve()))
    );
  }
}

// ============================================================================
// SCENARIOS 01–05: INDEPENDENT PROVISIONING OF EACH OF THE 5 SUITES
// ============================================================================

test('Scenario 01: Administration Suite provisions independently with F0 + F1 + F2 + F4', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.ok(result.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(result.resolvedInstallOrder.includes('school_administration'));
  assert.ok(result.resolvedInstallOrder.includes('student_guardian_management'));
  assert.ok(result.resolvedInstallOrder.includes('attendance_punctuality'));
  assert.equal(result.resolvedInstallOrder.includes('cf_hr'), false, 'Optional F3 cf_hr must not auto-activate');
  assert.deepEqual(result.commerciallySelectedSuites, ['administration']);
});

test('Scenario 02: Teaching Suite provisions independently with F0 + F5 + F6 + F9 and prerequisite closure', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['teaching'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.ok(result.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(result.resolvedInstallOrder.includes('curriculum_intelligence'));
  assert.ok(result.resolvedInstallOrder.includes('lesson_planning_delivery'));
  assert.ok(result.resolvedInstallOrder.includes('adaptive_learning_remedial'));
  assert.ok(result.autoIncludedDependencies.length > 0, 'Prerequisites must be explicitly reported as auto-included');
});

test('Scenario 03: Assessment Suite provisions independently with F0 + F7 + F10 (F8 optional unless chosen)', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['assessment'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.ok(result.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(result.resolvedInstallOrder.includes('question_bank_assessment'));
  assert.ok(result.resolvedInstallOrder.includes('academic_records_reporting'));
  assert.equal(result.resolvedInstallOrder.includes('secure_cbt'), false, 'Optional F8 secure_cbt must not auto-activate');
});

test('Scenario 04: Accounts & Billing Suite provisions independently with F0 + F11 school_finance', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['accounts_billing'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.ok(result.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(result.resolvedInstallOrder.includes('school_finance'));
  assert.deepEqual(result.commerciallySelectedSuites, ['accounts_billing']);
});

test('Scenario 05: Logistics & Support Suite provisions independently with F0 + F14 + F15 without auto-activating F15 children', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['logistics_support'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.ok(result.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(result.resolvedInstallOrder.includes('gate_security_pickup'));
  assert.ok(result.resolvedInstallOrder.includes('campus_logistics'));
  assert.deepEqual(result.resolvedCampusLogisticsCapabilities, [], 'Unselected F15 children must remain disabled');
});

// ============================================================================
// SCENARIOS 06–12: MULTI-SUITE COMBINATIONS, OPTIONAL F3/F8 & F15 CHILD ISOLATION
// ============================================================================

test('Scenario 06: All 5 Suites combined compose cleanly with zero duplicate features', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: [...ALL_FIVE_SUITES],
    optionalSuiteFeatures: ['cf_hr', 'secure_cbt'],
    campusLogisticsCapabilities: ['digital_library', 'boarding_hostel', 'school_transport'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.equal(result.resolvedInstallOrder.length, new Set(result.resolvedInstallOrder).size);
  assert.equal(result.commerciallySelectedSuites?.length, 5);
  assert.ok(result.resolvedInstallOrder.includes('cf_hr'));
  assert.ok(result.resolvedInstallOrder.includes('secure_cbt'));
});

test('Scenario 07: Administration + optional F3 (cf_hr) activates school-local HR cleanly', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration'],
    optionalSuiteFeatures: ['cf_hr'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.ok(result.resolvedInstallOrder.includes('cf_hr'));
  assert.ok(result.billableFeatures?.includes('cf_hr'));
});

test('Scenario 08: Assessment + optional F8 (secure_cbt) activates CBT cleanly', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['assessment'],
    optionalSuiteFeatures: ['secure_cbt'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.ok(result.resolvedInstallOrder.includes('secure_cbt'));
});

test('Scenario 09: F15 Digital Library only activates digital_library without boarding or transport', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['logistics_support'],
    campusLogisticsCapabilities: ['digital_library'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.deepEqual(result.resolvedCampusLogisticsCapabilities, ['digital_library']);
  assert.ok(result.centralServiceAssessments.some(s => s.serviceId === 'central_storage'));
});

test('Scenario 10: F15 Boarding Hostel only activates boarding_hostel without requiring central_storage', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['logistics_support'],
    campusLogisticsCapabilities: ['boarding_hostel'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.deepEqual(result.resolvedCampusLogisticsCapabilities, ['boarding_hostel']);
  assert.equal(
    result.centralServiceAssessments.some(s => s.serviceId === 'central_storage' && s.mode === 'mandatory'),
    false
  );
});

test('Scenario 11: F15 School Transport only activates school_transport without enabling deferred tracking', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['logistics_support'],
    campusLogisticsCapabilities: ['school_transport'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.deepEqual(result.resolvedCampusLogisticsCapabilities, ['school_transport']);
  assert.equal(
    result.centralServiceAssessments.some(
      s => s.serviceId === 'central_vehicle_tracking' && s.mode === 'mandatory'
    ),
    false
  );
});

test('Scenario 12: F15 central_vehicle_tracking_integration is honestly flagged as deferred/readiness-blocked without breaking sibling children', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['logistics_support'],
    campusLogisticsCapabilities: ['school_transport', 'central_vehicle_tracking_integration'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.ok(
    result.deferredOrUnavailableCapabilities?.some(
      d => d.capabilityId.includes('central_vehicle_tracking_integration')
    )
  );
  const trackingChild = result.childCapabilityReadiness.find(
    c => c.capabilityId === 'central_vehicle_tracking_integration'
  );
  const transportChild = result.childCapabilityReadiness.find(
    c => c.capabilityId === 'school_transport'
  );
  assert.equal(trackingChild?.ready, false);
  assert.equal(transportChild?.ready, true);
});

// ============================================================================
// SCENARIOS 13–18: AUTHORITATIVE APPLICATION TEMPLATE REGISTRY & CONTRACT
// ============================================================================

test('Scenario 13: Authoritative default template school-standard@1 resolves as published and provisionable', () => {
  const tpl = resolveAuthoritativeApplicationTemplate({
    templateId: 'school-standard',
    templateVersion: '1',
    applicationId: 'app_curriculum_flow'
  });
  assert.equal(tpl.valid, true);
  assert.equal(tpl.resolvedTemplateId, AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId);
  assert.equal(tpl.resolvedTemplateVersion, AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion);
  assert.equal(tpl.status, 'published');
  assert.equal(tpl.provisionable, true);
});

test('Scenario 14: Deprecated legacy template tpl_curriculum_flow_standard@1.0.0 is strictly rejected', () => {
  const legacyEntry = APPLICATION_TEMPLATE_REGISTRY.find(
    t => t.templateId === 'tpl_curriculum_flow_standard'
  );
  assert.equal(legacyEntry?.status, 'deprecated');
  assert.equal(legacyEntry?.provisionable, false);
  const tpl = resolveAuthoritativeApplicationTemplate({
    templateId: 'tpl_curriculum_flow_standard',
    templateVersion: '1.0.0',
    applicationId: 'app_curriculum_flow'
  });
  assert.equal(tpl.valid, false);
  assert.equal(tpl.errorCode, 'TEMPLATE_DEPRECATED_FOR_NEW_PROVISIONING');
});

test('Scenario 15: Unknown template ID is rejected fail-closed', () => {
  const tpl = resolveAuthoritativeApplicationTemplate({
    templateId: 'nonexistent-template',
    templateVersion: '1',
    applicationId: 'app_curriculum_flow'
  });
  assert.equal(tpl.valid, false);
  assert.equal(tpl.errorCode, 'TEMPLATE_NOT_FOUND');
});

test('Scenario 16: Unsupported template version is rejected fail-closed', () => {
  const tpl = resolveAuthoritativeApplicationTemplate({
    templateId: 'school-standard',
    templateVersion: '99.9.9',
    applicationId: 'app_curriculum_flow'
  });
  assert.equal(tpl.valid, false);
  assert.equal(tpl.errorCode, 'TEMPLATE_VERSION_UNSUPPORTED');
});

test('Scenario 17: validateSchoolProvisioningRequest rejects deprecated tpl_curriculum_flow_standard@1.0.0', () => {
  const bad = buildValidProvisioningPayload({
    templateId: 'tpl_curriculum_flow_standard',
    templateVersion: '1.0.0'
  });
  assert.throws(
    () => validateSchoolProvisioningRequest(bad),
    /deprecated|school-standard/i
  );
});

test('Scenario 18: validateSchoolProvisioningRequest accepts valid 5-suite contract with school-standard@1', () => {
  const good = buildValidProvisioningPayload({
    selectedSuites: ['administration', 'teaching', 'accounts_billing'],
    optionalSuiteFeatures: ['cf_hr'],
    architecture: 'dedicated_database'
  });
  const validated = validateSchoolProvisioningRequest(good);
  assert.equal(validated.templateId, 'school-standard');
  assert.equal(validated.architecture, 'dedicated_database');
  assert.deepEqual(validated.selectedSuites, ['administration', 'teaching', 'accounts_billing']);
});

// ============================================================================
// SCENARIOS 19–24: COMMERCIAL ENTITLEMENT, PRICE BOOK & PAYMENT GATES
// ============================================================================

test('Scenario 19: Requesting an unentitled/unpurchased suite is blocked by composition engine', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration', 'accounts_billing'],
    entitledSuites: ['administration'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(e => /accounts_billing|entitle/i.test(e)));
});

test('Scenario 20: Foundation F0 school_instance_iam is never classified as a billable feature', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.ok(result.resolvedInstallOrder.includes('school_instance_iam'));
  assert.equal((result.billableFeatures as readonly string[] | undefined)?.includes('school_instance_iam'), false);
});

test('Scenario 21: Technical readiness is cleanly separated from commercial live billing when BILLING_PAYMENTS_LIVE_ENABLED=false', async () => {
  const report = await evaluateSingleSuiteReadiness('administration', {
    deploymentArchitecture: 'dedicated_database',
    publishedPriceBookActive: true,
    paymentVerified: true,
    liveBillingEnabled: false,
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  assert.equal(report.technicallyReady, true);
  assert.equal(report.technicalReadinessState, 'ready_for_provisioning');
  assert.equal(report.commercialAvailabilityState, 'commercially_priced_sandbox_only');
  assert.equal(report.commerciallyAvailableForLiveBilling, false);
});

test('Scenario 22: Unpublished Price Book blocks commercial availability without falsifying technical readiness', async () => {
  const report = await evaluateSingleSuiteReadiness('teaching', {
    deploymentArchitecture: 'dedicated_database',
    publishedPriceBookActive: false,
    paymentVerified: false,
    liveBillingEnabled: false,
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  assert.equal(report.technicallyReady, true);
  assert.equal(report.commercialAvailabilityState, 'commercial_gate_blocked');
  const commercialDim = report.dimensions.find(d => d.dimension === 'commercial_catalogue_and_pricing');
  assert.equal(commercialDim?.status, 'blocked');
});

test('Scenario 23: Unverified payment blocks payment_and_billing_gate dimension', async () => {
  const report = await evaluateSingleSuiteReadiness('accounts_billing', {
    deploymentArchitecture: 'dedicated_database',
    publishedPriceBookActive: true,
    paymentVerified: false,
    liveBillingEnabled: true,
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  const paymentDim = report.dimensions.find(d => d.dimension === 'payment_and_billing_gate');
  assert.equal(paymentDim?.status, 'blocked');
  assert.equal(report.commercialAvailabilityState, 'commercial_gate_blocked');
});

test('Scenario 24: Verified payment + active published Price Book + liveBillingEnabled yields commercially_available_live', async () => {
  const report = await evaluateSingleSuiteReadiness('administration', {
    deploymentArchitecture: 'dedicated_database',
    publishedPriceBookActive: true,
    paymentVerified: true,
    liveBillingEnabled: true,
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  assert.equal(report.technicallyReady, true);
  assert.equal(report.commercialAvailabilityState, 'commercially_available_live');
  assert.equal(report.commerciallyAvailableForLiveBilling, true);
});

// ============================================================================
// SCENARIOS 25–30: DEDICATED CLOUD SQL PG17 VS SHARED SUPABASE & SCME ISOLATION
// ============================================================================

test('Scenario 25: dedicated_database binds strictly to cloud_sql_postgres with ZERO silent fallback to shared_database', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.equal(result.databaseArchitecture.strategy, 'dedicated_database');
  assert.equal(result.databaseArchitecture.provider, 'cloud_sql_postgres');
});

test('Scenario 26: dedicated_infrastructure binds strictly to cloud_sql_postgres', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['assessment'],
    deploymentArchitecture: 'dedicated_infrastructure'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.equal(result.databaseArchitecture.strategy, 'dedicated_infrastructure');
  assert.equal(result.databaseArchitecture.provider, 'cloud_sql_postgres');
});

test('Scenario 27: shared_database binds strictly to supabase_postgres', () => {
  const result = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration'],
    deploymentArchitecture: 'shared_database'
  });
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.equal(result.databaseArchitecture.strategy, 'shared_database');
  assert.equal(result.databaseArchitecture.provider, 'supabase_postgres');
});

test('Scenario 28: Requesting mismatched database provider (dedicated_database + supabase_postgres) fails closed', () => {
  assert.throws(
    () => resolveDatabaseProviderForArchitecture('dedicated_database', 'supabase_postgres'),
    /must never fall back|Cloud SQL/i
  );
});

test('Scenario 29: Standalone school Cloud SQL migration closure strictly excludes SCME migrations 075, 078, 080', () => {
  const closure = resolveCanonicalMigrationClosure({
    features: ['school_instance_iam', 'school_administration', 'school_finance'],
    standaloneSchoolDatabaseOnly: true
  });
  assert.equal(closure.orderedMigrations.includes(75), false, 'SCME migration 075 must never run on standalone school DB');
  assert.equal(closure.orderedMigrations.includes(78), false, 'SCME migration 078 must never run on standalone school DB');
  assert.equal(closure.orderedMigrations.includes(80), false, 'SCME migration 080 must never run on standalone school DB');
  const unsafeScme = CANONICAL_MIGRATION_REGISTRY.filter(m => !m.standaloneSchoolSafe).map(m => m.version);
  assert.ok(unsafeScme.includes(75));
  assert.ok(unsafeScme.includes(78));
  assert.ok(unsafeScme.includes(80));
});

test('Scenario 30: Dry-run migration plan respects standalone school isolation and produces zero side effects', () => {
  const plan = runCfipreMigrationPlanDryRun({
    request: {
      applicationId: 'app_curriculum_flow',
      features: ['school_instance_iam', 'school_administration', 'student_guardian_management']
    },
    standaloneSchoolDatabaseOnly: true
  });
  assert.equal(plan.executionMode, 'dry_run');
  assert.equal(plan.sideEffects, false);
  assert.equal(plan.persisted, false);
  assert.ok(plan.migrationClosure.orderedMigrations.length > 0);
  assert.equal(plan.migrationClosure.orderedMigrations.includes(75), false);
});

// ============================================================================
// SCENARIOS 31–36: DOMAIN/DNS/TLS, HASH DETERMINISM & SUITE INDEPENDENCE
// ============================================================================

test('Scenario 31: Unverified custom domain surfaces explicit domain_dns_tls_integration blocker', async () => {
  const report = await evaluateSingleSuiteReadiness('administration', {
    deploymentArchitecture: 'dedicated_database',
    customDomainRequested: true,
    domainVerified: false,
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  const domainDim = report.dimensions.find(d => d.dimension === 'domain_dns_tls_integration');
  assert.equal(domainDim?.status, 'blocked');
  assert.ok(report.blockers.some(b => b.dimension === 'domain_dns_tls_integration'));
});

test('Scenario 32: Verified custom domain passes domain_dns_tls_integration dimension', async () => {
  const report = await evaluateSingleSuiteReadiness('administration', {
    deploymentArchitecture: 'dedicated_database',
    customDomainRequested: true,
    domainVerified: true,
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  const domainDim = report.dimensions.find(d => d.dimension === 'domain_dns_tls_integration');
  assert.equal(domainDim?.status, 'passed');
});

test('Scenario 33: Composition hash is 100% deterministic across identical requests', () => {
  const req = {
    applicationId: 'app_curriculum_flow' as const,
    compositionModel: 'application_plus_suites' as const,
    selectedSuites: ['administration', 'teaching'] as CanonicalFeatureSuiteId[],
    optionalSuiteFeatures: ['cf_hr' as const],
    deploymentArchitecture: 'dedicated_database' as const
  };
  const r1 = composeSchoolApplicationProvisioning(req);
  const r2 = composeSchoolApplicationProvisioning(req);
  assert.equal(r1.compositionHash, r2.compositionHash);
  assert.match(r1.compositionHash ?? '', /^comp_[0-9a-f]{16}$/);
});

test('Scenario 34: Composition hash changes when deployment architecture or selected suites change', () => {
  const rDedicated = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration'],
    deploymentArchitecture: 'dedicated_database'
  });
  const rShared = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration'],
    deploymentArchitecture: 'shared_database'
  });
  assert.notEqual(rDedicated.compositionHash, rShared.compositionHash);
});

test('Scenario 35: All 5 canonical suites exist in CANONICAL_FEATURE_SUITES with non-empty required features', () => {
  assert.equal(CANONICAL_FEATURE_SUITES.length, 5);
  for (const suiteId of ALL_FIVE_SUITES) {
    const suite = CANONICAL_FEATURE_SUITES.find(s => s.suiteId === suiteId);
    assert.ok(suite, `Missing canonical suite ${suiteId}`);
    assert.ok(suite.requiredFeatureIds.length >= 1);
  }
});

test('Scenario 36: All 4 F15 Campus Logistics child capabilities exist with central_vehicle_tracking_integration deferred', () => {
  assert.equal(CAMPUS_LOGISTICS_CHILD_CAPABILITIES.length, 4);
  const expected: CampusLogisticsCapabilityId[] = [
    'digital_library',
    'boarding_hostel',
    'school_transport',
    'central_vehicle_tracking_integration'
  ];
  for (const id of expected) {
    const child = CAMPUS_LOGISTICS_CHILD_CAPABILITIES.find(c => c.capabilityId === id);
    assert.ok(child, `Missing F15 child ${id}`);
  }
  const tracking = CAMPUS_LOGISTICS_CHILD_CAPABILITIES.find(
    c => c.capabilityId === 'central_vehicle_tracking_integration'
  );
  assert.equal(tracking?.operationalStatus, 'readiness_gated_deferred');
});

// ============================================================================
// SCENARIOS 37–42: 18-DIMENSION READINESS ENGINE & 11 LIFECYCLE STATES
// ============================================================================

test('Scenario 37: Exactly 11 explicit suite readiness lifecycle states and 18 readiness dimensions are defined', () => {
  assert.equal(FIVE_SUITE_READINESS_STATES.length, 11);
  assert.equal(EIGHTEEN_READINESS_DIMENSIONS.length, 18);
  assert.ok(FIVE_SUITE_READINESS_STATES.includes('ready_for_provisioning'));
  assert.ok(FIVE_SUITE_READINESS_STATES.includes('readiness_blocked'));
  assert.ok(FIVE_SUITE_READINESS_STATES.includes('deprecated'));
});

test('Scenario 38: Combined 5-suite readiness evaluation evaluates all 18 dimensions for every selected suite', async () => {
  const report = await evaluateFiveSuiteReadiness({
    selectedSuites: [...ALL_FIVE_SUITES],
    optionalSuiteFeatures: ['cf_hr', 'secure_cbt'],
    campusLogisticsCapabilities: ['digital_library', 'boarding_hostel', 'school_transport'],
    deploymentArchitecture: 'dedicated_database',
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  assert.equal(report.executionMode, 'dry_run');
  assert.equal(report.sideEffects, false);
  assert.equal(report.persisted, false);
  assert.equal(report.suites.length, 5);
  for (const s of report.suites) {
    assert.equal(s.dimensions.length, 18, `Suite ${s.suiteId} must evaluate all 18 dimensions`);
    assert.equal(
      s.technicallyReady,
      true,
      `Suite ${s.suiteId} should be technically ready with verified CI evidence & probes`
    );
  }
  assert.equal(report.overallTechnicalState, 'ready_for_provisioning');
});

test('Scenario 39: Missing CI acceptance evidence under strict mode forces readiness_blocked (never fakes freshness)', async () => {
  const report = await evaluateSingleSuiteReadiness('administration', {
    deploymentArchitecture: 'dedicated_database',
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: [],
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  assert.equal(report.technicallyReady, false);
  assert.equal(report.technicalReadinessState, 'readiness_blocked');
  const testDim = report.dimensions.find(d => d.dimension === 'ci_acceptance_evidence_verification');
  assert.equal(testDim?.status, 'blocked');
});

test('Scenario 40: Unavailable mandatory shared service blocks ONLY affected suites (central_curriculum -> teaching)', async () => {
  const report = await evaluateFiveSuiteReadiness({
    selectedSuites: ['administration', 'teaching'],
    deploymentArchitecture: 'dedicated_database',
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes(),
    unavailableSharedServices: ['central_curriculum']
  });
  const adminSuite = report.suites.find(s => s.suiteId === 'administration');
  const teachingSuite = report.suites.find(s => s.suiteId === 'teaching');
  assert.equal(adminSuite?.technicallyReady, true, 'Administration must remain ready when only central_curriculum is unavailable');
  assert.equal(teachingSuite?.technicallyReady, false, 'Teaching Suite must block when mandatory central_curriculum is unavailable');
});

test('Scenario 41: Deprecated template blocks application_template_alignment dimension across suites', async () => {
  const report = await evaluateSingleSuiteReadiness('administration', {
    deploymentArchitecture: 'dedicated_database',
    templateId: 'tpl_curriculum_flow_standard',
    templateVersion: '1.0.0',
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  assert.equal(report.technicallyReady, false);
  const tplDim = report.dimensions.find(d => d.dimension === 'application_template_alignment');
  assert.equal(tplDim?.status, 'blocked');
});

test('Scenario 42: Logistics Suite with deferred central_vehicle_tracking_integration is readiness_blocked on tracking while sibling capabilities pass', async () => {
  const report = await evaluateSingleSuiteReadiness('logistics_support', {
    deploymentArchitecture: 'dedicated_database',
    campusLogisticsCapabilities: ['school_transport', 'central_vehicle_tracking_integration'],
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildFullSignedCiEvidence(),
    commitSha: VERIFIED_COMMIT_SHA,
    sharedServiceProbes: buildHealthySharedServiceProbes()
  });
  assert.equal(report.technicallyReady, false);
  assert.equal(report.technicalReadinessState, 'readiness_blocked');
  assert.ok(report.blockers.length > 0);
});

// ============================================================================
// SCENARIOS 43–48: SECRET ISOLATION, HTTP SUITE DRY-RUN, MIGRATION & UI HYGIENE
// ============================================================================

test('Scenario 43: Secret-free configuration generation emits Secret Manager references only (zero raw secret values)', () => {
  const config = generateSecretFreeConfiguration({
    tenantId: 'tenant-crestview',
    schoolId: 'school-crestview',
    applicationInstanceId: 'inst-crestview',
    region: 'europe-west1',
    projectId: 'curriculum-server-prod',
    resolvedFeatures: ['school_instance_iam', 'school_administration', 'school_finance'],
    campusLogisticsCapabilities: []
  });
  assert.ok(config.secretManagerReferences.length >= 3);
  assert.ok(config.secretManagerReferences.every(ref => ref.startsWith('projects/')));
  const serialized = JSON.stringify(config);
  assert.equal(/sk_live|FLWSECK|AIzaSy|BEGIN PRIVATE KEY|postgres:\/\//i.test(serialized), false);
});

test('Scenario 44: HTTP GET /api/v1/cfipre/readiness/suites executes dry-run with zero DB queries and requires auth', async () => {
  let dbQueryCount = 0;
  const spyPool = {
    query: async () => {
      dbQueryCount += 1;
      throw new Error('Dry-run endpoint must NEVER query or write to the database');
    }
  } as unknown as DatabasePool;

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/cfipre',
    createCfipreRouter({
      getPool: () => spyPool,
      resolveCaller: req => {
        const role = String(req.headers['x-test-role'] || '');
        if (!role) return { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
        return { authenticated: true, userId: 'admin_1', role, isPlatformAdmin: role === 'super_admin' };
      }
    })
  );
  await withExpressApp(app, async baseUrl => {
    const unauth = await fetch(`${baseUrl}/api/v1/cfipre/readiness/suites`);
    assert.equal(unauth.status, 401);

    const authResp = await fetch(`${baseUrl}/api/v1/cfipre/readiness/suites`, {
      headers: { 'x-test-role': 'super_admin' }
    });
    assert.equal(authResp.status, 200);
    const body = (await authResp.json()) as {
      executionMode: string;
      sideEffects: boolean;
      persisted: boolean;
      suites: unknown[];
    };
    assert.equal(body.executionMode, 'dry_run');
    assert.equal(body.sideEffects, false);
    assert.equal(body.persisted, false);
    assert.equal(body.suites.length, 5);
  });
  assert.equal(dbQueryCount, 0, 'Dry-run endpoint must NEVER execute DB queries or writes');
});

test('Scenario 45: HTTP POST /api/v1/cfipre/readiness/suites/evaluate validates arbitrary suite subsets read-only', async () => {
  let dbQueryCount = 0;
  const spyPool = {
    query: async () => {
      dbQueryCount += 1;
      throw new Error('Dry-run endpoint must NEVER query or write to the database');
    }
  } as unknown as DatabasePool;

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/cfipre',
    createCfipreRouter({
      getPool: () => spyPool,
      resolveCaller: req => {
        const role = String(req.headers['x-test-role'] || '');
        if (!role) return { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
        return { authenticated: true, userId: 'admin_1', role, isPlatformAdmin: role === 'super_admin' };
      }
    })
  );
  await withExpressApp(app, async baseUrl => {
    const resp = await fetch(`${baseUrl}/api/v1/cfipre/readiness/suites/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-role': 'super_admin'
      },
      body: JSON.stringify({
        selectedSuites: ['administration', 'logistics_support'],
        campusLogisticsCapabilities: ['digital_library'],
        deploymentArchitecture: 'dedicated_database'
      })
    });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as {
      selectedSuites: string[];
      deploymentArchitecture: string;
      persisted: boolean;
    };
    assert.deepEqual(body.selectedSuites, ['administration', 'logistics_support']);
    assert.equal(body.deploymentArchitecture, 'dedicated_database');
    assert.equal(body.persisted, false);
  });
  assert.equal(dbQueryCount, 0);
});

test('Scenario 46: Historical migrations 001–090 are 100% present on disk and registered with zero gaps', () => {
  const migrationsDir = path.resolve(process.cwd(), 'src/db/migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter(f => /^\d{3}_.*\.sql$/.test(f))
    .sort();
  // Stage 4.1 remediation: includes additive migration 090_textbook_generator_production_readiness.sql
  assert.equal(files.length, 90);
  assert.equal(CANONICAL_MIGRATION_REGISTRY.length, 90);
  for (let v = 1; v <= 90; v += 1) {
    const entry = CANONICAL_MIGRATION_REGISTRY.find(m => m.version === v);
    assert.ok(entry, `Missing registry entry for migration ${v}`);
    assert.ok(files.includes(entry.filename), `Missing disk SQL file ${entry.filename}`);
  }
});

test('Scenario 47: ProvisionSchoolModal.tsx has zero deprecated templates, zero fake contacts, and zero fake phone fallbacks', () => {
  const modalSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ProvisionSchoolModal.tsx'),
    'utf8'
  );
  assert.equal(modalSource.includes('tpl_curriculum_flow_standard'), false);
  assert.equal(modalSource.includes('Olusegun Bakare'), false);
  assert.equal(modalSource.includes('proprietor@school.sch.ng'), false);
  assert.equal(modalSource.includes("'+2340000000000'"), false);
  assert.ok(modalSource.includes('AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE'));
  assert.ok(modalSource.includes('composeSchoolApplicationProvisioning'));
});

test('Scenario 48: SchoolRegistrationWizard.tsx wires authoritative 5-Suite selector and zero silent shared_database lock-in', () => {
  const wizardSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/SchoolRegistrationWizard.tsx'),
    'utf8'
  );
  assert.ok(wizardSource.includes('CANONICAL_FEATURE_SUITES'));
  assert.ok(wizardSource.includes('composeSchoolApplicationProvisioning'));
  assert.ok(wizardSource.includes('deploymentArchitecture'));
  assert.ok(wizardSource.includes('selectedSuites'));
  assert.ok(wizardSource.includes('campusLogisticsCapabilities'));
});
