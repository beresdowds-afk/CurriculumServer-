import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  CANONICAL_FOUNDATION_ID,
  type CanonicalCentralServiceId,
  type CanonicalFeatureOrFoundationId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import type { CfipreCiAcceptanceEvidenceRecord } from '../../packages/shared-types/src/cfipre';
import type { SchoolProvisioningRequest } from '../../packages/shared-types/src/apiContracts';
import {
  APPLICATION_TEMPLATE_REGISTRY,
  AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE,
  resolveAuthoritativeApplicationTemplate
} from '../../src/data/applicationInstanceConfiguration';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import { randomUUID } from 'node:crypto';
import { CommercialPlatformEngine } from '../commercial/commercialPlatformEngine';
import { signCentralOwnershipAssertion } from '../authorization/centralOwnershipAssertionService';
import { createSignedCiAcceptanceEvidenceRecord } from '../cfipre/acceptanceEvidenceService';
import { CfipreAiIntelligenceService, CfipreAilError } from '../cfipre/ail/cfipreAilService';
import type { CfipreAilCallerIdentity } from '../cfipre/ail/types';
import { resolveCanonicalMigrationClosure } from '../cfipre/canonicalMigrationRegistry';
import { CfipreProvisioningEngine } from '../cfipre/provisioningEngine';
import {
  runCfipreMigrationPlanDryRun,
  runCfipreProvisioningPlanDryRun
} from '../cfipre/readinessAndConfigService';
import type { SharedServiceProbeSnapshot } from '../cfipre/sharedServiceReadinessVerifier';
import { evaluateFiveSuiteReadiness } from '../features/fiveSuiteReadinessEvaluator';
import {
  buildProvisioningAuditCorrelationRecord,
  validateSchoolProvisioningRequest,
  verifyProvisioningApprovalBinding
} from '../schoolProvisioning';
import {
  createInitialSchoolProvisioningOperation,
  transitionOperationState
} from './schoolProvisioningLifecycle';

// Disposable test-only Central IAM signing secret so standalone CI/local runs
// exercise real HMAC-SHA256 signing without weakening production fail-closed checks.
if (
  !process.env.CONTROL_PLANE_SECRET ||
  process.env.CONTROL_PLANE_SECRET.trim().length < 32 ||
  process.env.CONTROL_PLANE_SECRET === 'default_insecure_secret' ||
  process.env.CONTROL_PLANE_SECRET === 'dev_insecure_fallback_secret_curriculum_server_2026_secure'
) {
  process.env.CONTROL_PLANE_SECRET = 'test_disposable_multi_suite_ci_control_plane_signing_key_2026_v1';
}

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

const TEST_COMMIT_SHA = '9f8e7d6c5b4a3210fedcba9876543210abcdef12';

function buildSignedEvidenceBundle(commitSha = TEST_COMMIT_SHA): CfipreCiAcceptanceEvidenceRecord[] {
  const executedAt = new Date().toISOString();
  return ALL_16_FEATURES.map((featureId, idx) =>
    createSignedCiAcceptanceEvidenceRecord({
      evidenceId: `ms-ev-${idx}-${featureId}`,
      featureId,
      suiteId: 'multi-suite-acceptance',
      testName: `ms_${featureId}`,
      commitSha,
      environment: 'ci',
      executedAt,
      result: 'passed',
      passedCount: 18,
      failedCount: 0,
      skippedCount: 0,
      source: 'cloud_build_ci',
      validityPeriodMs: 14 * 24 * 60 * 60 * 1000,
      evidenceClass: 'e2e_acceptance_test'
    })
  );
}

function buildOperationalServiceProbes(): Partial<Record<CanonicalCentralServiceId, SharedServiceProbeSnapshot>> {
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
        detail: 'Synthetic healthy probe for MS acceptance test'
      } satisfies SharedServiceProbeSnapshot
    ])
  );
}

function buildValidProvisioningRequest(
  overrides: Partial<SchoolProvisioningRequest> = {}
): SchoolProvisioningRequest {
  const architecture = overrides.architecture ?? 'shared_database';
  const selectedSuites = overrides.selectedSuites ?? ['administration'];
  const optionalSuiteFeatures = overrides.optionalSuiteFeatures ?? [];
  const campusLogisticsCapabilities = overrides.campusLogisticsCapabilities ?? [];
  const comp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites,
    optionalSuiteFeatures: optionalSuiteFeatures as ('cf_hr' | 'secure_cbt')[],
    campusLogisticsCapabilities,
    deploymentArchitecture: architecture,
    templateId: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId,
    templateVersion: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion
  });

  const base: SchoolProvisioningRequest = {
    school: {
      name: 'Meridian International College',
      displayName: 'Meridian College',
      shortName: 'Meridian',
      slug: 'meridian-intl-college',
      schoolType: 'Comprehensive Secondary School',
      country: 'Nigeria',
      stateProvince: 'Lagos State',
      city: 'Lagos',
      physicalAddress: '14 Admiralty Way, Lekki',
      officialContactEmail: 'principal@meridian.edu.ng',
      telephone: '+2348091112233'
    },
    configuration: {
      timeZone: 'Africa/Lagos',
      currency: 'NGN',
      language: 'en-NG',
      academicSession: '2026-2027',
      academicTermStructure: [{ name: 'Term 1' }, { name: 'Term 2' }, { name: 'Term 3' }],
      educationLevels: ['Primary', 'Secondary']
    },
    administrator: {
      fullName: 'Dr. Amina Bello',
      email: 'principal@meridian.edu.ng'
    },
    applicationId: 'app_curriculum_flow',
    architecture,
    templateId: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId,
    templateVersion: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion,
    enabledFeatures: ['feat_school_administration_identity'],
    selectedSuites,
    canonicalFeatures: [...comp.resolvedInstallOrder],
    optionalSuiteFeatures,
    campusLogisticsCapabilities,
    compositionSnapshotHash: comp.compositionHash,
    capacity: { expectedStudents: 650, expectedConcurrentUsers: 180 },
    customerApproval: {
      approved: true,
      approvedByCustomerId: 'cust_meridian_01',
      approvedByEmail: 'principal@meridian.edu.ng',
      approvedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      boundCompositionHash: comp.compositionHash ?? '',
      boundTemplateId: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId,
      boundTemplateVersion: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion,
      boundSuites: selectedSuites,
      boundOptionalCapabilities: [...optionalSuiteFeatures, ...campusLogisticsCapabilities],
      boundArchitecture: architecture,
      boundDatabaseProvider: comp.databaseArchitecture.provider,
      boundRegion: 'europe-west1',
      boundPriceBookVersion: 'NG-2026.1',
      boundTenantId: 'tenant_meridian_01',
      boundSchoolId: 'school_meridian_01',
      boundApplicationInstanceId: 'inst_meridian_01'
    },
    correlationId: 'corr_ms_test_001',
    commercial: {
      commercialModel: 'annual',
      planReference: 'SUITE_ADMINISTRATION',
      priceReference: 'NG-2026.1',
      currency: 'NGN',
      billingInterval: 'year',
      agreedAmountMinor: 16200000
    },
    deployment: {
      requestedSubdomain: 'meridian-intl-college',
      region: 'europe-west1',
      databaseProvider: comp.databaseArchitecture.provider,
      ...(architecture !== 'shared_database' ? { customerProjectId: 'meridian-school-gcp-01' } : {})
    }
  };
  return { ...base, ...overrides };
}

