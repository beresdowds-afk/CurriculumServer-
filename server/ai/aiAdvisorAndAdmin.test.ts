import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureLifecycleService } from '../features/featureLifecycleService';
import type { CentralAiGatewayService } from './gatewayService';
import { AiGatewayError } from './types';
import { AiAdvisorAndAdminService } from './advisorAndAdminService';
import {
  buildTestAiCaller,
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from '../features/reusableFeaturesTestHelpers';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_ID = 'aaaa1111-1111-4111-8111-111111111111';
const SCHOOL_ID = '33333333-3333-4333-8333-333333333333';

test('AI Curriculum Advisor enforces entitlement, token quota, minor parent consent, and Central AI Gateway routing', async () => {
  const { pool, state } = createMockReusableFeaturesPool();
  const mockGateway = {
    execute: async ({ envelope }: { envelope: { capability?: unknown; payload?: { topic?: string } } }) => ({
      requestId: 'gw-req-1',
      cachedReplay: false,
      capability: envelope.capability,
      data: { lessonTitle: `NERDC ${envelope.payload?.topic ?? ''}`, sections: ['Introduction', 'Evaluation'] },
      usage: { promptTokens: 120, candidatesTokens: 280, totalTokens: 400 }
    })
  } as unknown as CentralAiGatewayService;

  const service = new AiAdvisorAndAdminService(pool, mockGateway);
  const principal = buildTestTenantPrincipal(TENANT_ID);
  const caller = buildTestAiCaller(TENANT_ID, INSTANCE_ID);

  // Blocked before feature entitlement/enablement
  await assert.rejects(
    () => service.getSchoolAiConfig(principal, INSTANCE_ID),
    (err: unknown) => err instanceof AiGatewayError && err.code === 'ENTITLEMENT_DENIED' && err.httpStatus === 403
  );

  // Provision feature
  await new FeatureLifecycleService(pool).provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_ID,
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    selectedFeatures: ['ai_curriculum_advisor']
  });

  // Update school AI config
  const cfg = await service.upsertSchoolAiConfig(principal, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    curriculumStandard: 'NERDC',
    defaultModelTier: 'standard',
    monthlyTokenBudget: 10000,
    softCapPercent: 80,
    requireTeacherReviewForLessonDrafts: true,
    enableStudentPolicyTutor: true,
    requireParentConsentForMinorTutoring: true
  });
  assert.equal(cfg.curriculumStandard, 'NERDC');
  assert.equal(cfg.monthlyTokenBudget, 10000);

  // Curriculum assist succeeds with softCapWarning=false
  const assist = await service.executeCurriculumAssist(principal, caller, {
    applicationInstanceId: INSTANCE_ID,
    taskType: 'lesson_note',
    subject: 'Physics',
    classGrade: 'SS2',
    topic: 'Projectile Motion'
  });
  assert.equal(assist.teacherReviewRequired, true);
  assert.equal(assist.softCapWarning, false);

  // Student tutor blocked without guardian consent
  await assert.rejects(
    () => service.executeStudentTutor(principal, caller, {
      applicationInstanceId: INSTANCE_ID,
      subject: 'Physics',
      topic: 'Projectile Motion',
      question: 'How do I find maximum height?',
      parentConsentConfirmed: false
    }),
    (err: unknown) => err instanceof AiGatewayError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  // Student tutor succeeds when guardian consent verified
  const tutor = await service.executeStudentTutor(principal, caller, {
    applicationInstanceId: INSTANCE_ID,
    subject: 'Physics',
    topic: 'Projectile Motion',
    question: 'How do I find maximum height?',
    parentConsentConfirmed: true
  });
  assert.equal(tutor.readOnlyAdvisory, true);

  // Simulate soft cap warning and quota exhaustion
  state.aiGatewayRequests.push({
    id: 'r-1',
    tenant_id: TENANT_ID,
    status: 'succeeded',
    prompt_tokens: 4000,
    candidates_tokens: 5000,
    total_tokens: 9000
  });
  const usageWarn = await service.getSchoolUsageSummary(principal, INSTANCE_ID, 10000, 80);
  assert.equal(usageWarn.softCapWarning, true);
  assert.equal(usageWarn.budgetExceeded, false);

  state.aiGatewayRequests.push({
    id: 'r-2',
    tenant_id: TENANT_ID,
    status: 'succeeded',
    prompt_tokens: 500,
    candidates_tokens: 500,
    total_tokens: 1000
  });
  await assert.rejects(
    () => service.executeCurriculumAssist(principal, caller, {
      applicationInstanceId: INSTANCE_ID,
      taskType: 'scheme_of_work',
      subject: 'Physics',
      classGrade: 'SS2',
      topic: 'Optics'
    }),
    (err: unknown) => err instanceof AiGatewayError && err.code === 'QUOTA_EXCEEDED' && err.httpStatus === 429
  );
});

test('Platform AI Admin endpoints require super_admin control-plane principal and never return browser keys', async () => {
  const { pool } = createMockReusableFeaturesPool();
  const mockGateway = {} as CentralAiGatewayService;
  const service = new AiAdvisorAndAdminService(pool, mockGateway);

  const tenantPrincipal = buildTestTenantPrincipal(TENANT_ID);
  await assert.rejects(
    () => service.getPlatformProviderConfig(tenantPrincipal),
    /Privileged control-plane authorization is required/
  );

  const platformAdmin = buildTestPlatformPrincipal();
  const provider = await service.getPlatformProviderConfig(platformAdmin);
  assert.equal(provider.providerId, 'GOOGLE_GEMINI');
  assert.equal((provider as unknown as Record<string, unknown>).apiKey, undefined);

  const updated = await service.updatePlatformProviderConfig(platformAdmin, {
    globalRateLimitRpm: 900,
    fallbackEnabled: true
  });
  assert.equal(updated.globalRateLimitRpm, 900);

  const usage = await service.getPlatformAiUsageAnalytics(platformAdmin);
  assert.ok(usage.summary);
});
