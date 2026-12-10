import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureLifecycleService } from '../features/featureLifecycleService';
import type { CentralAiGatewayService } from '../ai/gatewayService';
import { AdaptiveRemedialService, RemedialEngineError } from './remedialService';
import {
  buildTestAiCaller,
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from '../features/reusableFeaturesTestHelpers';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_OTHER = '22222222-2222-4222-8222-222222222222';
const INSTANCE_ID = 'aaaa1111-1111-4111-8111-111111111111';
const INSTANCE_OTHER = 'bbbb2222-2222-4222-8222-222222222222';
const SCHOOL_ID = '33333333-3333-4333-8333-333333333333';
const STUDENT_ID = '44444444-4444-4444-8444-444444444444';

test('adaptive remedial fails closed when feature is not provisioned for the instance', async () => {
  const { pool } = createMockReusableFeaturesPool();
  const service = new AdaptiveRemedialService(pool);
  const principal = buildTestTenantPrincipal(TENANT_ID);

  await assert.rejects(
    () => service.getPolicy(principal, INSTANCE_ID),
    (err: unknown) => err instanceof RemedialEngineError && err.code === 'FEATURE_NOT_ENABLED' && err.httpStatus === 403
  );
});

test('full remedial mastery loop: evidence -> gap -> manual & AI intervention -> teacher approval gate -> completion -> mastery recovery', async () => {
  const { pool } = createMockReusableFeaturesPool();
  const features = new FeatureLifecycleService(pool);
  await features.provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_ID,
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    selectedFeatures: ['adaptive_remedial_engine']
  });

  const mockGateway = {
    execute: async () => ({
      requestId: 'ai-req-001',
      cachedReplay: false,
      capability: 'ASSESSMENT_SUPPORT',
      data: {
        title: 'AI Draft: Linear Equations Scaffold',
        strategySummary: 'Step-by-step inverse operations drill',
        practiceTasks: [{ title: 'Drill 1', instructions: 'Solve 2x + 3 = 11', targetMinutes: 10 }]
      }
    })
  } as unknown as CentralAiGatewayService;

  const service = new AdaptiveRemedialService(pool, mockGateway);
  const teacher = buildTestTenantPrincipal(TENANT_ID, '55555555-5555-4555-8555-555555555555', 'teacher');
  const student = buildTestTenantPrincipal(TENANT_ID, '66666666-6666-4666-8666-666666666666', 'student');

  // 1. Update policy
  const policy = await service.upsertPolicy(teacher, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    policy: { masteryThresholdPercent: 70, maxAttemptsBeforeEscalation: 2 }
  });
  assert.equal(policy.masteryThresholdPercent, 70);
  assert.equal(policy.maxAttemptsBeforeEscalation, 2);

  // 2. Capture diagnostic evidence below threshold
  const ev = await service.recordStudentEvidence(teacher, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    studentId: STUDENT_ID,
    subjectId: 'math-101',
    subjectName: 'Mathematics',
    topicId: 'linear-eq',
    topicTitle: 'Linear Equations',
    sourceType: 'diagnostic',
    scoreObtained: 45,
    maxScore: 100,
    misconceptionTags: ['sign-inversion'],
    prerequisiteGap: 'Integer Operations'
  });
  assert.equal(ev.gapDetected, true);
  assert.ok(ev.gap);
  const gapId = ev.gap!.id;
  assert.equal(ev.gap!.severity, 'high');
  assert.equal(ev.gap!.masteryStatus, 'gap_detected');

  // 3. Draft AI intervention (pending teacher approval)
  const aiCaller = buildTestAiCaller(TENANT_ID, INSTANCE_ID, '55555555-5555-4555-8555-555555555555', 'teacher');
  const intervention = await service.draftIntervention(teacher, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    gapId,
    useAi: true,
    aiCaller
  });
  assert.equal(intervention.aiGenerated, true);
  assert.equal(intervention.approvalStatus, 'pending_approval');

  // 4. Cannot assign unapproved intervention
  await assert.rejects(
    () => service.assignIntervention(teacher, {
      applicationInstanceId: INSTANCE_ID,
      schoolId: SCHOOL_ID,
      interventionId: intervention.id
    }),
    (err: unknown) => err instanceof RemedialEngineError && err.code === 'CONFLICT' && err.httpStatus === 409
  );

  // 5. Approve then assign & complete
  const approved = await service.reviewIntervention(teacher, {
    applicationInstanceId: INSTANCE_ID,
    interventionId: intervention.id,
    decision: 'approve',
    editedTitle: 'Approved Linear Equations Plan'
  });
  assert.equal(approved.approvalStatus, 'approved');
  assert.equal(approved.title, 'Approved Linear Equations Plan');

  const assignment = await service.assignIntervention(teacher, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    interventionId: intervention.id
  });
  assert.equal(assignment.status, 'assigned');

  const completed = await service.completeAssignment(student, {
    applicationInstanceId: INSTANCE_ID,
    assignmentId: assignment.id,
    submissionNotes: 'Completed all drills'
  });
  assert.equal(completed.status, 'completed');

  // 6. Reassessment recovery above mastery threshold -> mastered
  const reassessment = await service.recordReassessment(teacher, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    gapId,
    assignmentId: assignment.id,
    scoreObtained: 82,
    maxScore: 100
  });
  assert.equal(reassessment.passedMastery, true);
  assert.equal(reassessment.nextGapStatus, 'mastered');

  // 7. Cross-tenant isolation check
  const otherTenantPrincipal = buildTestTenantPrincipal(TENANT_OTHER);
  await assert.rejects(
    () => service.listGaps(otherTenantPrincipal, INSTANCE_OTHER),
    (err: unknown) => err instanceof RemedialEngineError && err.code === 'FEATURE_NOT_ENABLED'
  );
});