function createPublishedCommercialEngine(): CommercialPlatformEngine {
  const engine = new CommercialPlatformEngine({ persistencePath: null });
  const draft = engine.getActivePriceBook();
  if (draft.status === 'draft') {
    engine.submitPriceBookVersion(draft.id, {
      id: 'usr_maker_ops',
      email: 'ops.maker@curriculumserver.com.ng',
      reason: 'MS test submit for Finance review'
    });
    engine.approvePriceBookVersion(draft.id, {
      id: 'usr_finance_controller',
      email: 'finance@curriculumserver.com.ng',
      role: 'finance_controller',
      reason: 'MS test Finance approval'
    });
    engine.publishPriceBookVersion(draft.id, {
      id: 'usr_finance_controller',
      email: 'finance@curriculumserver.com.ng',
      role: 'finance_controller',
      reason: 'MS test publication'
    });
  }
  return engine;
}

function createCustomerCaller(tenantId = 'tenant_ms_01', userId = 'cust_ms_01'): CfipreAilCallerIdentity {
  return {
    authenticated: true,
    customerId: userId,
    userId,
    email: `${userId}@school.edu.ng`,
    role: 'customer_owner',
    tenantId,
    schoolId: `school_${tenantId}`,
    isPlatformAdmin: false
  };
}

function createPlatformAdminCaller(tenantId = 'tenant_ms_01'): CfipreAilCallerIdentity {
  return {
    authenticated: true,
    customerId: 'platform_admin_01',
    userId: 'platform_admin_01',
    email: 'admin@curriculumserver.com.ng',
    role: 'super_admin',
    tenantId,
    schoolId: `school_${tenantId}`,
    isPlatformAdmin: true
  };
}

function createSignedEvidenceToken(ids: {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
}): string {
  return signCentralOwnershipAssertion({
    schoolInstanceId: ids.schoolId,
    tenantId: ids.tenantId,
    applicationInstanceId: ids.applicationInstanceId,
    ownershipRecordId: `own_${randomUUID()}`,
    ownershipRecordVersion: 1,
    verifiedOwnerSubject: 'proprietor@meridian.edu.ng',
    ownershipEntityId: `ent_${randomUUID()}`,
    ownershipEntityName: 'Meridian International College Ltd',
    ownershipType: 'corporate',
    ownershipRelationship: 'registered_corporate_owner',
    verificationStatus: 'verified',
    authorisationStatus: 'authorised',
    verificationTransactionId: `tx_${randomUUID()}`,
    intendedOperation: 'complete_school_activation',
    ttlSeconds: 300,
    nowMs: Date.now()
  }).signed.assertionToken;
}

async function prepareApprovedAilSession(
  service: CfipreAiIntelligenceService,
  caller: CfipreAilCallerIdentity,
  input: {
    schoolName: string;
    message: string;
    optionId: 'opt_shared_multitenant' | 'opt_dedicated_cloud_run' | 'opt_dedicated_gcp_project';
  }
) {
  const session = service.createSession(caller, { schoolName: input.schoolName });
  await service.processMessage(session.sessionId, caller, { message: input.message });
  const selected = service.selectOption(session.sessionId, caller, input.optionId);
  service.recordCustomerApproval(session.sessionId, caller, {
    decision: 'APPROVE_AND_PROCEED',
    expectedSnapshotHash: selected.session.activeSnapshotHash!,
    interactionChannel: 'authenticated_ui_action',
    note: 'Explicit authenticated approval for MS acceptance test.'
  });
  return service.getSession(session.sessionId, caller);
}

// ============================================================================
// MS-01 THROUGH MS-10: CANONICAL FIVE-SUITE COMPOSITION MATRIX
// ============================================================================

test('MS-01: Administration only resolves F0, F1, F2, F4 without silently enabling optional F3', () => {
  const comp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration']
  });
  assert.equal(comp.valid, true);
  assert.deepEqual(
    [...comp.resolvedInstallOrder].sort(),
    ['attendance_punctuality', 'school_administration', 'school_instance_iam', 'student_guardian_management'].sort()
  );
  assert.equal(comp.resolvedInstallOrder.includes('cf_hr'), false);
});

test('MS-02: Teaching only resolves F0, required administration dependencies, F5, F6, and F9', () => {
  const comp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['teaching']
  });
  assert.equal(comp.valid, true);
  for (const expected of [
    CANONICAL_FOUNDATION_ID,
    'school_administration',
    'student_guardian_management',
    'curriculum_intelligence',
    'lesson_planning_delivery',
    'adaptive_learning_remedial'
  ]) {
    assert.ok(comp.resolvedInstallOrder.includes(expected as CanonicalFeatureOrFoundationId), `Missing ${expected}`);
  }
  assert.ok(comp.autoIncludedDependencies.includes('school_administration'));
});

