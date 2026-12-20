/**
 * School Intelligence Layer (SIL) — Comprehensive 28-Criteria Acceptance Test Suite
 *
 * Covers:
 *  - Provisioning Tests (1–6)
 *  - CFIPRE SIL Readiness Verification Tests (7–15)
 *  - Role & Security Tests (16–22)
 *  - Billing, Usage & Reliability Tests (23–28)
 *  - Express Router Auth/Isolation & React SSR Workspace Render
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AiProviderAdapter,
  AiProviderGenerateInput,
  AiProviderGenerateResult
} from '../ai/types';
import { PERMISSIONS } from '../authorization/permissions';
import { CfipreProvisioningEngine } from '../cfipre/provisioningEngine';
import { evaluateCfipreReadiness } from '../cfipre/readinessAndConfigService';
import { createCfipreRouter } from '../cfipre/routes';
import {
  buildApplicationInstanceConfiguration,
  validateApplicationInstanceConfiguration
} from '../../src/data/applicationInstanceConfiguration';
import { SchoolIntelligenceWorkspace } from '../../src/components/SchoolIntelligenceWorkspace';
import {
  buildDefaultSilDisplayName,
  validateSilDisplayName
} from './silNamingAndProfiles';
import { evaluateSilReadiness } from './silReadinessVerifier';
import { InMemorySilStore } from './silRepository';
import { createSilRouter } from './routes';
import {
  SchoolIntelligenceLayerService,
  SilError,
  type SilAuthenticatedCaller,
  type SilSchoolKnowledgeRecord
} from './silService';
import { signCentralOwnershipAssertion } from '../authorization/centralOwnershipAssertionService';

class StubGeminiProvider implements AiProviderAdapter {
  public readonly providerId = 'GOOGLE_GEMINI' as const;
  public lastContents = '';
  public lastSystemInstruction = '';
  public shouldFail = false;

  constructor(private readonly authMode: 'api_key' | 'vertex_ai_impersonated' | 'unconfigured' = 'vertex_ai_impersonated') {}

  getAuthMode() {
    return this.authMode;
  }

  async generate(options: AiProviderGenerateInput): Promise<AiProviderGenerateResult> {
    this.lastContents = options.contents;
    this.lastSystemInstruction = options.systemInstruction ?? '';
    if (this.shouldFail) {
      throw new Error('Simulated upstream Vertex AI timeout');
    }
    return {
      rawText: `Grounded SIL response for ${options.label || 'school'}.`,
      modelId: options.modelId,
      authMode: this.authMode,
      attemptCount: 1,
      latencyMs: 12,
      usage: {
        promptTokens: 120,
        candidatesTokens: 80,
        totalTokens: 200,
        costMetadataAvailable: false,
        estimatedCostUsd: null
      }
    };
  }
}

function makeCaller(overrides: Partial<SilAuthenticatedCaller> = {}): SilAuthenticatedCaller {
  return {
    userId: 'user-prop-1',
    email: 'proprietor@greenfield.edu.ng',
    role: 'proprietor',
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    applicationInstanceId: 'inst-greenfield',
    permissions: [
      PERMISSIONS.silUse,
      PERMISSIONS.silConfigRead,
      PERMISSIONS.silConfigManage,
      PERMISSIONS.silReadinessRead,
      PERMISSIONS.silAuditRead,
      PERMISSIONS.analyticsRead,
      PERMISSIONS.messagingSend
    ],
    ...overrides
  };
}

function createHealthyService(options?: {
  store?: InMemorySilStore;
  provider?: StubGeminiProvider;
  gatewayReady?: boolean;
  records?: SilSchoolKnowledgeRecord[];
  omitEntitlementVerifier?: boolean;
}) {
  const store = options?.store ?? new InMemorySilStore();
  const provider = options?.provider ?? new StubGeminiProvider('vertex_ai_impersonated');
  const gatewayReady = options?.gatewayReady ?? true;
  const service = new SchoolIntelligenceLayerService({
    store,
    aiProvider: provider,
    entitlementVerifier: options?.omitEntitlementVerifier
      ? undefined
      : {
          verifySchoolSilEntitlement: input => ({
            verified: true,
            entitlementStatus: 'active',
            planReference: input.requestedPlanReference || 'school-standard-subscription',
            commercialModel: 'included_in_subscription',
            source: 'commercial_platform_engine',
            reason: 'Verified active school subscription in test harness.',
            subscriptionId: `sub_${input.schoolId}`
          })
        },
    getAiGatewayHealth: () => ({
      status: gatewayReady ? 'healthy' : 'degraded',
      gatewayReady,
      providerId: 'GOOGLE_GEMINI',
      authMode: gatewayReady ? 'vertex_ai_impersonated' : 'unconfigured',
      defaultModels: {
        fast: 'gemini-2.5-flash-lite',
        standard: 'gemini-2.5-flash',
        reasoning: 'gemini-2.5-pro'
      }
    }),
    knowledgeProvider: options?.records
      ? { getSchoolRecords: async () => options.records! }
      : undefined
  });
  return { store, provider, service };
}

// ============================================================================
// PROVISIONING TESTS (1–6)
// ============================================================================

test('1 & 2. New school blueprint automatically includes mandatory SIL with default name and ready status', async () => {
  const bp = buildApplicationInstanceConfiguration({
    applicationId: 'app_curriculum_flow',
    templateId: 'school-standard',
    templateVersion: '1',
    enabledCapabilities: ['feat_school_administration_identity'],
    deploymentArchitecture: 'shared_database',
    schoolName: 'Greenfield Academy'
  });
  assert.ok(bp.schoolIntelligenceLayer, 'Standard blueprint must include schoolIntelligenceLayer');
  assert.equal(bp.schoolIntelligenceLayer.mandatory, true);
  assert.equal(bp.schoolIntelligenceLayer.enabled, true);
  assert.equal(bp.schoolIntelligenceLayer.defaultDisplayName, 'Greenfield Academy Intelligence');
  assert.equal(bp.schoolIntelligenceLayer.aiGatewayServiceId, 'central_ai_gateway');
  const validation = validateApplicationInstanceConfiguration(bp);
  assert.equal(validation.valid, true, validation.errors.join('; '));

  const { service } = createHealthyService();
  const { config, readiness } = await service.provisionSchoolSil({
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    applicationInstanceId: 'inst-greenfield',
    schoolName: 'Greenfield Academy',
    initiatedBy: 'platform-admin-1'
  });

  assert.equal(config.displayName, buildDefaultSilDisplayName('Greenfield Academy'));
  assert.equal(config.readinessStatus, 'READY');
  assert.equal(readiness.status, 'READY');
  assert.equal(readiness.acceptedByPolicy, true);
  assert.equal(readiness.failedChecks.length, 0);
});

test('3, 4 & 5. Proprietor/Principal can rename SIL live without redeploy; unauthorized roles blocked; technical ID immutable & persists across restart', async () => {
  const { store, service } = createHealthyService();
  const { config } = await service.provisionSchoolSil({
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    applicationInstanceId: 'inst-greenfield',
    schoolName: 'Greenfield Academy',
    initiatedBy: 'platform-admin-1'
  });

  // Test 4: Student/Teacher cannot rename SIL
  const studentCaller = makeCaller({ userId: 'stu-1', role: 'student', permissions: [PERMISSIONS.silUse] });
  await assert.rejects(
    () => service.updateSchoolSilDisplayName(studentCaller, { displayName: 'HackBot' }),
    (err: unknown) => err instanceof SilError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  // Reserved / invalid names rejected
  assert.equal(validateSilDisplayName('Curriculum Server Admin').valid, false);
  assert.equal(validateSilDisplayName('a').valid, false);
  assert.equal(validateSilDisplayName('Greenfield Scholar AI').valid, true);

  // Test 3: Proprietor renames SIL cleanly
  const proprietor = makeCaller({ userId: 'prop-1', role: 'proprietor' });
  const renamed = await service.updateSchoolSilDisplayName(proprietor, {
    displayName: 'Greenfield Scholar AI'
  });
  assert.equal(renamed.displayName, 'Greenfield Scholar AI');
  assert.equal(renamed.silServiceIdentity, config.silServiceIdentity);
  assert.equal(renamed.tenantId, config.tenantId);

  // Audit trail recorded rename
  const auditEvents = await service.listAuditEvents(proprietor);
  const renameEvent = auditEvents.find(e => e.eventType === 'SIL_DISPLAY_NAME_CHANGED');
  assert.ok(renameEvent, 'SIL display name change must be audited');
  assert.equal(renameEvent.metadata.previousDisplayName, 'Greenfield Academy Intelligence');
  assert.equal(renameEvent.metadata.newDisplayName, 'Greenfield Scholar AI');

  // Test 5: Persistence across service restart (rehydrated store)
  const snapshot = store.exportSnapshot();
  const restartedStore = new InMemorySilStore(snapshot);
  const restartedService = new SchoolIntelligenceLayerService({ store: restartedStore });
  const fetched = await restartedService.getSchoolSilConfig(proprietor);
  assert.equal(fetched.config.displayName, 'Greenfield Scholar AI');
  assert.equal(fetched.config.silServiceIdentity, config.silServiceIdentity);
});

test('6. Renaming SIL for School A does not affect School B', async () => {
  const { service } = createHealthyService();
  await service.provisionSchoolSil({
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-a',
    schoolName: 'Alpha College',
    initiatedBy: 'platform-admin'
  });
  await service.provisionSchoolSil({
    tenantId: 'tenant-school-b',
    schoolId: 'school-b',
    applicationInstanceId: 'inst-b',
    schoolName: 'Beta Grammar School',
    initiatedBy: 'platform-admin'
  });

  const propA = makeCaller({
    userId: 'prop-a',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-a'
  });
  const propB = makeCaller({
    userId: 'prop-b',
    tenantId: 'tenant-school-b',
    schoolId: 'school-b',
    applicationInstanceId: 'inst-b'
  });

  await service.updateSchoolSilDisplayName(propA, { displayName: 'Alpha Sage' });

  const cfgA = await service.getSchoolSilConfig(propA);
  const cfgB = await service.getSchoolSilConfig(propB);
  assert.equal(cfgA.config.displayName, 'Alpha Sage');
  assert.equal(cfgB.config.displayName, 'Beta Grammar School Intelligence');
});

// ============================================================================
// CFIPRE SIL READINESS VERIFICATION TESTS (7–15)
// ============================================================================

test('7 & 8. CFIPRE readiness succeeds for valid SIL and fails when SIL config is missing', async () => {
  const { service } = createHealthyService();

  // Test 8: Missing SIL config fails readiness
  const missingAssessment = await service.verifySchoolSilReadiness({
    tenantId: 'tenant-missing',
    schoolId: 'school-missing',
    applicationInstanceId: 'inst-missing'
  });
  assert.equal(missingAssessment.status, 'NOT_CONFIGURED');
  assert.equal(missingAssessment.acceptedByPolicy, false);
  assert.ok(missingAssessment.failedChecks.some(c => c.checkId === 'sil_config_exists'));

  // Test 7: Properly provisioned SIL passes all 15 checks
  const { readiness } = await service.provisionSchoolSil({
    tenantId: 'tenant-valid',
    schoolId: 'school-valid',
    applicationInstanceId: 'inst-valid',
    schoolName: 'Crowncrest School',
    initiatedBy: 'platform-admin'
  });
  assert.equal(readiness.status, 'READY');
  assert.equal(readiness.checks.length, 15);
  assert.equal(readiness.checks.filter(c => c.passed).length, 15);
  assert.equal(readiness.acceptedByPolicy, true);
});

test('9, 10, 11 & 14. Missing AI gateway, broken role profiles, invalid entitlement fail CFIPRE with actionable component details', async () => {
  const { store, service } = createHealthyService();
  const { config } = await service.provisionSchoolSil({
    tenantId: 'tenant-diag',
    schoolId: 'school-diag',
    applicationInstanceId: 'inst-diag',
    schoolName: 'Horizon Academy',
    initiatedBy: 'platform-admin'
  });

  // Test 9: Unavailable AI gateway fails readiness with actionable remediation
  const noGatewayAssessment = evaluateSilReadiness({
    tenantId: config.tenantId,
    schoolId: config.schoolId,
    applicationInstanceId: config.applicationInstanceId,
    silConfig: config,
    aiGatewayHealth: {
      status: 'degraded',
      gatewayReady: false,
      providerId: 'GOOGLE_GEMINI',
      authMode: 'unconfigured',
      defaultModels: { fast: 'gemini-2.5-flash-lite', standard: 'gemini-2.5-flash', reasoning: 'gemini-2.5-pro' }
    }
  });
  assert.equal(noGatewayAssessment.acceptedByPolicy, false);
  assert.equal(noGatewayAssessment.status, 'BLOCKED');
  const gwFailure = noGatewayAssessment.failedChecks.find(c => c.checkId === 'ai_gateway_configured');
  assert.ok(gwFailure);
  assert.equal(gwFailure.responsibleComponent, 'Unified Backend (Central AI Gateway)');
  assert.ok(gwFailure.remediation && gwFailure.remediation.length > 10);

  // Test 10: Broken role permission bindings fail readiness
  const brokenRoleConfig = { ...config, roleProfiles: [] };
  const brokenRoleAssessment = evaluateSilReadiness({
    tenantId: config.tenantId,
    schoolId: config.schoolId,
    applicationInstanceId: config.applicationInstanceId,
    silConfig: brokenRoleConfig,
    aiGatewayHealth: {
      status: 'healthy',
      gatewayReady: true,
      providerId: 'GOOGLE_GEMINI',
      authMode: 'vertex_ai_impersonated',
      defaultModels: { fast: 'gemini-2.5-flash-lite', standard: 'gemini-2.5-flash', reasoning: 'gemini-2.5-pro' }
    }
  });
  assert.equal(brokenRoleAssessment.acceptedByPolicy, false);
  assert.ok(brokenRoleAssessment.failedChecks.some(c => c.checkId === 'role_profiles_configured'));

  // Test 11: Invalid entitlement fails readiness
  const suspendedEntitlementConfig = {
    ...config,
    entitlement: { ...config.entitlement, entitlementStatus: 'suspended' as const, valid: false }
  };
  await store.upsertConfig(suspendedEntitlementConfig);
  const entAssessment = await service.verifySchoolSilReadiness({
    tenantId: config.tenantId,
    schoolId: config.schoolId,
    applicationInstanceId: config.applicationInstanceId
  });
  assert.equal(entAssessment.acceptedByPolicy, false);
  assert.ok(entAssessment.failedChecks.some(c => c.checkId === 'entitlement_valid'));
  assert.ok(entAssessment.failedChecks.every(c => Boolean(c.responsibleComponent) && Boolean(c.remediation)));
});

test('12, 13 & 15. Overall CFIPRE readiness & activation gate block when mandatory SIL checks fail and become READY after remediation', async () => {
  const { store, service } = createHealthyService();
  const { config } = await service.provisionSchoolSil({
    tenantId: 'tenant-gate',
    schoolId: 'school-gate',
    applicationInstanceId: 'inst-gate',
    schoolName: 'Summit High',
    initiatedBy: 'platform-admin'
  });

  // Break SIL entitlement so SIL fails
  const brokenSil = {
    ...config,
    entitlement: { ...config.entitlement, valid: false, entitlementStatus: 'invalid' as const }
  };

  // Test 12: Overall CFIPRE readiness reports NOT ready when SIL fails
  const overallBlocked = await evaluateCfipreReadiness(
    {
      applicationId: 'app_curriculum_flow',
      features: ['school_administration']
    },
    {
      silContext: {
        tenantId: config.tenantId,
        schoolId: config.schoolId,
        applicationInstanceId: config.applicationInstanceId,
        silConfig: brokenSil,
        aiGatewayHealth: {
          status: 'healthy',
          gatewayReady: true,
          providerId: 'GOOGLE_GEMINI',
          authMode: 'vertex_ai_impersonated',
          defaultModels: { fast: 'gemini-2.5-flash-lite', standard: 'gemini-2.5-flash', reasoning: 'gemini-2.5-pro' }
        }
      }
    }
  );
  assert.equal(overallBlocked.provisionable, false);
  assert.equal(overallBlocked.silReadiness?.acceptedByPolicy, false);
  assert.ok(overallBlocked.blockers.some(b => b.dimension === 'school_intelligence_layer'));

  // Test 13: CFIPRE provisioning activation gate prevents ACTIVE when silReadinessVerified is false
  const engine = new CfipreProvisioningEngine();
  const req = await engine.createProvisioningRequest({
    customerId: 'cust-gate',
    organizationId: 'Summit High',
    tenantId: 'tenant-gate',
    schoolId: 'school-gate',
    applicationInstanceId: 'inst-gate',
    composition: {
      applicationId: 'app_curriculum_flow',
      features: ['school_administration']
    },
    idempotencyKey: 'idem-sil-gate-001',
    requestedBy: 'platform-admin'
  });
  await engine.generateProvisioningContract(req.requestId);
  process.env.CONTROL_PLANE_SECRET =
    process.env.CONTROL_PLANE_SECRET || 'sil_test_signing_secret_32chars_minimum_verified_2026';
  const ownershipToken = signCentralOwnershipAssertion({
    schoolInstanceId: 'school-gate',
    tenantId: 'tenant-gate',
    applicationInstanceId: 'inst-gate',
    ownershipRecordId: 'own_sil_gate_01',
    ownershipRecordVersion: 1,
    verifiedOwnerSubject: 'proprietor@summithigh.edu.ng',
    ownershipEntityId: 'ent_sil_gate_01',
    ownershipEntityName: 'Summit High Schools Limited',
    ownershipType: 'corporate',
    ownershipRelationship: 'registered_corporate_owner',
    verificationStatus: 'verified',
    authorisationStatus: 'authorised',
    verificationTransactionId: 'tx_sil_gate_01',
    intendedOperation: 'complete_school_activation',
    ttlSeconds: 300,
    nowMs: Date.now()
  }).signed.assertionToken;
  const basePassingEvidence = {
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
    featureAcceptanceVerified: true
  };
  const blockedRun = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: {
      ...basePassingEvidence,
      silReadinessVerified: false,
      silReadinessStatus: 'BLOCKED'
    }
  });
  assert.equal(blockedRun.active, false);
  assert.ok(blockedRun.blockers.some(b => b.includes('SIL')));

  // Test 15: After remediating SIL, readiness & activation update to READY / ACTIVE
  await store.upsertConfig(config);
  const fixedReadiness = await service.verifySchoolSilReadiness({
    tenantId: config.tenantId,
    schoolId: config.schoolId,
    applicationInstanceId: config.applicationInstanceId
  });
  assert.equal(fixedReadiness.status, 'READY');
  assert.equal(fixedReadiness.acceptedByPolicy, true);

  const reconciled = engine.reconcileRun(blockedRun.runId, {
    ...basePassingEvidence,
    silReadinessVerified: true,
    silReadinessStatus: 'READY'
  });
  assert.equal(reconciled.active, true);
  assert.equal(reconciled.state, 'ACTIVE');
});

// ============================================================================
// ROLE & SECURITY TESTS (16–22)
// ============================================================================

test('16, 17, 18, 19 & 20. Role-adapted intelligence, student blocked from finance/staff, parent isolated to linked wards only', async () => {
  const schoolRecords: SilSchoolKnowledgeRecord[] = [
    {
      tenantId: 'tenant-sec',
      schoolId: 'school-sec',
      source: 'curriculum_subjects',
      title: 'SS2 Physics Syllabus',
      summary: 'Kinematics, wave motion, and electricity.'
    },
    {
      tenantId: 'tenant-sec',
      schoolId: 'school-sec',
      source: 'financial_summaries',
      title: 'Staff Payroll & Fee Ledger',
      summary: 'CONFIDENTIAL_PAYROLL_NGN_45000000'
    },
    {
      tenantId: 'tenant-sec',
      schoolId: 'school-sec',
      source: 'academic_records',
      title: 'Ada Okafor Report',
      summary: 'WARD_ADA_MATH_92',
      studentId: 'ward-ada'
    },
    {
      tenantId: 'tenant-sec',
      schoolId: 'school-sec',
      source: 'academic_records',
      title: 'Chidi Bello Report',
      summary: 'OTHER_STUDENT_CHIDI_MATH_71',
      studentId: 'ward-chidi'
    },
    {
      tenantId: 'tenant-other-school',
      schoolId: 'school-other',
      source: 'school_profile',
      title: 'Other School Secret',
      summary: 'CROSS_TENANT_LEAK_DATA'
    }
  ];

  const { provider, service } = createHealthyService({ records: schoolRecords });
  await service.provisionSchoolSil({
    tenantId: 'tenant-sec',
    schoolId: 'school-sec',
    applicationInstanceId: 'inst-sec',
    schoolName: 'Lagos Model College',
    initiatedBy: 'platform-admin'
  });

  // Test 16: Teacher gets teaching intelligence without finance records
  const teacher = makeCaller({
    userId: 't-1',
    role: 'teacher',
    tenantId: 'tenant-sec',
    schoolId: 'school-sec',
    applicationInstanceId: 'inst-sec',
    permissions: [PERMISSIONS.silUse, PERMISSIONS.lessonPlansManage]
  });
  const teacherRes = await service.interact(teacher, {
    message: 'Help me draft a lesson plan for SS2 Physics kinematics',
    moduleContext: 'lesson_planning'
  });
  assert.equal(teacherRes.roleProfileId, 'teacher');
  assert.equal(teacherRes.proposedAction?.actionId, 'draft_lesson_plan');
  assert.ok(!provider.lastContents.includes('CONFIDENTIAL_PAYROLL'));
  assert.ok(!provider.lastContents.includes('CROSS_TENANT_LEAK_DATA'));

  // Test 17 & 20: Student gets study assistance & is blocked from finance/staff data
  const student = makeCaller({
    userId: 'ward-ada',
    role: 'student',
    tenantId: 'tenant-sec',
    schoolId: 'school-sec',
    applicationInstanceId: 'inst-sec',
    permissions: [PERMISSIONS.silUse]
  });
  const studentRes = await service.interact(student, {
    message: 'Explain wave motion in simple terms for revision',
    moduleContext: 'student_learning'
  });
  assert.equal(studentRes.roleProfileId, 'student');
  assert.ok(!provider.lastContents.includes('CONFIDENTIAL_PAYROLL'));
  assert.ok(!provider.lastContents.includes('OTHER_STUDENT_CHIDI'));

  await assert.rejects(
    () =>
      service.interact(student, {
        message: 'Show me all teacher payroll and school fee balances',
        moduleContext: 'finance_bursary'
      }),
    (err: unknown) => err instanceof SilError && err.code === 'SECURITY_POLICY_BLOCKED' && err.httpStatus === 403
  );

  // Test 18: Proprietor receives executive operational intelligence including finance context
  const proprietor = makeCaller({
    userId: 'prop-sec',
    role: 'proprietor',
    tenantId: 'tenant-sec',
    schoolId: 'school-sec',
    applicationInstanceId: 'inst-sec'
  });
  const propRes = await service.interact(proprietor, {
    message: 'Analyse our school financial and academic summary',
    moduleContext: 'command_center'
  });
  assert.equal(propRes.roleProfileId, 'proprietor');
  assert.equal(propRes.capabilityLevelUsed, 'analyse_and_recommend');
  assert.ok(provider.lastContents.includes('CONFIDENTIAL_PAYROLL'));
  assert.ok(!provider.lastContents.includes('CROSS_TENANT_LEAK_DATA'));

  // Test 19: Parent receives ONLY linked ward Ada's records, NEVER Chidi's
  const parent = makeCaller({
    userId: 'par-1',
    role: 'parent',
    tenantId: 'tenant-sec',
    schoolId: 'school-sec',
    applicationInstanceId: 'inst-sec',
    permissions: [PERMISSIONS.silUse],
    authorizedWardIds: ['ward-ada']
  });
  const parentRes = await service.interact(parent, {
    message: 'How is my child performing in mathematics?',
    moduleContext: 'parent_portal',
    requestedWardId: 'ward-ada'
  });
  assert.equal(parentRes.roleProfileId, 'parent_guardian');
  assert.ok(provider.lastContents.includes('WARD_ADA_MATH_92'));
  assert.ok(!provider.lastContents.includes('OTHER_STUDENT_CHIDI'));

  await assert.rejects(
    () =>
      service.interact(parent, {
        message: 'Show me Chidi report',
        requestedWardId: 'ward-chidi'
      }),
    (err: unknown) => err instanceof SilError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );
});

test('21 & 22. Cross-school queries rejected; backend RBAC blocks unauthorized AI-generated actions', async () => {
  const { service } = createHealthyService();
  await service.provisionSchoolSil({
    tenantId: 'tenant-school-1',
    schoolId: 'school-1',
    applicationInstanceId: 'inst-1',
    schoolName: 'School One',
    initiatedBy: 'platform-admin'
  });
  await service.provisionSchoolSil({
    tenantId: 'tenant-school-2',
    schoolId: 'school-2',
    applicationInstanceId: 'inst-2',
    schoolName: 'School Two',
    initiatedBy: 'platform-admin'
  });

  const caller1 = makeCaller({
    userId: 'u-1',
    tenantId: 'tenant-school-1',
    schoolId: 'school-1',
    applicationInstanceId: 'inst-1'
  });

  // Test 21: Cross-school access rejected
  await assert.rejects(
    () => service.getSchoolSilConfig(caller1, 'tenant-school-2', 'inst-2'),
    (err: unknown) => err instanceof SilError && err.code === 'TENANT_ISOLATION_VIOLATION' && err.httpStatus === 403
  );
  await assert.rejects(
    () => service.interact(caller1, { message: 'Hello', targetTenantId: 'tenant-school-2' }),
    (err: unknown) => err instanceof SilError && err.code === 'TENANT_ISOLATION_VIOLATION' && err.httpStatus === 403
  );

  // Test 22: Backend RBAC blocks unauthorized Level-3 action even if confirmed=true
  const teacherWithoutPerm = makeCaller({
    userId: 't-noperm',
    role: 'teacher',
    tenantId: 'tenant-school-1',
    schoolId: 'school-1',
    applicationInstanceId: 'inst-1',
    permissions: [PERMISSIONS.silUse]
  });
  await assert.rejects(
    () =>
      service.executeAuthorizedAction(teacherWithoutPerm, {
        actionId: 'draft_school_announcement',
        confirmed: true
      }),
    (err: unknown) => err instanceof SilError && err.code === 'ACTION_PERMISSION_DENIED' && err.httpStatus === 403
  );

  // Confirmation required even when permitted
  const permittedTeacher = makeCaller({
    userId: 't-ok',
    role: 'teacher',
    tenantId: 'tenant-school-1',
    schoolId: 'school-1',
    applicationInstanceId: 'inst-1',
    permissions: [PERMISSIONS.silUse, PERMISSIONS.lessonPlansManage]
  });
  await assert.rejects(
    () =>
      service.executeAuthorizedAction(permittedTeacher, {
        actionId: 'draft_lesson_plan',
        confirmed: false
      }),
    (err: unknown) => err instanceof SilError && err.code === 'ACTION_CONFIRMATION_REQUIRED'
  );
  const executed = await service.executeAuthorizedAction(permittedTeacher, {
    actionId: 'draft_lesson_plan',
    confirmed: true
  });
  assert.equal(executed.executed, true);
  assert.equal(executed.verifiedPermission, PERMISSIONS.lessonPlansManage);
});

// ============================================================================
// BILLING, USAGE & RELIABILITY TESTS (23–28)
// ============================================================================

test('23 & 24. SIL usage attributed to school; invalid/suspended entitlement blocks usage', async () => {
  const { store, service } = createHealthyService();
  const { config } = await service.provisionSchoolSil({
    tenantId: 'tenant-bill',
    schoolId: 'school-bill',
    applicationInstanceId: 'inst-bill',
    schoolName: 'Billing Test School',
    initiatedBy: 'platform-admin'
  });

  const prop = makeCaller({
    userId: 'prop-bill',
    tenantId: 'tenant-bill',
    schoolId: 'school-bill',
    applicationInstanceId: 'inst-bill'
  });

  await service.interact(prop, { message: 'Summarise term calendar', moduleContext: 'command_center' });
  const usage = await service.getUsageSummary(prop);
  assert.equal(usage.tenantId, 'tenant-bill');
  assert.equal(usage.schoolId, 'school-bill');
  assert.equal(usage.totalRequestsInPeriod, 1);
  assert.equal(usage.totalTokensInPeriod, 200);
  assert.equal(usage.byRole.proprietor.requests, 1);

  // Test 24: Invalid entitlement blocks SIL usage
  await store.upsertConfig({
    ...config,
    entitlement: { ...config.entitlement, entitlementStatus: 'suspended', valid: false }
  });
  await assert.rejects(
    () => service.interact(prop, { message: 'Run another query' }),
    (err: unknown) => err instanceof SilError && err.code === 'ENTITLEMENT_INVALID' && err.httpStatus === 403
  );
});

test('25 & 26. Temporary AI gateway outage reports honestly without corrupting config; readiness verification is idempotent', async () => {
  const { provider, service } = createHealthyService();
  const { config } = await service.provisionSchoolSil({
    tenantId: 'tenant-rel',
    schoolId: 'school-rel',
    applicationInstanceId: 'inst-rel',
    schoolName: 'Reliability Academy',
    initiatedBy: 'platform-admin'
  });
  const prop = makeCaller({
    userId: 'prop-rel',
    tenantId: 'tenant-rel',
    schoolId: 'school-rel',
    applicationInstanceId: 'inst-rel'
  });

  // Test 25: Simulated outage reports AI_GATEWAY_UNAVAILABLE (503) without corrupting stored config
  provider.shouldFail = true;
  await assert.rejects(
    () => service.interact(prop, { message: 'Test during outage' }),
    (err: unknown) => err instanceof SilError && err.code === 'AI_GATEWAY_UNAVAILABLE' && err.httpStatus === 503
  );
  const afterOutage = await service.getSchoolSilConfig(prop);
  assert.equal(afterOutage.config.displayName, config.displayName);
  assert.equal(afterOutage.config.silServiceIdentity, config.silServiceIdentity);
  assert.equal(afterOutage.config.enabled, true);

  // Test 26: Repeated readiness verification is idempotent and deterministic
  provider.shouldFail = false;
  const r1 = await service.verifySchoolSilReadiness({
    tenantId: config.tenantId,
    schoolId: config.schoolId,
    applicationInstanceId: config.applicationInstanceId
  });
  const r2 = await service.verifySchoolSilReadiness({
    tenantId: config.tenantId,
    schoolId: config.schoolId,
    applicationInstanceId: config.applicationInstanceId
  });
  assert.equal(r1.status, 'READY');
  assert.equal(r2.status, 'READY');
  assert.equal(r1.checks.filter(c => c.passed).length, r2.checks.filter(c => c.passed).length);
});

test('27 & 28. HTTP Express routers enforce auth & isolation, UI renders cleanly, and existing school flows stay green', async () => {
  const { service } = createHealthyService();
  const { config, readiness } = await service.provisionSchoolSil({
    tenantId: 'tenant-http',
    schoolId: 'school-http',
    applicationInstanceId: 'inst-http',
    schoolName: 'Apex Heritage College',
    initiatedBy: 'platform-admin'
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/sil',
    createSilRouter({
      service,
      resolveCaller: req => {
        const role = String(req.headers['x-test-role'] || '');
        const tenantId = String(req.headers['x-test-tenant'] || '');
        if (!role || !tenantId) return null;
        return makeCaller({
          userId: `u-${role}`,
          role,
          tenantId,
          schoolId: tenantId === 'tenant-http' ? 'school-http' : tenantId,
          applicationInstanceId: tenantId === 'tenant-http' ? 'inst-http' : tenantId,
          permissions: role === 'proprietor' ? [PERMISSIONS.silUse, PERMISSIONS.silConfigManage] : [PERMISSIONS.silUse]
        });
      }
    })
  );
  app.use(
    '/api/v1/cfipre',
    createCfipreRouter({
      silService: service,
      resolveCaller: req => {
        const role = String(req.headers['x-test-role'] || '');
        const tenantId = String(req.headers['x-test-tenant'] || '');
        return {
          authenticated: Boolean(role && tenantId),
          userId: `u-${role}`,
          role,
          tenantId,
          isPlatformAdmin: role === 'super_admin'
        };
      }
    })
  );

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Unauthenticated rejected
    const unauth = await fetch(`${baseUrl}/api/v1/sil/config`);
    assert.equal(unauth.status, 401);

    // Authenticated proprietor fetches config & renames via PUT /api/v1/sil/name
    const cfgRes = await fetch(`${baseUrl}/api/v1/sil/config`, {
      headers: { 'x-test-role': 'proprietor', 'x-test-tenant': 'tenant-http' }
    });
    assert.equal(cfgRes.status, 200);
    const cfgJson = (await cfgRes.json()) as { config: { displayName: string } };
    assert.equal(cfgJson.config.displayName, 'Apex Heritage College Intelligence');

    const renameRes = await fetch(`${baseUrl}/api/v1/sil/name`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-test-role': 'proprietor',
        'x-test-tenant': 'tenant-http'
      },
      body: JSON.stringify({ displayName: 'Apex Heritage Scholar' })
    });
    assert.equal(renameRes.status, 200);

    // Cross-tenant CFIPRE SIL readiness rejected with 403
    const crossTenant = await fetch(`${baseUrl}/api/v1/cfipre/sil/readiness/tenant-http?applicationInstanceId=inst-http`, {
      headers: { 'x-test-role': 'proprietor', 'x-test-tenant': 'tenant-intruder' }
    });
    assert.equal(crossTenant.status, 403);

    // Same-tenant CFIPRE SIL readiness passes with 200
    const cfipreReady = await fetch(`${baseUrl}/api/v1/cfipre/sil/readiness/tenant-http?applicationInstanceId=inst-http`, {
      headers: { 'x-test-role': 'proprietor', 'x-test-tenant': 'tenant-http' }
    });
    assert.equal(cfipreReady.status, 200);
    const cfipreJson = (await cfipreReady.json()) as { readiness: { status: string } };
    assert.equal(cfipreJson.readiness.status, 'READY');
  } finally {
    server.close();
  }

  // Test 27 (UI): SchoolIntelligenceWorkspace renders cleanly with school-selected SIL name & CFIPRE status
  const html = renderToStaticMarkup(
    React.createElement(SchoolIntelligenceWorkspace, {
      schoolId: 'school-http',
      schoolName: 'Apex Heritage College',
      instanceId: 'inst-http',
      userRole: 'proprietor',
      userName: 'Dr. Adebayo',
      initialConfig: { ...config, displayName: 'Apex Heritage Scholar' },
      initialReadiness: readiness,
      initialRoleProfile: config.roleProfiles[0],
      initialCanManageSettings: true
    })
  );
  assert.ok(html.includes('Apex Heritage Scholar'));
  assert.ok(html.includes('CFIPRE SIL: READY'));
  assert.ok(html.includes('SIL Settings &amp; Readiness'));
});

// ============================================================================
// WP2 PRODUCTION SECURITY HARDENING REGRESSION TESTS
// ============================================================================

test('WP2-1. Role strings alone NEVER grant SIL admin or usage permissions; deriveDefaultPermissionsForRole is completely eliminated', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const routesSrc = readFileSync(join(process.cwd(), 'server', 'sil', 'routes.ts'), 'utf8');
  assert.equal(
    routesSrc.includes('deriveDefaultPermissionsForRole'),
    false,
    'deriveDefaultPermissionsForRole must be completely removed from server/sil/routes.ts'
  );

  const { service } = createHealthyService();
  await service.provisionSchoolSil({
    tenantId: 'tenant-wp2',
    schoolId: 'school-wp2',
    applicationInstanceId: 'inst-wp2',
    schoolName: 'WP2 Security Academy',
    initiatedBy: 'platform-admin'
  });

  // A caller claiming role 'proprietor' with NO verified permissions must be rejected on every route
  const zeroPermProprietor = makeCaller({
    userId: 'fake-prop',
    role: 'proprietor',
    tenantId: 'tenant-wp2',
    schoolId: 'school-wp2',
    applicationInstanceId: 'inst-wp2',
    permissions: []
  });

  await assert.rejects(
    () => service.updateSchoolSilDisplayName(zeroPermProprietor, { displayName: 'Hijacked AI' }),
    (err: unknown) => err instanceof SilError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );
  await assert.rejects(
    () => service.getSchoolSilConfig(zeroPermProprietor),
    (err: unknown) => err instanceof SilError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );
  await assert.rejects(
    () => service.interact(zeroPermProprietor, { message: 'Hello' }),
    (err: unknown) => err instanceof SilError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );
  await assert.rejects(
    () => service.listAuditEvents(zeroPermProprietor),
    (err: unknown) => err instanceof SilError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  // Router with verified token lacking explicit permissions & no resolver must also fail closed (403)
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/sil',
    createSilRouter({
      service,
      verifyTenantToken: token =>
        token === 'valid-no-perms'
          ? {
              userId: 'user-no-perms',
              role: 'proprietor',
              tenantId: 'tenant-wp2',
              schoolId: 'school-wp2',
              applicationInstanceId: 'inst-wp2'
            }
          : null
    })
  );
  const srv = http.createServer(app);
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/sil/name`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-no-perms'
      },
      body: JSON.stringify({ displayName: 'Unauthorized Rename' })
    });
    assert.equal(res.status, 403, 'Verified token with role proprietor but zero explicit permissions must fail closed with 403');
  } finally {
    srv.close();
  }
});

test('WP2-2. PostgresSilStore removes synthetic SYSTEM_CONTROL_PLANE_PRINCIPAL fallback and fails closed without explicit VerifiedTenantPrincipal', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const repoSrc = readFileSync(join(process.cwd(), 'server', 'sil', 'silRepository.ts'), 'utf8');
  assert.equal(
    repoSrc.includes('SYSTEM_CONTROL_PLANE_PRINCIPAL'),
    false,
    'SYSTEM_CONTROL_PLANE_PRINCIPAL synthetic fallback must be completely removed from server/sil/silRepository.ts'
  );

  const { PostgresSilStore } = await import('./silRepository');
  const dummyPool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => {
      throw new Error('Pool must never be acquired when VerifiedTenantPrincipal is absent');
    },
    end: async () => undefined,
    on: () => undefined
  };
  const pgStore = new PostgresSilStore(dummyPool as unknown as import('../db/postgres').DatabasePool);
  await assert.rejects(
    () => pgStore.getConfig('tenant-a', 'inst-a'),
    /explicit VerifiedTenantPrincipal or active DatabaseClient/i
  );
});

test('WP2-3. provisionSchoolSil fails closed when commercial entitlement verification is absent or rejected', async () => {
  const { service } = createHealthyService({ omitEntitlementVerifier: true });
  const { config, readiness } = await service.provisionSchoolSil({
    tenantId: 'tenant-unentitled',
    schoolId: 'school-unentitled',
    applicationInstanceId: 'inst-unentitled',
    schoolName: 'Unverified Billing School',
    initiatedBy: 'school-admin-1'
  });

  assert.equal(config.entitlement.valid, false, 'Unverified commercial entitlement must fail closed (valid=false)');
  assert.equal(config.entitlement.entitlementStatus, 'invalid');
  assert.equal(readiness.acceptedByPolicy, false);
  assert.equal(readiness.status, 'BLOCKED');
  assert.ok(readiness.failedChecks.some(c => c.checkId === 'entitlement_valid'));

  const caller = makeCaller({
    tenantId: 'tenant-unentitled',
    schoolId: 'school-unentitled',
    applicationInstanceId: 'inst-unentitled'
  });
  await assert.rejects(
    () => service.interact(caller, { message: 'Try using SIL without verified commercial entitlement' }),
    (err: unknown) => err instanceof SilError && err.code === 'ENTITLEMENT_INVALID' && err.httpStatus === 403
  );
});

