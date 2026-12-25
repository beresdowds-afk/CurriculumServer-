/**
 * F0–F15 Provisioning Readiness Remediation, Unification & End-to-End Dry-Run Simulation Suite
 *
 * Covers ALL required Verification Groups A–J:
 *   Group A: Single authoritative readiness decision-maker (CFIPRE) & F0–F15 canonical inventory
 *   Group B: 100% Canonical Migration Dependency Registry reconciliation (001–090) & PG17 checks
 *   Group C: 9-State Shared-Service Readiness Verifier across all 10 central services
 *   Group D: Real API Capability Registration & Express Route Verifier (39/39 prefixes)
 *   Group E: Genuine CI Acceptance Evidence Verifier (SHA-256, commit SHA, expiry, fail-closed)
 *   Group F: Strictly Non-Persisting, Side-Effect-Free Dry-Run Operations & HTTP Routes
 *   Group G: F15 Campus Logistics Parent + 4 Independent Child Capabilities & Legacy Alias Guard
 *   Group H: Secret-Free Configuration Preview & SCME/Tenant/Cross-School Isolation
 *   Group I: Unified 5-Dimension Readiness Contract (code, internal, test, provider, production)
 *   Group J: All 12 Full End-to-End Dry-Run Simulation Scenarios + Structured JSON & Text Report
 *
 * Strictly read-only & zero live mutations.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';

import {
  CANONICAL_BASELINE_MIGRATION_VERSIONS,
  CANONICAL_MIGRATION_REGISTRY,
  getCanonicalMigrationsForChildCapability,
  getCanonicalMigrationsForFeature,
  resolveCanonicalMigrationClosure
} from '../../packages/shared-types/src/canonicalMigrationRegistry';
import {
  ALL_CANONICAL_FEATURES_AND_FOUNDATION,
  CAMPUS_LOGISTICS_CHILD_CAPABILITIES
} from '../../src/data/canonicalSchoolFeatureCatalog';
import {
  CFIPRE_15_FEATURE_INVENTORY,
  CFIPRE_APPLICATIONS,
  resolveCfipreComposition
} from './canonical15FeatureManifest';
import { generateF0ToF15MigrationCoverageReport } from './canonicalMigrationRegistry';
import {
  verifyAllSharedServicesReadiness,
  verifySharedServiceReadiness,
  type SharedServiceProbeSnapshot
} from './sharedServiceReadinessVerifier';
import {
  generateApiCapabilityCoverageReport,
  verifyDeclaredApiPrefix
} from './apiCapabilityVerifier';
import {
  computeAcceptanceEvidenceChecksum,
  createSignedCiAcceptanceEvidenceRecord,
  verifyCiAcceptanceEvidenceForFeature
} from './acceptanceEvidenceService';
import {
  evaluateCfipreReadiness,
  runCfipreCompositionDryRun,
  runCfipreConfigurationPreviewDryRun,
  runCfipreDependencyResolutionDryRun,
  runCfipreFeatureReadinessDryRun,
  runCfipreMigrationPlanDryRun,
  runCfipreProvisioningPlanDryRun
} from './readinessAndConfigService';
import { createCfipreRouter } from './routes';
import { CfipreProvisioningEngine } from './provisioningEngine';
import {
  evaluateAuthoritativeF0ToF15ReadinessDryRun
} from '../features/provisioningReadinessEngine';
import type { DatabasePool } from '../db/postgres';
import type {
  CanonicalCentralServiceId,
  CanonicalFeatureOrFoundationId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import type {
  CfipreCiAcceptanceEvidenceRecord,
  CfipreSharedServiceOperationalState
} from '../../packages/shared-types/src/cfipre';

process.env.CONTROL_PLANE_SECRET = 'f0_f15_readiness_test_signing_secret_32chars_2026';

const ALL_16_FEATURES: readonly CanonicalFeatureOrFoundationId[] = [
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

const TEST_COMMIT_SHA = 'deadbeefcafebabe1234567890abcdef12345678';

function createVerifiedEvidenceBundle(commitSha = TEST_COMMIT_SHA): CfipreCiAcceptanceEvidenceRecord[] {
  const executedAt = new Date().toISOString();
  return ALL_16_FEATURES.map((featureId, i) =>
    createSignedCiAcceptanceEvidenceRecord({
      evidenceId: `ci-ev-${i}-${featureId}`,
      featureId,
      suiteId: 'f0-f15-ci-suite',
      testName: `acceptance_${featureId}`,
      commitSha,
      environment: 'ci',
      executedAt,
      result: 'passed',
      passedCount: 15,
      failedCount: 0,
      skippedCount: 0,
      source: 'cloud_build_ci',
      validityPeriodMs: 14 * 24 * 60 * 60 * 1000,
      evidenceClass: 'e2e_acceptance_test'
    })
  );
}

function createAllOperationalProbes(): Partial<Record<CanonicalCentralServiceId, SharedServiceProbeSnapshot>> {
  const services: CanonicalCentralServiceId[] = [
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
    services.map(serviceId => [
      serviceId,
      {
        implemented: true,
        internalHealthOk: true,
        providerCredentialsConfigured: true,
        connectivityVerified: true,
        productionVerified: true,
        detail: 'Synthetic healthy probe for dry-run verification'
      } satisfies SharedServiceProbeSnapshot
    ])
  );
}

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = await new Promise<ReturnType<express.Express['listen']>>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to bind ephemeral server');
    return await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(err => (err ? reject(err) : resolve()))
    );
  }
}

// ============================================================================
// GROUP A: SINGLE AUTHORITATIVE READINESS DECISION-MAKER (CFIPRE)
// ============================================================================

test('Group A1: CFIPRE inventory covers exactly F0 through F15 (16 canonical entries) and binds school-standard@1', () => {
  assert.equal(CFIPRE_15_FEATURE_INVENTORY.length, 16);
  for (const id of ALL_16_FEATURES) {
    assert.ok(
      CFIPRE_15_FEATURE_INVENTORY.some(f => f.featureId === id),
      `Missing ${id} in CFIPRE_15_FEATURE_INVENTORY`
    );
  }
  const flowApp = CFIPRE_APPLICATIONS.find(a => a.applicationId === 'app_curriculum_flow');
  assert.ok(flowApp?.templateIds.includes('school-standard@1'));
  assert.equal(flowApp?.templateIds.includes('tpl_curriculum_flow_standard@1.0.0'), false);
});

test('Group A2: provisioningReadinessEngine delegates authoritative F0–F15 dry-run readiness directly to CFIPRE', async () => {
  const req = {
    applicationId: 'app_curriculum_flow' as const,
    features: ['school_administration', 'student_guardian_management']
  };
  const opts = {
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: createVerifiedEvidenceBundle(),
    commitSha: TEST_COMMIT_SHA,
    sharedServiceProbes: createAllOperationalProbes()
  };
  const direct = await runCfipreFeatureReadinessDryRun(req, opts);
  const delegated = await evaluateAuthoritativeF0ToF15ReadinessDryRun(req, opts);
  assert.equal(delegated.status, direct.status);
  assert.deepEqual(delegated.composition.resolvedFeatures, direct.composition.resolvedFeatures);
  assert.equal(delegated.executionMode, 'dry_run');
  assert.equal(delegated.persisted, false);
});

// ============================================================================
// GROUP B: 100% CANONICAL MIGRATION DEPENDENCY REGISTRY RECONCILIATION (001–090)
// ============================================================================

test('Group B1: All 16 F0–F15 features have IDENTICAL migration arrays across catalog, manifest, and canonical registry', () => {
  for (const featureId of ALL_16_FEATURES) {
    const registryMigrations = [...getCanonicalMigrationsForFeature(featureId)].sort((a, b) => a - b);
    const catalogDef = ALL_CANONICAL_FEATURES_AND_FOUNDATION.find(f => f.canonicalId === featureId);
    const manifestDef = CFIPRE_15_FEATURE_INVENTORY.find(f => f.featureId === featureId);

    assert.ok(catalogDef, `Missing ${featureId} in ALL_CANONICAL_FEATURES_AND_FOUNDATION`);
    assert.ok(manifestDef, `Missing ${featureId} in CFIPRE_15_FEATURE_INVENTORY`);

    const catalogMigrations = [...catalogDef.dataBoundary.requiredMigrations].sort((a, b) => a - b);
    const manifestMigrations = [...manifestDef.migrationVersions].sort((a, b) => a - b);

    assert.deepEqual(catalogMigrations, registryMigrations, `Catalog migration mismatch for ${featureId}`);
    assert.deepEqual(manifestMigrations, registryMigrations, `CFIPRE manifest migration mismatch for ${featureId}`);
  }
});

test('Group B2: All 4 F15 Campus Logistics child capabilities have identical migrations across catalog & canonical registry', () => {
  for (const child of CAMPUS_LOGISTICS_CHILD_CAPABILITIES) {
    const expected = [...getCanonicalMigrationsForChildCapability(child.capabilityId)].sort((a, b) => a - b);
    const actual = [...child.requiredMigrations].sort((a, b) => a - b);
    assert.deepEqual(actual, expected, `Child migration mismatch for ${child.capabilityId}`);
  }
});

test('Group B3: Disk Migration Coverage Report verifies all 96 SQL files (001–096), zero missing, zero PG17 incompatibilities', () => {
  const report = generateF0ToF15MigrationCoverageReport();
  assert.equal(report.totalDiskMigrations, 96);
  assert.equal(report.totalRegistryMigrations, 96);
  assert.equal(report.missingRegistryFiles.length, 0);
  assert.equal(report.unregisteredDiskFiles.length, 0);
  assert.equal(report.allValid, true);
  assert.equal(report.features.length, 16);
  assert.equal(report.childCapabilities.length, 4);
  assert.ok(report.diskVerifications.every(v => v.postgresql17Warnings.length === 0));
  assert.ok(CANONICAL_BASELINE_MIGRATION_VERSIONS.includes(1));
  assert.ok(CANONICAL_BASELINE_MIGRATION_VERSIONS.includes(92));
  assert.ok(CANONICAL_BASELINE_MIGRATION_VERSIONS.includes(93));
  assert.ok(CANONICAL_BASELINE_MIGRATION_VERSIONS.includes(94));
  assert.ok(CANONICAL_BASELINE_MIGRATION_VERSIONS.includes(95));
  assert.equal(CANONICAL_MIGRATION_REGISTRY.length, 96);
});

test('Group B4: Migration closure strictly separates baseline vs feature-specific and excludes SCME 075/078/080 from standalone school DB', () => {
  const closure = resolveCanonicalMigrationClosure({
    features: ['school_instance_iam', 'school_administration', 'attendance_punctuality'],
    standaloneSchoolDatabaseOnly: true
  });
  assert.ok(closure.baselineMigrations.length > 0);
  assert.ok(closure.featureSpecificMigrations.length > 0);
  assert.equal(
    closure.orderedMigrations.length,
    new Set(closure.orderedMigrations).size,
    'Zero duplicate versions'
  );
  assert.equal(closure.orderedMigrations.includes(75), false);
  assert.equal(closure.orderedMigrations.includes(78), false);
  assert.equal(closure.orderedMigrations.includes(80), false);
});

// ============================================================================
// GROUP C: 9-STATE SHARED-SERVICE READINESS VERIFIER (ALL 10 CENTRAL SERVICES)
// ============================================================================

test('Group C1: Verifier evaluates all 10 central shared services with zero secret leakage', () => {
  const results = verifyAllSharedServicesReadiness({
    env: {
      GEMINI_API_KEY: 'AIzaSy_SUPER_SECRET_TEST_KEY_SHOULD_NEVER_APPEAR',
      PAYSTACK_SECRET_KEY: 'sk_live_SECRET_SHOULD_NEVER_APPEAR'
    } as unknown as NodeJS.ProcessEnv
  });
  assert.equal(results.length, 10);
  const serialized = JSON.stringify(results);
  assert.equal(serialized.includes('AIzaSy_SUPER_SECRET'), false);
  assert.equal(serialized.includes('sk_live_SECRET'), false);
});

test('Group C2: central_vehicle_tracking honestly reports planned_deferred state', () => {
  const result = verifySharedServiceReadiness('central_vehicle_tracking', {
    env: {} as NodeJS.ProcessEnv
  });
  assert.equal(result.operationalState, 'planned_deferred');
  assert.equal(result.legacyStatus, 'planned_deferred');
  assert.equal(result.connectivityVerified, false);
});

test('Group C3: Live probe takes precedence over static flags and accurately surfaces degraded/unavailable/production_operational', () => {
  const validStates: CfipreSharedServiceOperationalState[] = [
    'not_implemented',
    'planned_deferred',
    'implemented',
    'internally_operational',
    'provider_credentials_configured',
    'connectivity_verified',
    'production_operational',
    'degraded',
    'unavailable'
  ];

  const operational = verifySharedServiceReadiness('central_ai_gateway', {
    probe: {
      implemented: true,
      internalHealthOk: true,
      providerCredentialsConfigured: true,
      connectivityVerified: true,
      productionVerified: true,
      detail: 'Vertex AI gateway verified'
    }
  });
  assert.equal(operational.operationalState, 'production_operational');
  assert.ok(validStates.includes(operational.operationalState));

  const degraded = verifySharedServiceReadiness('central_messaging', {
    probe: {
      implemented: true,
      internalHealthOk: true,
      providerCredentialsConfigured: true,
      connectivityVerified: true,
      productionVerified: false,
      degraded: true,
      detail: 'Elevated SMS latency'
    }
  });
  assert.equal(degraded.operationalState, 'degraded');

  const unavailable = verifySharedServiceReadiness('central_storage', {
    probe: {
      implemented: true,
      internalHealthOk: false,
      providerCredentialsConfigured: true,
      connectivityVerified: false,
      productionVerified: false,
      unavailable: true,
      detail: 'GCS bucket unreachable'
    }
  });
  assert.equal(unavailable.operationalState, 'unavailable');
});

// ============================================================================
// GROUP D: REAL API CAPABILITY REGISTRATION & EXPRESS ROUTE VERIFIER
// ============================================================================

test('Group D1: API Capability Coverage Report verifies 100% of declared F0–F15 + F15 child prefixes against PRODUCTION_CAPABILITIES', () => {
  const report = generateApiCapabilityCoverageReport();
  assert.equal(report.totalDeclaredPrefixes, 39);
  assert.equal(report.verifiedPrefixes, 39);
  assert.equal(report.unverifiedPrefixes, 0);
  assert.equal(report.allVerified, true);
  assert.equal(report.items.filter(i => !i.verified).length, 0);
});

test('Group D2: Unregistered/fictional API prefix fails verification honestly', () => {
  const check = verifyDeclaredApiPrefix({
    featureId: 'school_administration',
    declaredPrefix: '/api/v1/does-not-exist-anywhere'
  });
  assert.equal(check.verified, false);
  assert.equal(check.matchedCapabilityIds.length, 0);
});

// ============================================================================
// GROUP E: GENUINE CI ACCEPTANCE EVIDENCE VERIFIER (FAIL-CLOSED)
// ============================================================================

test('Group E1: Valid SHA-256 signed CI evidence passes verification', () => {
  const record = createSignedCiAcceptanceEvidenceRecord({
    evidenceId: 'ev-valid-001',
    featureId: 'school_administration',
    suiteId: 'ci-main',
    testName: 'school_admin_acceptance',
    commitSha: TEST_COMMIT_SHA,
    environment: 'ci',
    executedAt: new Date().toISOString(),
    result: 'passed',
    passedCount: 10,
    failedCount: 0,
    skippedCount: 0,
    source: 'cloud_build_ci',
    validityPeriodMs: 14 * 24 * 60 * 60 * 1000,
    evidenceClass: 'e2e_acceptance_test'
  });
  const outcome = verifyCiAcceptanceEvidenceForFeature({
    featureId: 'school_administration',
    records: [record],
    expectedCommitSha: TEST_COMMIT_SHA
  });
  assert.equal(outcome.valid, true);
  assert.equal(outcome.status, 'verified_ci');
});

test('Group E2: Missing evidence fails closed with MISSING_ACCEPTANCE_EVIDENCE (never fabricates nowMs)', () => {
  const outcome = verifyCiAcceptanceEvidenceForFeature({
    featureId: 'school_finance',
    records: [],
    expectedCommitSha: TEST_COMMIT_SHA
  });
  assert.equal(outcome.valid, false);
  assert.equal(outcome.status, 'missing');
  assert.equal(outcome.blockerCode, 'MISSING_ACCEPTANCE_EVIDENCE');
});

test('Group E3: Stale/expired evidence fails closed with STALE_ACCEPTANCE_EVIDENCE', () => {
  const staleRecord = createSignedCiAcceptanceEvidenceRecord({
    evidenceId: 'ev-stale-001',
    featureId: 'school_administration',
    suiteId: 'ci-main',
    testName: 'school_admin_acceptance',
    commitSha: TEST_COMMIT_SHA,
    environment: 'ci',
    executedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    result: 'passed',
    passedCount: 10,
    failedCount: 0,
    skippedCount: 0,
    source: 'cloud_build_ci',
    validityPeriodMs: 7 * 24 * 60 * 60 * 1000,
    evidenceClass: 'e2e_acceptance_test'
  });
  const outcome = verifyCiAcceptanceEvidenceForFeature({
    featureId: 'school_administration',
    records: [staleRecord],
    expectedCommitSha: TEST_COMMIT_SHA
  });
  assert.equal(outcome.valid, false);
  assert.equal(outcome.status, 'stale');
  assert.equal(outcome.blockerCode, 'STALE_ACCEPTANCE_EVIDENCE');
});

test('Group E4: Failed test run, commit mismatch, tampered checksum, and untrusted source ALL fail closed', () => {
  const base = {
    evidenceId: 'ev-check-001',
    featureId: 'school_administration',
    suiteId: 'ci-main',
    testName: 'school_admin_acceptance',
    commitSha: TEST_COMMIT_SHA,
    environment: 'ci' as const,
    executedAt: new Date().toISOString(),
    result: 'passed' as const,
    passedCount: 10,
    failedCount: 0,
    skippedCount: 0,
    source: 'cloud_build_ci' as const,
    validityPeriodMs: 14 * 24 * 60 * 60 * 1000,
    evidenceClass: 'e2e_acceptance_test' as const
  };

  // Failed run
  const failedRec = createSignedCiAcceptanceEvidenceRecord({ ...base, result: 'failed', failedCount: 1 });
  const failedOutcome = verifyCiAcceptanceEvidenceForFeature({
    featureId: 'school_administration',
    records: [failedRec],
    expectedCommitSha: TEST_COMMIT_SHA
  });
  assert.equal(failedOutcome.valid, false);
  assert.equal(failedOutcome.status, 'failed');
  assert.equal(failedOutcome.blockerCode, 'FAILED_ACCEPTANCE_EVIDENCE');

  // Commit mismatch
  const wrongCommitRec = createSignedCiAcceptanceEvidenceRecord({
    ...base,
    commitSha: '0000000000000000000000000000000000000000'
  });
  const mismatchOutcome = verifyCiAcceptanceEvidenceForFeature({
    featureId: 'school_administration',
    records: [wrongCommitRec],
    expectedCommitSha: TEST_COMMIT_SHA
  });
  assert.equal(mismatchOutcome.valid, false);
  assert.equal(mismatchOutcome.status, 'commit_mismatch');
  assert.equal(mismatchOutcome.blockerCode, 'ACCEPTANCE_EVIDENCE_COMMIT_MISMATCH');

  // Tampered checksum
  const tamperedRec: CfipreCiAcceptanceEvidenceRecord = {
    ...createSignedCiAcceptanceEvidenceRecord(base),
    checksum: computeAcceptanceEvidenceChecksum({ ...base, passedCount: 999 })
  };
  const tamperedOutcome = verifyCiAcceptanceEvidenceForFeature({
    featureId: 'school_administration',
    records: [tamperedRec],
    expectedCommitSha: TEST_COMMIT_SHA
  });
  assert.equal(tamperedOutcome.valid, false);
  assert.equal(tamperedOutcome.status, 'checksum_invalid');
  assert.equal(tamperedOutcome.blockerCode, 'ACCEPTANCE_EVIDENCE_CHECKSUM_INVALID');

  // Untrusted source
  const untrustedRec = createSignedCiAcceptanceEvidenceRecord({
    ...base,
    source: 'manual_untrusted'
  });
  const untrustedOutcome = verifyCiAcceptanceEvidenceForFeature({
    featureId: 'school_administration',
    records: [untrustedRec],
    expectedCommitSha: TEST_COMMIT_SHA
  });
  assert.equal(untrustedOutcome.valid, false);
  assert.equal(untrustedOutcome.status, 'untrusted_source');
  assert.equal(untrustedOutcome.blockerCode, 'UNTRUSTED_ACCEPTANCE_EVIDENCE_SOURCE');
});

// ============================================================================
// GROUP F: STRICTLY NON-PERSISTING, SIDE-EFFECT-FREE DRY-RUN OPERATIONS & ROUTES
// ============================================================================

test('Group F1: All 6 dry-run service operations return executionMode=dry_run, sideEffects=false, persisted=false', async () => {
  const rReadiness = await runCfipreFeatureReadinessDryRun(
    { applicationId: 'app_curriculum_flow', features: ['school_administration'] },
    {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: createVerifiedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: createAllOperationalProbes()
    }
  );
  assert.equal(rReadiness.executionMode, 'dry_run');
  assert.equal(rReadiness.sideEffects, false);
  assert.equal(rReadiness.persisted, false);
  assert.equal(rReadiness.status, 'ready');

  const rComp = runCfipreCompositionDryRun({
    applicationId: 'app_curriculum_flow',
    featureSuites: ['administration']
  });
  assert.equal(rComp.executionMode, 'dry_run');
  assert.equal(rComp.sideEffects, false);
  assert.equal(rComp.persisted, false);
  assert.equal(rComp.composition.valid, true);

  const rDeps = runCfipreDependencyResolutionDryRun({
    applicationId: 'app_curriculum_flow',
    features: ['academic_records_reporting']
  });
  assert.equal(rDeps.executionMode, 'dry_run');
  assert.equal(rDeps.sideEffects, false);
  assert.equal(rDeps.persisted, false);
  assert.ok(rDeps.autoIncludedDependencies.length > 0);

  const rMig = runCfipreMigrationPlanDryRun({
    request: {
      applicationId: 'app_curriculum_flow',
      features: ['school_instance_iam', 'school_administration']
    },
    standaloneSchoolDatabaseOnly: true
  });
  assert.equal(rMig.executionMode, 'dry_run');
  assert.equal(rMig.sideEffects, false);
  assert.equal(rMig.persisted, false);
  assert.ok(rMig.migrationClosure.orderedMigrations.length > 0);

  const rCfg = runCfipreConfigurationPreviewDryRun({
    tenantId: 'tenant-dry',
    schoolId: 'school-dry',
    applicationInstanceId: 'inst-dry',
    region: 'europe-west1',
    projectId: 'curriculum-dry',
    request: {
      applicationId: 'app_curriculum_flow',
      features: ['school_instance_iam', 'school_administration']
    }
  });
  assert.equal(rCfg.executionMode, 'dry_run');
  assert.equal(rCfg.sideEffects, false);
  assert.equal(rCfg.persisted, false);
  assert.equal(rCfg.secretExposurePrevented, true);

  const rPlan = await runCfipreProvisioningPlanDryRun({
    tenantId: 'tenant-dry',
    schoolId: 'school-dry',
    applicationInstanceId: 'inst-dry',
    region: 'europe-west1',
    projectId: 'curriculum-dry',
    request: {
      applicationId: 'app_curriculum_flow',
      featureSuites: ['administration']
    },
    options: {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: createVerifiedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: createAllOperationalProbes()
    }
  });
  assert.equal(rPlan.executionMode, 'dry_run');
  assert.equal(rPlan.sideEffects, false);
  assert.equal(rPlan.persisted, false);
  assert.equal(rPlan.status, 'ready');
});

test('Group F2: All 11 HTTP dry-run & coverage routes enforce auth and perform ZERO DB queries or engine mutations', async () => {
  let dbQueryCount = 0;
  const spyPool = {
    query: async () => {
      dbQueryCount += 1;
      throw new Error('Dry-run endpoint must NEVER query or write to the database');
    }
  } as unknown as DatabasePool;

  const engine = new CfipreProvisioningEngine();
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/cfipre',
    createCfipreRouter({
      engine,
      getPool: () => spyPool,
      resolveCaller: req => {
        const role = String(req.headers['x-test-role'] || '');
        if (!role) return { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
        return { authenticated: true, userId: 'admin_1', role, isPlatformAdmin: role === 'super_admin' };
      }
    })
  );
  const headers = {
    'Content-Type': 'application/json',
    'x-test-role': 'super_admin'
  };

  await withServer(app, async baseUrl => {
    const endpoints: Array<{ method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> }> = [
      {
        method: 'POST',
        path: '/readiness/dry-run',
        body: { composition: { applicationId: 'app_curriculum_flow', features: ['school_administration'] } }
      },
      {
        method: 'POST',
        path: '/compositions/dry-run',
        body: { applicationId: 'app_curriculum_flow', featureSuites: ['administration'] }
      },
      {
        method: 'POST',
        path: '/dependencies/dry-run',
        body: { applicationId: 'app_curriculum_flow', features: ['school_finance'] }
      },
      {
        method: 'POST',
        path: '/migrations/plan/dry-run',
        body: { composition: { applicationId: 'app_curriculum_flow', features: ['school_instance_iam', 'school_administration'] } }
      },
      {
        method: 'POST',
        path: '/configurations/preview/dry-run',
        body: {
          tenantId: 't-alpha',
          schoolId: 's-alpha',
          composition: { applicationId: 'app_curriculum_flow', features: ['school_instance_iam', 'school_administration'] }
        }
      },
      {
        method: 'POST',
        path: '/provisioning/plan/dry-run',
        body: {
          tenantId: 't-alpha',
          schoolId: 's-alpha',
          composition: { applicationId: 'app_curriculum_flow', featureSuites: ['administration'] }
        }
      },
      { method: 'GET', path: '/readiness/suites' },
      { method: 'POST', path: '/readiness/suites/evaluate', body: { selectedSuites: ['administration', 'teaching'] } },
      { method: 'GET', path: '/shared-services/readiness' },
      { method: 'GET', path: '/coverage/migrations' },
      { method: 'GET', path: '/coverage/apis' }
    ];

    for (const ep of endpoints) {
      // Unauthenticated MUST fail with 401
      const unauthResp = await fetch(`${baseUrl}/api/v1/cfipre${ep.path}`, {
        method: ep.method,
        ...(ep.body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ep.body) } : {})
      });
      assert.equal(unauthResp.status, 401, `Expected 401 on unauthenticated ${ep.method} ${ep.path}`);

      // Authenticated MUST succeed with 200 (or 422 if readiness is strictly blocked, still read-only!)
      const resp = await fetch(`${baseUrl}/api/v1/cfipre${ep.path}`, {
        method: ep.method,
        headers,
        ...(ep.body ? { body: JSON.stringify(ep.body) } : {})
      });
      assert.ok(
        resp.status === 200 || resp.status === 422,
        `Expected 200/422 on authenticated ${ep.method} ${ep.path}, got ${resp.status}`
      );
      const json = (await resp.json()) as Record<string, unknown>;
      assert.equal(json.executionMode, 'dry_run', `Missing executionMode=dry_run on ${ep.path}`);
      assert.equal(json.sideEffects, false, `Missing sideEffects=false on ${ep.path}`);
      assert.equal(json.persisted, false, `Missing persisted=false on ${ep.path}`);
    }
  });

  assert.equal(dbQueryCount, 0, 'Dry-run endpoints MUST NOT execute any DB query or write');
  assert.equal(engine.getProvisionedResourceCount(), 0, 'Dry-run endpoints MUST NOT mutate engine state');
});

// ============================================================================
// GROUP G: F15 CAMPUS LOGISTICS PARENT + 4 CHILDREN & LEGACY ALIAS NORMALIZATION
// ============================================================================

test('Group G: F15 legacy alias resolution maps strictly to parent + exact child without activating siblings', () => {
  const comp = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['digital_library']
  });
  assert.equal(comp.valid, true, comp.errors.join('; '));
  assert.ok(comp.resolvedFeatures.includes('campus_logistics'));
  assert.deepEqual(comp.resolvedCampusLogisticsCapabilities, ['digital_library']);
  assert.ok(comp.legacyAliasResolutions.length > 0);
});

// ============================================================================
// GROUP H & I: SECRET-FREE PREVIEW & UNIFIED 5-DIMENSION READINESS CONTRACT
// ============================================================================

test('Group H & I: Readiness assessment populates all 5 explicit featureDimensions honestly', async () => {
  // Without CI evidence under strict mode: codeImplemented & internallyOperational are true, testVerified is FALSE!
  const noCi = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['school_administration'] },
    {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: [],
      sharedServiceProbes: createAllOperationalProbes()
    }
  );
  assert.equal(noCi.status, 'blocked');
  const adminDimNoCi = noCi.featureDimensions?.find(d => d.featureId === 'school_administration');
  assert.ok(adminDimNoCi);
  assert.equal(adminDimNoCi.codeImplemented, true);
  assert.equal(adminDimNoCi.internallyOperational, true);
  assert.equal(adminDimNoCi.testVerified, false);
  assert.equal(adminDimNoCi.productionReady, false);

  // With verified CI evidence & healthy probes: all 5 dimensions are true!
  const withCi = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['school_administration'] },
    {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: createVerifiedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: createAllOperationalProbes()
    }
  );
  assert.equal(withCi.status, 'ready');
  const adminDimWithCi = withCi.featureDimensions?.find(d => d.featureId === 'school_administration');
  assert.ok(adminDimWithCi);
  assert.equal(adminDimWithCi.codeImplemented, true);
  assert.equal(adminDimWithCi.internallyOperational, true);
  assert.equal(adminDimWithCi.testVerified, true);
  assert.equal(adminDimWithCi.providerVerified, true);
  assert.equal(adminDimWithCi.productionReady, true);
});

// ============================================================================
// GROUP J: ALL 12 FULL END-TO-END DRY-RUN SIMULATION SCENARIOS + STRUCTURED REPORT
// ============================================================================

test('Group J: Execute all 12 End-to-End Dry-Run Simulation Scenarios and verify machine- & human-readable report', async () => {
  const verifiedEvidence = createVerifiedEvidenceBundle();
  const healthyProbes = createAllOperationalProbes();

  interface DryRunScenarioReport {
    scenarioNumber: number;
    name: string;
    expectedStatus: string;
    actualStatus: string;
    resolvedFeatureCount: number;
    migrationCount: number;
    persisted: boolean;
    sideEffects: boolean;
    passed: boolean;
  }

  const scenarios: DryRunScenarioReport[] = [];

  const runScenario = async (
    scenarioNumber: number,
    name: string,
    request: Parameters<typeof runCfipreProvisioningPlanDryRun>[0]['request'],
    options: Parameters<typeof runCfipreProvisioningPlanDryRun>[0]['options'],
    check: (plan: Awaited<ReturnType<typeof runCfipreProvisioningPlanDryRun>>) => boolean,
    expectedStatus: string
  ) => {
    const plan = await runCfipreProvisioningPlanDryRun({
      tenantId: `tenant-sim-${scenarioNumber}`,
      schoolId: `school-sim-${scenarioNumber}`,
      applicationInstanceId: `inst-sim-${scenarioNumber}`,
      region: 'europe-west1',
      projectId: 'curriculum-server-dry-run',
      request,
      options
    });
    scenarios.push({
      scenarioNumber,
      name,
      expectedStatus,
      actualStatus: plan.status,
      resolvedFeatureCount: plan.readiness.composition.resolvedFeatures.length,
      migrationCount: plan.migrationPlan.orderedMigrations.length,
      persisted: plan.persisted,
      sideEffects: plan.sideEffects,
      passed: check(plan) && !plan.persisted && !plan.sideEffects
    });
  };

  const healthyOpts = {
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: verifiedEvidence,
    commitSha: TEST_COMMIT_SHA,
    sharedServiceProbes: healthyProbes
  };

  // 1. Minimal Foundation F0 + F1 School Administration
  await runScenario(
    1,
    'Minimal Foundation F0 + F1 School Administration',
    { applicationId: 'app_curriculum_flow', features: ['school_administration'] },
    healthyOpts,
    p =>
      p.status === 'ready' &&
      p.readiness.composition.resolvedFeatures.includes('school_instance_iam') &&
      !p.migrationPlan.orderedMigrations.includes(75),
    'ready'
  );

  // 2. Administration Suite + Optional F3 HR (cf_hr)
  await runScenario(
    2,
    'Administration Suite + Optional F3 HR (cf_hr)',
    { applicationId: 'app_curriculum_flow', featureSuites: ['administration'], features: ['cf_hr'] },
    healthyOpts,
    p => p.status === 'ready' && p.readiness.composition.resolvedFeatures.includes('cf_hr'),
    'ready'
  );

  // 3. Teaching Suite (F5 + F6 + F9)
  await runScenario(
    3,
    'Teaching Suite (F5 + F6 + F9)',
    { applicationId: 'app_curriculum_flow', featureSuites: ['teaching'] },
    healthyOpts,
    p =>
      p.status === 'ready' &&
      p.readiness.composition.resolvedFeatures.includes('curriculum_intelligence') &&
      p.readiness.composition.resolvedFeatures.includes('lesson_planning_delivery') &&
      p.readiness.composition.resolvedFeatures.includes('adaptive_learning_remedial'),
    'ready'
  );

  // 4. Assessment Suite + Optional F8 Secure CBT
  await runScenario(
    4,
    'Assessment Suite + Optional F8 Secure CBT',
    { applicationId: 'app_curriculum_flow', featureSuites: ['assessment'], features: ['secure_cbt'] },
    healthyOpts,
    p => p.status === 'ready' && p.readiness.composition.resolvedFeatures.includes('secure_cbt'),
    'ready'
  );

  // 5. Accounts & Billing Suite (F11 School Finance)
  await runScenario(
    5,
    'Accounts & Billing Suite (F11 School Finance)',
    { applicationId: 'app_curriculum_flow', featureSuites: ['accounts_billing'] },
    healthyOpts,
    p => p.status === 'ready' && p.readiness.composition.resolvedFeatures.includes('school_finance'),
    'ready'
  );

  // 6. Logistics Suite — F15 Digital Library Child Only
  await runScenario(
    6,
    'Logistics Suite — F15 Digital Library Child Only',
    {
      applicationId: 'app_curriculum_flow',
      featureSuites: ['logistics_support'],
      campusLogisticsCapabilities: ['digital_library']
    },
    healthyOpts,
    p =>
      p.status === 'ready' &&
      p.readiness.composition.resolvedCampusLogisticsCapabilities.length === 1 &&
      p.readiness.composition.resolvedCampusLogisticsCapabilities[0] === 'digital_library',
    'ready'
  );

  // 7. Logistics Suite — F15 Boarding + Transport (Zero Storage Coupling)
  await runScenario(
    7,
    'Logistics Suite — F15 Boarding + Transport (No Storage Coupling)',
    {
      applicationId: 'app_curriculum_flow',
      featureSuites: ['logistics_support'],
      campusLogisticsCapabilities: ['boarding_hostel', 'school_transport']
    },
    healthyOpts,
    p =>
      p.status === 'ready' &&
      p.readiness.composition.resolvedCampusLogisticsCapabilities.includes('boarding_hostel') &&
      p.readiness.composition.resolvedCampusLogisticsCapabilities.includes('school_transport') &&
      !p.readiness.composition.requiredSharedServices.includes('central_storage'),
    'ready'
  );

  // 8. Logistics Suite — Deferred Vehicle Tracking Blocked
  await runScenario(
    8,
    'Logistics Suite — Deferred Vehicle Tracking Blocked',
    {
      applicationId: 'app_curriculum_flow',
      featureSuites: ['logistics_support'],
      campusLogisticsCapabilities: ['school_transport', 'central_vehicle_tracking_integration']
    },
    healthyOpts,
    p =>
      (p.status === 'partial_subset_ready' || p.status === 'blocked') &&
      p.blockers.length > 0,
    'partial_subset_ready|blocked'
  );

  // 9. All 5 Suites + Full F0–F15 Enterprise (16 Features)
  await runScenario(
    9,
    'All 5 Suites + Full F0–F15 Enterprise (16 Canonical Features)',
    {
      applicationId: 'app_curriculum_flow',
      featureSuites: ['administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support'],
      features: ['cf_hr', 'secure_cbt', 'parent_guardian_engagement', 'school_communications'],
      campusLogisticsCapabilities: ['digital_library', 'boarding_hostel', 'school_transport']
    },
    healthyOpts,
    p =>
      p.status === 'ready' &&
      p.readiness.composition.resolvedFeatures.length === 16,
    'ready'
  );

  // 10. Parent Engagement + School Communications (F12 + F13)
  await runScenario(
    10,
    'Parent Engagement & School Communications (F12 + F13)',
    {
      applicationId: 'app_curriculum_flow',
      features: ['parent_guardian_engagement', 'school_communications']
    },
    healthyOpts,
    p =>
      p.status === 'ready' &&
      p.readiness.composition.resolvedFeatures.includes('parent_guardian_engagement') &&
      p.readiness.composition.resolvedFeatures.includes('school_communications'),
    'ready'
  );

  // 11. Blocked Scenario: Missing CI Evidence & Unavailable Shared Service
  await runScenario(
    11,
    'Blocked Scenario: Missing CI Acceptance Evidence & Unavailable Curriculum Service',
    { applicationId: 'app_curriculum_flow', featureSuites: ['teaching'] },
    {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: [],
      unavailableSharedServices: ['central_curriculum']
    },
    p =>
      p.status === 'blocked' &&
      p.blockers.some(b => b.code === 'MISSING_ACCEPTANCE_EVIDENCE'),
    'blocked'
  );

  // 12. Cross-Tenant & SCME Secret Isolation Dry-Run
  await runScenario(
    12,
    'Cross-Tenant & SCME Secret Isolation Dry-Run',
    {
      applicationId: 'app_curriculum_flow',
      featureSuites: ['administration', 'accounts_billing'],
      features: ['school_communications']
    },
    healthyOpts,
    p =>
      p.status === 'ready' &&
      p.configurationPreview.secretManagerReferences.every(ref => ref.startsWith('projects/')) &&
      !p.migrationPlan.orderedMigrations.includes(75) &&
      !p.migrationPlan.orderedMigrations.includes(78) &&
      !p.migrationPlan.orderedMigrations.includes(80),
    'ready'
  );

  assert.equal(scenarios.length, 12);
  for (const s of scenarios) {
    assert.equal(s.passed, true, `Dry-run scenario #${s.scenarioNumber} (${s.name}) failed: got ${s.actualStatus}`);
    assert.equal(s.persisted, false);
    assert.equal(s.sideEffects, false);
  }

  // Verify structured machine-readable JSON + human-readable report
  const machineReport = JSON.stringify({ totalScenarios: scenarios.length, scenarios }, null, 2);
  const humanReport = scenarios
    .map(
      s =>
        `#${String(s.scenarioNumber).padStart(2, '0')} [${s.passed ? 'PASS' : 'FAIL'}] ${s.name} -> ${s.actualStatus} (features=${s.resolvedFeatureCount}, migrations=${s.migrationCount})`
    )
    .join('\n');
  assert.ok(machineReport.includes('"totalScenarios": 12'));
  assert.equal(humanReport.split('\n').length, 12);
});