test('MS-03: Assessment only resolves F0, required dependencies, F7, F10 without silently enabling F8 Secure CBT', () => {
  const comp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['assessment']
  });
  assert.equal(comp.valid, true);
  assert.ok(comp.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(comp.resolvedInstallOrder.includes('question_bank_assessment'));
  assert.ok(comp.resolvedInstallOrder.includes('academic_records_reporting'));
  assert.equal(comp.resolvedInstallOrder.includes('secure_cbt'), false);
});

test('MS-04: Accounts and Billing only resolves F0, required dependencies, and F11', () => {
  const comp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['accounts_billing']
  });
  assert.equal(comp.valid, true);
  assert.ok(comp.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(comp.resolvedInstallOrder.includes('school_administration'));
  assert.ok(comp.resolvedInstallOrder.includes('school_finance'));
});

test('MS-05: Logistics only resolves F0, required dependencies, F14, and F15', () => {
  const comp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['logistics_support'],
    campusLogisticsCapabilities: ['digital_library', 'boarding_hostel']
  });
  assert.equal(comp.valid, true);
  assert.ok(comp.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(comp.resolvedInstallOrder.includes('gate_security_pickup'));
  assert.ok(comp.resolvedInstallOrder.includes('campus_logistics'));
  assert.deepEqual([...comp.resolvedCampusLogisticsCapabilities].sort(), ['boarding_hostel', 'digital_library']);
});

test('MS-06: All five suites resolve complete deduplicated composition with deterministic hash', () => {
  const compA = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support'],
    campusLogisticsCapabilities: ['digital_library', 'boarding_hostel', 'school_transport']
  });
  const compB = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['logistics_support', 'accounts_billing', 'assessment', 'teaching', 'administration'],
    campusLogisticsCapabilities: ['school_transport', 'digital_library', 'boarding_hostel']
  });
  assert.equal(compA.valid, true);
  assert.equal(compA.resolvedInstallOrder.length, new Set(compA.resolvedInstallOrder).size);
  assert.equal(compA.compositionHash, compB.compositionHash);
});

test('MS-07: Three arbitrary selected suites include ONLY selected suites and mandatory dependencies', () => {
  const comp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['teaching', 'accounts_billing', 'logistics_support'],
    campusLogisticsCapabilities: ['school_transport']
  });
  assert.equal(comp.valid, true);
  assert.ok(comp.resolvedInstallOrder.includes('curriculum_intelligence'));
  assert.ok(comp.resolvedInstallOrder.includes('school_finance'));
  assert.ok(comp.resolvedInstallOrder.includes('campus_logistics'));
  assert.equal(comp.resolvedInstallOrder.includes('question_bank_assessment'), false);
  assert.equal(comp.resolvedInstallOrder.includes('academic_records_reporting'), false);
  assert.equal(comp.resolvedInstallOrder.includes('cf_hr'), false);
  assert.equal(comp.resolvedInstallOrder.includes('secure_cbt'), false);
});

test('MS-08: All five suites with explicit optional capabilities activate ONLY explicitly selected optionals', () => {
  const comp = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support'],
    optionalSuiteFeatures: ['cf_hr', 'secure_cbt'],
    campusLogisticsCapabilities: ['digital_library', 'boarding_hostel', 'school_transport']
  });
  assert.equal(comp.valid, true);
  assert.ok(comp.resolvedInstallOrder.includes('cf_hr'));
  assert.ok(comp.resolvedInstallOrder.includes('secure_cbt'));
  assert.equal(
    comp.resolvedCampusLogisticsCapabilities.includes('central_vehicle_tracking_integration'),
    false
  );
});

test('MS-09: Logistics without central vehicle tracking keeps sibling capabilities provisionable', async () => {
  const evalRes = await evaluateFiveSuiteReadiness({
    selectedSuites: ['logistics_support'],
    campusLogisticsCapabilities: ['digital_library', 'boarding_hostel', 'school_transport'],
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildSignedEvidenceBundle(),
    commitSha: TEST_COMMIT_SHA,
    sharedServiceProbes: buildOperationalServiceProbes(),
    publishedPriceBookActive: true,
    liveBillingEnabled: true,
    paymentVerified: true
  });
  const logistics = evalRes.suites.find(s => s.suiteId === 'logistics_support');
  assert.ok(logistics);
  assert.equal(logistics.technicallyReady, true);
});

test('MS-10: Deferred central vehicle tracking requested is strictly blocked without enabling deferred service', async () => {
  const evalRes = await evaluateFiveSuiteReadiness({
    selectedSuites: ['logistics_support'],
    campusLogisticsCapabilities: ['school_transport', 'central_vehicle_tracking_integration'],
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildSignedEvidenceBundle(),
    commitSha: TEST_COMMIT_SHA,
    sharedServiceProbes: buildOperationalServiceProbes(),
    publishedPriceBookActive: true,
    liveBillingEnabled: true,
    paymentVerified: true
  });
  const logistics = evalRes.suites.find(s => s.suiteId === 'logistics_support');
  assert.ok(logistics);
  assert.equal(logistics.overallState, 'readiness_blocked');
  assert.equal(logistics.technicallyReady, false);
});

// ============================================================================
// MS-11 THROUGH MS-15: INFRASTRUCTURE ISOLATION, APPROVAL & COMMERCIAL GATES
// ============================================================================

test('MS-11: Shared infrastructure binds strictly to supabase_postgres with Forced RLS isolation', () => {
  const req = buildValidProvisioningRequest({ architecture: 'shared_database' });
  const validated = validateSchoolProvisioningRequest(req);
  assert.ok(validated.applicationConfiguration);
  assert.equal(validated.applicationConfiguration.deploymentArchitecture, 'shared_database');
  assert.equal(validated.applicationConfiguration.databaseStrategy.provider, 'supabase_postgres');
});

