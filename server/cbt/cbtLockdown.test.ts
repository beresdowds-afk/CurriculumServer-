import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureLifecycleService } from '../features/featureLifecycleService';
import { CbtLockdownError, SecureCbtLockdownService } from './cbtLockdownService';
import {
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from '../features/reusableFeaturesTestHelpers';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_ID = 'aaaa1111-1111-4111-8111-111111111111';
const SCHOOL_ID = '33333333-3333-4333-8333-333333333333';
const STUDENT_ELIGIBLE = '44444444-4444-4444-8444-444444444444';
const STUDENT_INELIGIBLE = '77777777-7777-4777-8777-777777777777';

test('Secure CBT Lockdown: dual approval, single-active-session lock, reconnect, autosave, incident threshold, invigilator, marking & publication', async () => {
  const { pool, state } = createMockReusableFeaturesPool();
  await new FeatureLifecycleService(pool).provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_ID,
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    selectedFeatures: ['secure_cbt_lockdown']
  });

  const service = new SecureCbtLockdownService(pool);
  const teacher1 = buildTestTenantPrincipal(TENANT_ID, '55555555-5555-4555-8555-555555555551', 'teacher');
  const hod2 = buildTestTenantPrincipal(TENANT_ID, '55555555-5555-4555-8555-555555555552', 'principal');
  const candidate = buildTestTenantPrincipal(TENANT_ID, STUDENT_ELIGIBLE, 'student');

  // 1. Create exam requiring dual approval
  const exam = await service.createExam(teacher1, {
    applicationInstanceId: INSTANCE_ID,
    schoolId: SCHOOL_ID,
    title: 'SS3 Mock Physics CBT',
    subjectId: 'phy-301',
    subjectName: 'Physics',
    academicSession: '2026/2027',
    term: 'Second Term',
    durationMinutes: 45,
    passMark: 5,
    scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
    scheduledEndAt: new Date(Date.now() + 3600_000).toISOString(),
    questions: [
      { id: 'q1', prompt: 'Unit of Force?', questionType: 'objective', options: ['Joule', 'Newton', 'Watt'], correctOption: 'Newton', marks: 5 },
      { id: 'q2', prompt: 'Explain Inertia.', questionType: 'subjective', marks: 5 }
    ],
    eligibleStudentIds: [STUDENT_ELIGIBLE],
    requiresDualApproval: true
  });
  assert.equal(exam.status, 'pending_dual_approval');

  // Cannot start before dual approval completes
  await assert.rejects(
    () => service.startOrResumeCandidateSession(candidate, {
      applicationInstanceId: INSTANCE_ID,
      examId: exam.id,
      studentId: STUDENT_ELIGIBLE,
      deviceFingerprint: 'device-fp-A'
    }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN'
  );

  // First approval leaves pending_dual_approval
  const firstApp = await service.approveAndReleaseExam(teacher1, {
    applicationInstanceId: INSTANCE_ID,
    examId: exam.id,
    decision: 'approved'
  });
  assert.equal(firstApp.status, 'pending_dual_approval');

  // Second distinct approver publishes exam
  const secondApp = await service.approveAndReleaseExam(hod2, {
    applicationInstanceId: INSTANCE_ID,
    examId: exam.id,
    decision: 'approved'
  });
  assert.equal(secondApp.status, 'published');

  // Ineligible student denied
  await assert.rejects(
    () => service.startOrResumeCandidateSession(candidate, {
      applicationInstanceId: INSTANCE_ID,
      examId: exam.id,
      studentId: STUDENT_INELIGIBLE,
      deviceFingerprint: 'device-fp-Z'
    }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN'
  );

  // Eligible student starts session; answer key is stripped
  const started = await service.startOrResumeCandidateSession(candidate, {
    applicationInstanceId: INSTANCE_ID,
    examId: exam.id,
    studentId: STUDENT_ELIGIBLE,
    deviceFingerprint: 'device-fp-A'
  });
  assert.equal(started.resumed, false);
  assert.ok(started.honestKioskDisclosure?.includes('managed kiosk'));
  assert.equal((started.questions?.[0] as unknown as Record<string, unknown>).correctOption, undefined);

  // Concurrent launch from different device blocked (409) & logged as multiple_session_attempt
  await assert.rejects(
    () => service.startOrResumeCandidateSession(candidate, {
      applicationInstanceId: INSTANCE_ID,
      examId: exam.id,
      studentId: STUDENT_ELIGIBLE,
      deviceFingerprint: 'device-fp-ROGUE'
    }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'SESSION_LOCKED' && err.httpStatus === 409
  );
  assert.ok(state.cbtIncidents.some(i => i.event_type === 'multiple_session_attempt'));

  // Same device fingerprint reconnect resumes safely
  const resumed = await service.startOrResumeCandidateSession(candidate, {
    applicationInstanceId: INSTANCE_ID,
    examId: exam.id,
    studentId: STUDENT_ELIGIBLE,
    deviceFingerprint: 'device-fp-A'
  });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.reconnectCount, 1);

  // Autosave answer
  const saved = await service.autosaveAnswer(candidate, {
    applicationInstanceId: INSTANCE_ID,
    sessionId: started.sessionId,
    sessionToken: started.sessionToken,
    questionId: 'q1',
    selectedOption: 'Newton',
    clientSequence: 1
  });
  assert.equal(saved.saved, true);

  // Lockdown incidents flag after 2 violations
  await service.recordLockdownIncident(candidate, { applicationInstanceId: INSTANCE_ID, sessionId: started.sessionId, eventType: 'tab_switch' });
  const inc2 = await service.recordLockdownIncident(candidate, { applicationInstanceId: INSTANCE_ID, sessionId: started.sessionId, eventType: 'fullscreen_exit' });
  assert.equal(inc2.flaggedForReview, true);
  assert.equal(inc2.status, 'active');

  // Invigilator pauses, extends, and resumes
  await service.invigilatorAction(hod2, { applicationInstanceId: INSTANCE_ID, sessionId: started.sessionId, actionType: 'pause_session', reason: 'Power check' });
  await service.invigilatorAction(hod2, { applicationInstanceId: INSTANCE_ID, sessionId: started.sessionId, actionType: 'extend_time', extraMinutes: 10, reason: 'Power restored' });
  await service.invigilatorAction(hod2, { applicationInstanceId: INSTANCE_ID, sessionId: started.sessionId, actionType: 'resume_session', reason: 'Continue exam' });

  // Submit & idempotent replay check
  const sub1 = await service.submitSession(candidate, {
    applicationInstanceId: INSTANCE_ID,
    sessionId: started.sessionId,
    idempotencyKey: 'cbt-submit-1'
  });
  assert.equal(sub1.objectiveScore, 5);
  assert.equal(sub1.idempotentReplay, false);

  const subReplay = await service.submitSession(candidate, {
    applicationInstanceId: INSTANCE_ID,
    sessionId: started.sessionId,
    idempotencyKey: 'cbt-submit-1'
  });
  assert.equal(subReplay.idempotentReplay, true);
  assert.equal(subReplay.receiptHash, sub1.receiptHash);

  // Conflicting idempotency key after submission throws 409
  await assert.rejects(
    () => service.submitSession(candidate, {
      applicationInstanceId: INSTANCE_ID,
      sessionId: started.sessionId,
      idempotencyKey: 'cbt-submit-DIFFERENT'
    }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'CONFLICT' && err.httpStatus === 409
  );

  // Subjective moderation & publication
  const pub = await service.markAndPublishResults(hod2, {
    applicationInstanceId: INSTANCE_ID,
    examId: exam.id,
    subjectiveGrades: [{ submissionId: sub1.submissionId, subjectiveAwarded: 4, rubricNotes: 'Good explanation' }],
    publish: true
  });
  assert.equal(pub.published, true);
  assert.equal(pub.candidateCount, 1);
});