test('remedial escalates after max attempts, fails closed without AI gateway, and requires audit justification for mastery override', async () => {
  const { pool } = createMockReusableFeaturesPool();
  const features = new FeatureLifecycleService(pool);
  await features.provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_ID,
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    selectedFeatures: ['adaptive_remedial_engine']
  });

  // Service WITHOUT Central AI Gateway
  const service = new AdaptiveRemedialService(pool);
  const teacher = buildTestTenantPrincipal(TENANT_ID);

  await service.upsertPolicy(teacher, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    policy: { masteryThresholdPercent: 75, maxAttemptsBeforeEscalation: 2 }
  });
  const ev = await service.recordStudentEvidence(teacher, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    studentId: STUDENT_ID,
    subjectId: 'eng-101',
    subjectName: 'English',
    topicId: 'concord',
    topicTitle: 'Subject-Verb Concord',
    sourceType: 'quiz',
    scoreObtained: 30,
    maxScore: 100
  });
  const gapId = ev.gap!.id;

  // Fail closed when useAi=true and no gateway configured
  await assert.rejects(
    () => service.draftIntervention(teacher, {
      applicationInstanceId: INSTANCE_ID,
      schoolId: SCHOOL_ID,
      gapId,
      useAi: true
    }),
    (err: unknown) => err instanceof RemedialEngineError && err.httpStatus === 503
  );

  // Failing reassessment triggers escalation at attempt 2
  const re = await service.recordReassessment(teacher, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    gapId,
    scoreObtained: 50,
    maxScore: 100
  });
  assert.equal(re.passedMastery, false);
  assert.equal(re.nextGapStatus, 'escalated');

  // Override requires >= 5 char justification
  await assert.rejects(
    () => service.overrideMastery(teacher, {
      applicationInstanceId: INSTANCE_ID,
      gapId,
      newStatus: 'mastered',
      justification: 'no'
    }),
    (err: unknown) => err instanceof RemedialEngineError && err.code === 'VALIDATION_ERROR'
  );

  const overridden = await service.overrideMastery(teacher, {
    applicationInstanceId: INSTANCE_ID,
    gapId,
    newStatus: 'mastered',
    justification: 'Oral assessment mastery demonstrated to HOD'
  });
  assert.equal(overridden.masteryStatus, 'overridden');

  const analytics = await service.getAnalytics(teacher, INSTANCE_ID);
  assert.equal(analytics.totalGaps, 1);
});