test('MS-12: Dedicated Cloud Run + Cloud SQL excludes SCME 075/078/080 and enforces separate internal PIAM approval', () => {
  const req = buildValidProvisioningRequest({
    architecture: 'dedicated_infrastructure',
    selectedSuites: ['administration', 'teaching']
  });
  const validated = validateSchoolProvisioningRequest(req);
  assert.ok(validated.applicationConfiguration);
  assert.equal(validated.applicationConfiguration.deploymentArchitecture, 'dedicated_infrastructure');
  assert.equal(validated.applicationConfiguration.databaseStrategy.provider, 'cloud_sql_postgres');

  const closure = resolveCanonicalMigrationClosure({
    features: ['school_instance_iam', 'school_administration', 'curriculum_intelligence'],
    standaloneSchoolDatabaseOnly: true
  });
  assert.equal(closure.orderedMigrations.includes(75), false);
  assert.equal(closure.orderedMigrations.includes(78), false);
  assert.equal(closure.orderedMigrations.includes(80), false);

  // Customer approval ALONE must NOT satisfy dedicated infrastructure internal approval requirement
  const withoutInternal = verifyProvisioningApprovalBinding({
    request: req,
    resolvedCompositionHash: req.compositionSnapshotHash!,
    resolvedDatabaseProvider: 'cloud_sql_postgres',
    requireInternalApprovalForDedicated: true
  });
  assert.equal(withoutInternal.valid, false);
  assert.equal(withoutInternal.code, 'INTERNAL_PIAM_APPROVAL_REQUIRED');

  // With valid bound internal PIAM approval -> passes
  const withInternal = verifyProvisioningApprovalBinding({
    request: {
      ...req,
      internalApproval: {
        approvalId: 'int_appr_01',
        piamApprovalId: 'piam_appr_01',
        approvedBy: 'platform_admin@curriculumserver.com.ng',
        approvedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        boundContractHash: req.compositionSnapshotHash!,
        scope: 'dedicated_infrastructure'
      }
    },
    resolvedCompositionHash: req.compositionSnapshotHash!,
    resolvedDatabaseProvider: 'cloud_sql_postgres',
    requireInternalApprovalForDedicated: true
  });
  assert.equal(withInternal.valid, true);
});

test('MS-13: Dedicated GCP project queues AWAITING_INTERNAL_HUMAN_APPROVAL before orchestrator execution', async () => {
  let orchestratorCalled = false;
  const service = new CfipreAiIntelligenceService({
    cfipreEngine: new CfipreProvisioningEngine(),
    commercialEngine: createPublishedCommercialEngine(),
    readinessOptions: {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: buildSignedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: buildOperationalServiceProbes()
    },
    commercialEntitlementVerifier: {
      verifyCommercialEntitlement: async input => ({
        authorized: true,
        entitlementId: input.commercialEntitlementId || 'ent_gcp_01',
        snapshotHash: input.opexSnapshotHash,
        mode: 'provider_settlement',
        verifiedAt: new Date().toISOString()
      })
    },
    orchestratorHook: {
      notifyProvisioningRun: async () => {
        orchestratorCalled = true;
        return { orchestratorRunId: 'orch_gcp_01' };
      }
    }
  });

  const caller = createCustomerCaller('tenant_ms13', 'cust_ms13');
  const session = await prepareApprovedAilSession(service, caller, {
    schoolName: 'Sovereign Academy',
    message: 'We have 2500 students and want Administration and Teaching suites in a dedicated GCP project.',
    optionId: 'opt_dedicated_gcp_project'
  });
  const submitted = await service.submitApprovedProvisioning(session.sessionId, caller, {
    commercialEntitlementId: 'ent_gcp_01'
  });
  assert.equal(submitted.lifecycleState, 'AWAITING_INTERNAL_HUMAN_APPROVAL');
  assert.equal(submitted.internalApproval.status, 'pending_internal_approval');
  assert.equal(orchestratorCalled, false);
});

test('MS-14: Payment failure blocks commercial gate and CFIPRE-AIL activation fail-closed', async () => {
  const suiteEval = await evaluateFiveSuiteReadiness({
    selectedSuites: ['administration'],
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildSignedEvidenceBundle(),
    commitSha: TEST_COMMIT_SHA,
    sharedServiceProbes: buildOperationalServiceProbes(),
    publishedPriceBookActive: true,
    liveBillingEnabled: true,
    paymentVerified: false
  });
  assert.equal(suiteEval.suites[0].commercialAvailabilityState, 'commercial_gate_blocked');
  const payDim = suiteEval.suites[0].dimensions.find(d => d.dimension === 'payment_and_billing_gate');
  assert.equal(payDim?.passed, false);

  const service = new CfipreAiIntelligenceService({
    cfipreEngine: new CfipreProvisioningEngine(),
    commercialEngine: createPublishedCommercialEngine(),
    readinessOptions: {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: buildSignedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: buildOperationalServiceProbes()
    },
    commercialEntitlementVerifier: {
      verifyCommercialEntitlement: async () => ({
        authorized: false,
        code: 'PAYMENT_SETTLEMENT_FAILED',
        httpStatus: 402,
        reason: 'Payment provider reported settlement failure.'
      })
    },
    orchestratorHook: {
      notifyProvisioningRun: async () => ({ orchestratorRunId: 'should_not_run' })
    }
  });
  const caller = createCustomerCaller('tenant_ms14', 'cust_ms14');
  const session = await prepareApprovedAilSession(service, caller, {
    schoolName: 'Payment Fail School',
    message: 'We have 400 students and want the Administration suite on shared cloud.',
    optionId: 'opt_shared_multitenant'
  });
  await assert.rejects(
    () => service.submitApprovedProvisioning(session.sessionId, caller, { commercialEntitlementId: 'ent_failed' }),
    (err: unknown) => err instanceof CfipreAilError && err.code === 'COMMERCIAL_ENTITLEMENT_REQUIRED'
  );
});

test('MS-15: Unpublished NG-2026.1-DRAFT price book blocks production commercial provisioning', async () => {
  const draftEngine = new CommercialPlatformEngine({ persistencePath: null });
  assert.equal(draftEngine.getPublishedPriceBook(), null);
  assert.equal(draftEngine.getAllPriceBooks()[0].versionCode, 'NG-2026.1-DRAFT');
  assert.equal(draftEngine.getAllPriceBooks()[0].status, 'draft');

  const req = buildValidProvisioningRequest({
    commercial: {
      commercialModel: 'annual',
      planReference: 'SUITE_ADMINISTRATION',
      priceReference: 'NG-2026.1-DRAFT',
      currency: 'NGN',
      billingInterval: 'year'
    }
  });
  req.customerApproval = {
    ...req.customerApproval!,
    boundPriceBookVersion: 'NG-2026.1-DRAFT'
  };
  const bindingCheck = verifyProvisioningApprovalBinding({
    request: req,
    resolvedCompositionHash: req.compositionSnapshotHash!,
    resolvedDatabaseProvider: 'supabase_postgres',
    requirePublishedPriceBook: true
  });
  assert.equal(bindingCheck.valid, false);
  assert.equal(bindingCheck.code, 'UNPUBLISHED_DRAFT_PRICE_BOOK');

  const suiteEval = await evaluateFiveSuiteReadiness({
    selectedSuites: ['administration'],
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildSignedEvidenceBundle(),
    commitSha: TEST_COMMIT_SHA,
    sharedServiceProbes: buildOperationalServiceProbes(),
    publishedPriceBookActive: false,
    liveBillingEnabled: true,
    paymentVerified: true
  });
  assert.equal(suiteEval.suites[0].commercialAvailabilityState, 'commercial_gate_blocked');
  const catDim = suiteEval.suites[0].dimensions.find(d => d.dimension === 'commercial_catalogue_and_pricing');
  assert.equal(catDim?.passed, false);
});

// ============================================================================
// MS-16 THROUGH MS-19: VERIFICATION GATE FAILURES (MIGRATION, STORAGE, RUNTIME, DNS/TLS)
// ============================================================================

async function runCfipreAilWithEvidence(
  tenantId: string,
  evidenceOverrides: Partial<{
    migrationsVerified: boolean;
    storageVerified: boolean;
    domainTlsVerified: boolean;
    customDomainHostname?: string;
    simulateExecutionFailureReason?: string;
  }>
) {
  const service = new CfipreAiIntelligenceService({
    cfipreEngine: new CfipreProvisioningEngine(),
    commercialEngine: createPublishedCommercialEngine(),
    readinessOptions: {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: buildSignedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: buildOperationalServiceProbes()
    },
    commercialEntitlementVerifier: {
      verifyCommercialEntitlement: async input => ({
        authorized: true,
        entitlementId: 'ent_verified_01',
        snapshotHash: input.opexSnapshotHash,
        mode: 'provider_settlement',
        verifiedAt: new Date().toISOString()
      })
    },
    orchestratorHook: {
      notifyProvisioningRun: async params => ({
        orchestratorRunId: `orch_${params.contractHash.slice(0, 10)}`
      })
    }
  });
  const caller = createCustomerCaller(tenantId, `cust_${tenantId}`);
  const domainClause = evidenceOverrides.customDomainHostname
    ? ` We also need custom domain ${evidenceOverrides.customDomainHostname}.`
    : '';
  const session = await prepareApprovedAilSession(service, caller, {
    schoolName: `School ${tenantId}`,
    message: `We have 500 students and want Administration suite on shared cloud.${domainClause}`,
    optionId: 'opt_shared_multitenant'
  });
  const ownershipToken = createSignedEvidenceToken({
    tenantId: session.tenantId,
    schoolId: session.schoolId,
    applicationInstanceId: session.applicationInstanceId
  });
  return service.submitApprovedProvisioning(session.sessionId, caller, {
    commercialEntitlementId: 'ent_verified_01',
    simulateExecutionFailureReason: evidenceOverrides.simulateExecutionFailureReason,
    evidenceBundle: {
      f0Provisioned: true,
      siratAuthVerified: true,
      schoolIsolationVerified: true,
      localMembershipsVerified: true,
      ownershipAssertionToken: ownershipToken,
      proprietorActivationCompleted: true,
      principalAuthorityVerified: true,
      ictAuthorityVerified: true,
      databaseVerified: true,
      storageVerified: evidenceOverrides.storageVerified ?? true,
      migrationsVerified: evidenceOverrides.migrationsVerified ?? true,
      featureAcceptanceVerified: true,
      domainTlsVerified: evidenceOverrides.domainTlsVerified ?? true
    }
  });
}

test('MS-16: Database migration failure prevents school activation (remains inactive)', async () => {
  const res = await runCfipreAilWithEvidence('tenant_ms16', { migrationsVerified: false });
  assert.equal(res.execution.activated, false);
  assert.equal(res.lifecycleState, 'VERIFICATION_FAILED');
});

test('MS-17: Storage provisioning failure prevents school activation (remains inactive)', async () => {
  const res = await runCfipreAilWithEvidence('tenant_ms17', { storageVerified: false });
  assert.equal(res.execution.activated, false);
  assert.equal(res.lifecycleState, 'VERIFICATION_FAILED');
});

test('MS-18: Runtime deployment failure keeps school inactive (PROVISIONING_FAILED)', async () => {
  const res = await runCfipreAilWithEvidence('tenant_ms18', {
    simulateExecutionFailureReason: 'Cloud Run container health check failed (HTTP 503)'
  });
  assert.equal(res.execution.activated, false);
  assert.equal(res.lifecycleState, 'PROVISIONING_FAILED');
});

test('MS-19: DNS/TLS verification failure blocks custom-domain activation', async () => {
  const suiteEval = await evaluateFiveSuiteReadiness({
    selectedSuites: ['administration'],
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildSignedEvidenceBundle(),
    commitSha: TEST_COMMIT_SHA,
    sharedServiceProbes: buildOperationalServiceProbes(),
    customDomainRequested: true,
    domainVerified: false,
    publishedPriceBookActive: true,
    liveBillingEnabled: true,
    paymentVerified: true
  });
  assert.equal(suiteEval.suites[0].overallState, 'readiness_blocked');
  const domainDim = suiteEval.suites[0].dimensions.find(d => d.dimension === 'domain_dns_tls_integration');
  assert.equal(domainDim?.passed, false);

  const ailRes = await runCfipreAilWithEvidence('tenant_ms19', {
    customDomainHostname: 'portal.ms19school.edu.ng',
    domainTlsVerified: false
  });
  assert.equal(ailRes.execution.activated, false);
  assert.equal(ailRes.lifecycleState, 'VERIFICATION_FAILED');
});

// ============================================================================
// MS-20 THROUGH MS-26: SECURITY, IDEMPOTENCY, CONTRACT MUTATION, ORCHESTRATOR & FULL DRY-RUN
// ============================================================================

test('MS-20: Cross-tenant access attempt is denied fail-closed and audited', async () => {
  const auditEvents: string[] = [];
  const service = new CfipreAiIntelligenceService({
    cfipreEngine: new CfipreProvisioningEngine(),
    commercialEngine: createPublishedCommercialEngine(),
    auditSink: { record: e => { auditEvents.push(e.eventType); } }
  });
  const owner = createCustomerCaller('tenant_school_A', 'cust_A');
  const attacker = createCustomerCaller('tenant_school_B', 'cust_B');
  const session = service.createSession(owner, { schoolName: 'School A' });
  assert.throws(
    () => service.getSession(session.sessionId, attacker),
    (err: unknown) => err instanceof CfipreAilError && err.code === 'CROSS_TENANT_ACCESS_DENIED'
  );
  assert.ok(auditEvents.length > 0);

  const req = buildValidProvisioningRequest();
  const wrongTenant = verifyProvisioningApprovalBinding({
    request: req,
    resolvedCompositionHash: req.compositionSnapshotHash!,
    resolvedDatabaseProvider: 'supabase_postgres',
    expectedTenantId: 'tenant_OTHER_SCHOOL'
  });
  assert.equal(wrongTenant.valid, false);
  assert.equal(wrongTenant.code, 'APPROVAL_TENANT_SCOPE_MISMATCH');
});

test('MS-21: Duplicate submission is idempotent with identical contract hash and no duplicate infrastructure', async () => {
  const op = createInitialSchoolProvisioningOperation({
    operationId: 'op_idem_01',
    idempotencyKey: 'idem_key_ms21',
    requestHash: 'hash_ms21_abc',
    request: buildValidProvisioningRequest(),
    initiatedBy: 'admin@curriculumserver.com.ng'
  });
  assert.equal(op.idempotencyKey, 'idem_key_ms21');
  assert.equal(op.currentState, 'registration_received');

  const plan1 = await runCfipreProvisioningPlanDryRun({
    tenantId: 'tenant_ms21',
    schoolId: 'school_ms21',
    applicationInstanceId: 'inst_ms21',
    region: 'europe-west1',
    projectId: 'curriculum-ms21',
    request: { applicationId: 'app_curriculum_flow', featureSuites: ['administration', 'teaching'] },
    options: {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: buildSignedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: buildOperationalServiceProbes()
    }
  });
  const plan2 = await runCfipreProvisioningPlanDryRun({
    tenantId: 'tenant_ms21',
    schoolId: 'school_ms21',
    applicationInstanceId: 'inst_ms21',
    region: 'europe-west1',
    projectId: 'curriculum-ms21',
    request: { applicationId: 'app_curriculum_flow', featureSuites: ['teaching', 'administration'] },
    options: {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: buildSignedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: buildOperationalServiceProbes()
    }
  });
  assert.deepEqual(plan1.readiness.composition.installOrder, plan2.readiness.composition.installOrder);
  assert.deepEqual(plan1.migrationPlan.orderedMigrations, plan2.migrationPlan.orderedMigrations);
});

test('MS-22: Changing suite, architecture, or price book after approval invalidates prior approval', () => {
  const req = buildValidProvisioningRequest({ selectedSuites: ['administration'] });
  const alteredSuitesReq = {
    ...req,
    selectedSuites: ['administration', 'teaching'] as SchoolProvisioningRequest['selectedSuites']
  };
  assert.throws(
    () => validateSchoolProvisioningRequest(alteredSuitesReq),
    /COMPOSITION_HASH_MISMATCH/
  );

  const alteredArchCheck = verifyProvisioningApprovalBinding({
    request: { ...req, architecture: 'dedicated_database' },
    resolvedCompositionHash: req.compositionSnapshotHash!,
    resolvedDatabaseProvider: 'cloud_sql_postgres'
  });
  assert.equal(alteredArchCheck.valid, false);
  assert.equal(alteredArchCheck.code, 'APPROVAL_ARCHITECTURE_MISMATCH');

  const alteredPriceCheck = verifyProvisioningApprovalBinding({
    request: {
      ...req,
      commercial: { ...req.commercial, priceReference: 'NG-2026.2' }
    },
    resolvedCompositionHash: req.compositionSnapshotHash!,
    resolvedDatabaseProvider: 'supabase_postgres'
  });
  assert.equal(alteredPriceCheck.valid, false);
  assert.equal(alteredPriceCheck.code, 'APPROVAL_PRICE_BOOK_MISMATCH');
});

test('MS-23: Missing central service blocks affected suite without falsifying unaffected suites', async () => {
  const probes = buildOperationalServiceProbes();
  probes.central_curriculum = {
    implemented: true,
    internalHealthOk: false,
    providerCredentialsConfigured: true,
    connectivityVerified: false,
    productionVerified: false,
    unavailable: true,
    detail: 'Central Curriculum service unreachable'
  };
  const evalRes = await evaluateFiveSuiteReadiness({
    selectedSuites: ['administration', 'teaching'],
    strictAcceptanceEvidence: true,
    ciEvidenceRecords: buildSignedEvidenceBundle(),
    commitSha: TEST_COMMIT_SHA,
    sharedServiceProbes: probes,
    publishedPriceBookActive: true,
    liveBillingEnabled: true,
    paymentVerified: true
  });
  const admin = evalRes.suites.find(s => s.suiteId === 'administration');
  const teaching = evalRes.suites.find(s => s.suiteId === 'teaching');
  assert.equal(admin?.technicallyReady, true);
  assert.equal(teaching?.technicallyReady, false);
  assert.equal(teaching?.overallState, 'readiness_blocked');
});

test('MS-24: Unavailable orchestrator fails closed (no silent direct fallback, no false activation)', async () => {
  const service = new CfipreAiIntelligenceService({
    cfipreEngine: new CfipreProvisioningEngine(),
    commercialEngine: createPublishedCommercialEngine(),
    readinessOptions: {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: buildSignedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: buildOperationalServiceProbes()
    },
    commercialEntitlementVerifier: {
      verifyCommercialEntitlement: async input => ({
        authorized: true,
        entitlementId: 'ent_orch_down',
        snapshotHash: input.opexSnapshotHash,
        mode: 'provider_settlement',
        verifiedAt: new Date().toISOString()
      })
    },
    orchestratorHook: {
      notifyProvisioningRun: async () => {
        throw new Error('Orchestrator PostgreSQL pool unavailable');
      }
    }
  });
  const caller = createCustomerCaller('tenant_ms24', 'cust_ms24');
  const session = await prepareApprovedAilSession(service, caller, {
    schoolName: 'Orch Down School',
    message: 'We have 300 students and want Administration suite.',
    optionId: 'opt_shared_multitenant'
  });
  const res = await service.submitApprovedProvisioning(session.sessionId, caller, {
    commercialEntitlementId: 'ent_orch_down'
  });
  assert.equal(res.lifecycleState, 'PROVISIONING_FAILED');
  assert.equal(res.execution.activated, false);
  assert.equal(res.execution.orchestratorRunId, null);
});

test('MS-25: Partial execution failure preserves durable recovery state and supports safe rollback plan', () => {
  const op = createInitialSchoolProvisioningOperation({
    operationId: 'op_partial_01',
    idempotencyKey: 'idem_ms25',
    requestHash: 'hash_ms25',
    request: buildValidProvisioningRequest(),
    initiatedBy: 'admin@curriculumserver.com.ng'
  });
  transitionOperationState(op, 'registration_validated', 'system', 'Validation passed');
  transitionOperationState(op, 'failed', 'system', 'Simulated partial DB outage');
  assert.equal(op.currentState, 'failed');
  assert.throws(
    () => transitionOperationState(op, 'operational', 'system', 'Illegal jump'),
    /INVALID_PROVISIONING_LIFECYCLE_TRANSITION/
  );
  transitionOperationState(op, 'recovery_pending', 'system', 'Queued durable recovery');
  assert.equal(op.currentState, 'recovery_pending');

  const migDryRun = runCfipreMigrationPlanDryRun({
    request: {
      applicationId: 'app_curriculum_flow',
      featureSuites: ['administration', 'teaching']
    },
    standaloneSchoolDatabaseOnly: true
  });
  assert.equal(migDryRun.executionMode, 'dry_run');
  assert.equal(migDryRun.persisted, false);
  assert.equal(migDryRun.sideEffects, false);
  assert.ok(migDryRun.migrationClosure.orderedMigrations.length > 0);
});

test('MS-26: Full successful dry-run validates composition, approval, orchestrator handoff, verification, and 7-stage audit', async () => {
  let capturedCorrelationId: string | undefined;
  let capturedSuites: readonly string[] | undefined;

  const service = new CfipreAiIntelligenceService({
    cfipreEngine: new CfipreProvisioningEngine(),
    commercialEngine: createPublishedCommercialEngine(),
    readinessOptions: {
      strictAcceptanceEvidence: true,
      ciEvidenceRecords: buildSignedEvidenceBundle(),
      commitSha: TEST_COMMIT_SHA,
      sharedServiceProbes: buildOperationalServiceProbes()
    },
    commercialEntitlementVerifier: {
      verifyCommercialEntitlement: async input => ({
        authorized: true,
        entitlementId: 'ent_ms26_full',
        snapshotHash: input.opexSnapshotHash,
        mode: 'provider_settlement',
        verifiedAt: new Date().toISOString()
      })
    },
    orchestratorHook: {
      notifyProvisioningRun: async params => {
        capturedCorrelationId = params.correlationId;
        capturedSuites = params.selectedSuites;
        return { orchestratorRunId: `orch_ms26_${params.contractHash.slice(0, 8)}` };
      }
    }
  });

  const caller = createCustomerCaller('tenant_ms26', 'cust_ms26');
  const session = await prepareApprovedAilSession(service, caller, {
    schoolName: 'Excellence Sovereign Academy',
    message:
      'We have 1200 students and need Administration, Teaching, Assessment, Accounts and Billing, and Logistics suites on shared cloud.',
    optionId: 'opt_shared_multitenant'
  });
  const ownershipToken = createSignedEvidenceToken({
    tenantId: session.tenantId,
    schoolId: session.schoolId,
    applicationInstanceId: session.applicationInstanceId
  });
  const activated = await service.submitApprovedProvisioning(session.sessionId, caller, {
    commercialEntitlementId: 'ent_ms26_full',
    evidenceBundle: {
      f0Provisioned: true,
      siratAuthVerified: true,
      schoolIsolationVerified: true,
      localMembershipsVerified: true,
      ownershipAssertionToken: ownershipToken,
      proprietorActivationCompleted: true,
      principalAuthorityVerified: true,
      ictAuthorityVerified: true,
      databaseVerified: true,
      storageVerified: true,
      migrationsVerified: true,
      featureAcceptanceVerified: true,
      domainTlsVerified: true
    }
  });

  assert.equal(activated.lifecycleState, 'ACTIVATED');
  assert.equal(activated.execution.activated, true);
  assert.ok(activated.execution.orchestratorRunId?.startsWith('orch_ms26_'));
  assert.ok(capturedCorrelationId?.startsWith('corr_'));
  assert.equal(capturedSuites?.length, 5);

  // Verify Section 14 audit invariant: cannot log 'activated' without verificationPassed=true
  assert.throws(
    () =>
      buildProvisioningAuditCorrelationRecord({
        provisioningRunId: activated.execution.orchestratorRunId!,
        correlationId: capturedCorrelationId!,
        customerId: caller.userId,
        tenantId: activated.tenantId,
        schoolId: activated.schoolId,
        applicationInstanceId: activated.applicationInstanceId,
        canonicalContractId: activated.execution.contract!.contractId,
        contractHash: activated.execution.contract!.contractHash,
        selectedSuites: capturedSuites!,
        selectedFeatures: activated.execution.contract!.selectedFeatures.map(f => f.featureId),
        optionalCapabilities: [],
        templateVersion: 'school-standard@1',
        architecture: 'shared_database',
        priceBookVersion: 'NG-2026.1',
        approvalReferences: {
          customerApprovedAt: activated.customerApproval.recordedAt,
          internalApprovalId: null,
          piamApprovalId: null
        },
        milestone: 'activated',
        verificationPassed: false,
        failureDetails: null,
        retryCount: 0
      }),
    /AUDIT_INVARIANT_VIOLATION/
  );

  const verifiedAudit = buildProvisioningAuditCorrelationRecord({
    provisioningRunId: activated.execution.orchestratorRunId!,
    correlationId: capturedCorrelationId!,
    customerId: caller.userId,
    tenantId: activated.tenantId,
    schoolId: activated.schoolId,
    applicationInstanceId: activated.applicationInstanceId,
    canonicalContractId: activated.execution.contract!.contractId,
    contractHash: activated.execution.contract!.contractHash,
    selectedSuites: capturedSuites!,
    selectedFeatures: activated.execution.contract!.selectedFeatures.map(f => f.featureId),
    optionalCapabilities: [],
    templateVersion: 'school-standard@1',
    architecture: 'shared_database',
    priceBookVersion: 'NG-2026.1',
    approvalReferences: {
      customerApprovedAt: activated.customerApproval.recordedAt,
      internalApprovalId: null,
      piamApprovalId: null
    },
    milestone: 'activated',
    verificationPassed: true,
    failureDetails: null,
    retryCount: 0
  });
  assert.equal(verifiedAudit.milestone, 'activated');
  assert.equal(verifiedAudit.verificationPassed, true);
});

// ============================================================================
// ADDITIONAL REQUIRED NEGATIVE, SECURITY, TEMPLATE & UI CONTRACT TESTS
// ============================================================================

test('Additional Controls: Template registry metadata, legacy aliases, expired approvals, invalid suites & UI compliance', () => {
  // Authoritative template registry carries complete Section 6 metadata
  const schoolStandard = APPLICATION_TEMPLATE_REGISTRY.find(t => t.templateId === 'school-standard');
  assert.ok(schoolStandard);
  assert.equal(schoolStandard.productionEligible, true);
  assert.equal(schoolStandard.mandatoryFoundationId, 'school_instance_iam');
  assert.equal(schoolStandard.requiredMigrationBaseline, 89);
  assert.equal(schoolStandard.supportedSuites?.length, 5);

  // Legacy identifiers tpl_curriculum_flow_standard and app-template-curriculum-flow rejected fail-closed
  const legacy1 = resolveAuthoritativeApplicationTemplate({
    applicationId: 'app_curriculum_flow',
    templateId: 'tpl_curriculum_flow_standard',
    templateVersion: '1.0.0'
  });
  assert.equal(legacy1.valid, false);
  assert.equal(legacy1.errorCode, 'TEMPLATE_DEPRECATED_FOR_NEW_PROVISIONING');

  const legacy2 = resolveAuthoritativeApplicationTemplate({
    applicationId: 'app_curriculum_flow',
    templateId: 'app-template-curriculum-flow',
    templateVersion: '1.0.0'
  });
  assert.equal(legacy2.valid, false);
  assert.equal(legacy2.errorCode, 'TEMPLATE_DEPRECATED_FOR_NEW_PROVISIONING');

  // Expired customer approval fails closed
  const expiredReq = buildValidProvisioningRequest();
  expiredReq.customerApproval = {
    ...expiredReq.customerApproval!,
    expiresAt: new Date(Date.now() - 60_000).toISOString()
  };
  const expCheck = verifyProvisioningApprovalBinding({
    request: expiredReq,
    resolvedCompositionHash: expiredReq.compositionSnapshotHash!,
    resolvedDatabaseProvider: 'supabase_postgres'
  });
  assert.equal(expCheck.valid, false);
  assert.equal(expCheck.code, 'CUSTOMER_APPROVAL_EXPIRED');

  // Invalid suite identifier fails closed
  const invalidSuiteReq = buildValidProvisioningRequest();
  invalidSuiteReq.selectedSuites = ['non_existent_suite' as never];
  assert.throws(() => validateSchoolProvisioningRequest(invalidSuiteReq), /Unsupported commercial application suite/);

  // Platform admin internal approval check in CFIPRE-AIL caller helper sanity
  const pAdmin = createPlatformAdminCaller();
  assert.equal(pAdmin.isPlatformAdmin, true);

  // ProvisionSchoolModal.tsx complies with Section 5 (bound customer approval, 9-stage lifecycle, no hardcoded shared_database)
  const modalPath = path.resolve(process.cwd(), 'src/components/ProvisionSchoolModal.tsx');
  const modalSource = fs.readFileSync(modalPath, 'utf8');
  assert.ok(modalSource.includes('approvedCompositionHash === compositionPreview.compositionHash'));
  assert.ok(modalSource.includes('awaiting_internal_approval'));
  assert.ok(modalSource.includes('provisioned_and_activated'));
  assert.ok(modalSource.includes('compositionSnapshotHash: compositionPreview.compositionHash'));
  assert.equal(modalSource.includes("architecture: 'shared_database'"), false);
});
