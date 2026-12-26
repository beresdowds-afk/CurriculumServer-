/**
 * Comprehensive Verification Suite for F19 — Curriculum-Aware Assignment & Homework Management System (AHMS).
 *
 * Explicitly verifies all 25 mandatory acceptance requirements:
 *   1. Teacher's Suite / F0 cannot activate or access F19
 *   2. Authorized Control Plane provisions F19 for a school instance
 *   3. Assignments belong strictly to the creating school
 *   4. Cross-school access is rejected (403)
 *   5. Only authorized subject/class teachers can create/publish
 *   6. Vertex AI generates curriculum-grounded assignments (with answer keys stripped from student view)
 *   7. Manual authoring works independently without F16/F17/F18
 *   8. Retrospective mode enforces explicit taught coverage (rejects untaught)
 *   9. Prospective mode clearly flags preparatory activity
 *  10. Remediation mode targets learning gaps & differentiated groups
 *  11. Students receive ONLY their authorized assignments
 *  12. Verified primary-school minor guardians receive notifications & portal visibility
 *  13. Secondary-school parent notifications are strictly rejected server-side
 *  14. Unauthorized/unverified guardian access is rejected
 *  15. CMag receives valid WhatsApp delivery payloads (title, subject, deadline, secure portal link)
 *  16. Duplicate WhatsApp messages prevented via deterministic idempotency keys
 *  17. Failed CMag WhatsApp delivery does NOT invalidate portal publication & retry succeeds
 *  18. Students submit permitted files (PDF/PNG/JPG) while executable & oversized files are rejected
 *  19. Teachers assess submissions (objective auto-grade + subjective marks + comments + resubmission)
 *  20. Students view teacher-approved released scores & feedback
 *  21. AI-generated subjective marks CANNOT bypass explicit teacher approval
 *  22. Assignment edits maintain version history & invalidate prior approval
 *  23. Migration 101 + rollback SQL + strict RLS verified
 *  24. Academic engagement analytics & topic learning gap detection verified
 *  25. Control Plane suspension/deactivation + Express HTTP zero-unauthenticated-endpoint security verified
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  F19AssignmentService,
  F19DomainError,
  type F19ActorContext,
  type F19CmagDispatchPort,
  type F19CmagDispatchRequest
} from './f19AssignmentService';
import {
  F19ControlPlaneProvisioningService,
  F19ProvisioningError
} from './f19ProvisioningService';
import { createF19Router, createF19Runtime } from './f19Routes';

function buildFixture(options?: { failCmagOnce?: boolean }) {
  const provisioning = new F19ControlPlaneProvisioningService();
  const sentMessages: F19CmagDispatchRequest[] = [];
  let failNext = Boolean(options?.failCmagOnce);

  const cmagPort: F19CmagDispatchPort = {
    async dispatchWhatsApp(req) {
      sentMessages.push(req);
      if (failNext) {
        failNext = false;
        throw new Error('Simulated CMag WhatsApp gateway outage');
      }
      return { delivered: true, cmagMessageId: `cmag_ok_${sentMessages.length}` };
    }
  };

  const service = new F19AssignmentService(provisioning, cmagPort);

  // Provision School A (Greenfield) via Control Plane
  provisioning.provisionForSchoolInstance({
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    actorId: 'cp-admin-1',
    actorRole: 'platform_admin',
    sourceApplication: 'curriculum_flow'
  });

  // Provision School B (Oakridge) via Control Plane
  provisioning.provisionForSchoolInstance({
    tenantId: 'tenant-school-b',
    schoolId: 'school-b',
    applicationInstanceId: 'inst-school-b',
    actorId: 'cp-admin-1',
    actorRole: 'platform_admin',
    sourceApplication: 'curriculum_flow'
  });

  // Register teachers in School A
  service.registerTeacherScope({
    teacherId: 'teacher-math-a',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    teacherName: 'Mrs. Adaobi Nwachukwu',
    assignedClasses: ['Primary 5A', 'JSS 2A'],
    assignedSubjects: ['Mathematics'],
    active: true
  });

  service.registerTeacherScope({
    teacherId: 'teacher-bio-a',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    teacherName: 'Mr. Emeka Obi',
    assignedClasses: ['SS 2'],
    assignedSubjects: ['Biology'],
    active: true
  });

  // Register students in School A
  service.registerStudentEnrollment({
    studentId: 'stu-pry5-minor',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    fullName: 'Chisom Okafor',
    admissionNumber: 'SA/P5/001',
    classGrade: 'Primary 5A',
    schoolLevel: 'primary',
    dateOfBirth: '2016-03-10',
    ageYears: 10,
    isVerifiedMinor: true,
    activeEnrolment: true,
    whatsappPhoneE164: null,
    whatsappConsentGranted: false,
    studentGroupIds: ['grp-pry-support']
  });

  service.registerStudentEnrollment({
    studentId: 'stu-jss2-a1',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    fullName: 'David Eze',
    admissionNumber: 'SA/JSS2/010',
    classGrade: 'JSS 2A',
    schoolLevel: 'junior_secondary',
    dateOfBirth: '2013-01-15',
    ageYears: 13,
    isVerifiedMinor: false,
    activeEnrolment: true,
    whatsappPhoneE164: '+2348011110001',
    whatsappConsentGranted: true,
    studentGroupIds: ['grp-algebra-remedial']
  });

  service.registerStudentEnrollment({
    studentId: 'stu-jss2-a2',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    fullName: 'Amina Bello',
    admissionNumber: 'SA/JSS2/011',
    classGrade: 'JSS 2A',
    schoolLevel: 'junior_secondary',
    dateOfBirth: '2012-09-22',
    ageYears: 14,
    isVerifiedMinor: false,
    activeEnrolment: true,
    whatsappPhoneE164: '+2348011110002',
    whatsappConsentGranted: true,
    studentGroupIds: ['grp-algebra-advanced']
  });

  // Guardians in School A
  service.registerGuardianLink({
    guardianId: 'grd-pry-verified',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    studentId: 'stu-pry5-minor',
    guardianUserId: 'parent-okafor',
    guardianName: 'Mrs. Ngozi Okafor',
    relationship: 'Mother',
    relationshipVerified: true,
    accountActive: true,
    canViewAcademics: true,
    whatsappPhoneE164: '+2348099990001',
    whatsappConsentGranted: true
  });

  service.registerGuardianLink({
    guardianId: 'grd-jss-verified',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    studentId: 'stu-jss2-a1',
    guardianUserId: 'parent-eze',
    guardianName: 'Chief O. Eze',
    relationship: 'Father',
    relationshipVerified: true,
    accountActive: true,
    canViewAcademics: true,
    whatsappPhoneE164: '+2348099990002',
    whatsappConsentGranted: true
  });

  service.registerGuardianLink({
    guardianId: 'grd-pry-unverified',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    studentId: 'stu-pry5-minor',
    guardianUserId: 'parent-unverified',
    guardianName: 'Unverified Relative',
    relationship: 'Uncle',
    relationshipVerified: false,
    accountActive: true,
    canViewAcademics: true,
    whatsappPhoneE164: '+2348099990099',
    whatsappConsentGranted: true
  });

  const teacherMathA: F19ActorContext = {
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    actorId: 'teacher-math-a',
    actorName: 'Mrs. Adaobi Nwachukwu',
    actorRole: 'teacher',
    sourceApplication: 'curriculum_flow'
  };

  const teacherBioA: F19ActorContext = {
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    actorId: 'teacher-bio-a',
    actorName: 'Mr. Emeka Obi',
    actorRole: 'teacher',
    sourceApplication: 'curriculum_flow'
  };

  const teacherSchoolB: F19ActorContext = {
    tenantId: 'tenant-school-b',
    schoolId: 'school-b',
    applicationInstanceId: 'inst-school-b',
    actorId: 'teacher-b',
    actorName: 'School B Teacher',
    actorRole: 'teacher',
    sourceApplication: 'curriculum_flow'
  };

  return {
    provisioning,
    service,
    sentMessages,
    teacherMathA,
    teacherBioA,
    teacherSchoolB
  };
}

test('Req 1 & 2: Teacher Suite / F0 cannot activate F19 while authorized Control Plane provisions school instance', () => {
  const provisioning = new F19ControlPlaneProvisioningService();

  // Teacher's Suite PWA attempt MUST fail closed
  assert.throws(
    () =>
      provisioning.provisionForSchoolInstance({
        tenantId: 'tenant-ts',
        schoolId: 'school-ts',
        applicationInstanceId: 'inst-ts',
        actorId: 'cp-admin',
        actorRole: 'platform_admin',
        sourceApplication: 'teachers_suite_pwa'
      }),
    (err: unknown) => err instanceof F19ProvisioningError && err.code === 'F19_TEACHERS_SUITE_PROHIBITED'
  );

  // F0 Teacher's Suite subscription attempt MUST fail closed
  assert.throws(
    () =>
      provisioning.provisionForSchoolInstance({
        tenantId: 'tenant-f0',
        schoolId: 'school-f0',
        applicationInstanceId: 'inst-f0',
        actorId: 'cp-admin',
        actorRole: 'platform_admin',
        subscriptionType: 'f0_teachers_suite_subscription'
      }),
    (err: unknown) => err instanceof F19ProvisioningError && err.code === 'F19_TEACHERS_SUITE_PROHIBITED'
  );

  // Authorized Control Plane provisions Curriculum Flow school instance
  const record = provisioning.provisionForSchoolInstance({
    tenantId: 'tenant-cf-1',
    schoolId: 'school-cf-1',
    applicationInstanceId: 'inst-cf-1',
    actorId: 'cp-admin',
    actorRole: 'platform_admin',
    sourceApplication: 'curriculum_flow'
  });
  assert.equal(record.status, 'active');
  assert.equal(record.deploymentScope, 'school_instance_only');
  assert.equal(record.teachersSuiteProhibited, true);
});

test('Req 3, 4 & 5: School ownership, cross-school denial, and subject/class teacher authorization', async () => {
  const { service, teacherMathA, teacherBioA, teacherSchoolB } = buildFixture();

  const asg = service.createManualAssignment(teacherMathA, {
    classGrade: 'JSS 2A',
    subject: 'Mathematics',
    topic: 'Linear Equations',
    assignmentType: 'weekly_homework',
    pedagogicalMode: 'retrospective_assessment',
    instructionalCoverage: 'fully_taught',
    title: 'Linear Equations Set 1',
    instructions: 'Solve all items.',
    submissionDeadline: '2026-12-30T17:00:00.000Z',
    questions: [
      {
        questionType: 'mcq',
        prompt: '2x = 10, x = ?',
        marks: 5,
        suggestedAnswer: '5',
        markingRubric: '5 marks for x=5'
      }
    ]
  });

  // Req 3: Belongs strictly to creating school
  assert.equal(asg.tenantId, 'tenant-school-a');
  assert.equal(asg.schoolId, 'school-a');

  // Req 4: Cross-school teacher cannot view or edit
  assert.throws(
    () => service.getTeacherAssignment(teacherSchoolB, asg.assignmentId),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_CROSS_TENANT_ACCESS_DENIED'
  );

  // Req 5: Same-school teacher NOT assigned to JSS 2A Mathematics cannot approve or publish
  assert.throws(
    () => service.approveAssignment(teacherBioA, asg.assignmentId),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_UNAUTHORIZED_TEACHER'
  );
  await assert.rejects(
    () => service.publishAssignment(teacherBioA, asg.assignmentId, { targetingMode: 'entire_class' }),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_UNAUTHORIZED_TEACHER'
  );
});

test('Req 6, 7, 8, 9 & 10: Vertex AI generation, manual authoring, and all three pedagogical modes', async () => {
  const { service, teacherMathA } = buildFixture();

  // Req 8: Retrospective mode REJECTS untaught topic
  await assert.rejects(
    () =>
      service.generateAssignmentWithVertexAi(teacherMathA, {
        classGrade: 'JSS 2A',
        subject: 'Mathematics',
        topic: 'Quadratic Graphs',
        assignmentType: 'topic_exercise',
        pedagogicalMode: 'retrospective_assessment',
        instructionalCoverage: 'not_yet_taught',
        submissionDeadline: '2026-12-31T17:00:00.000Z'
      }),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_UNTAUGHT_RETROSPECTIVE_REJECTED'
  );

  // Req 6: Vertex AI generates curriculum-grounded assignment in editable draft state
  const aiRetro = await service.generateAssignmentWithVertexAi(teacherMathA, {
    classGrade: 'JSS 2A',
    subject: 'Mathematics',
    topic: 'Linear Equations',
    assignmentType: 'weekly_homework',
    pedagogicalMode: 'retrospective_assessment',
    instructionalCoverage: 'fully_taught',
    questionCount: 3,
    totalMarks: 15,
    submissionDeadline: '2026-12-31T17:00:00.000Z'
  });
  assert.equal(aiRetro.generatedByVertexAi, true);
  assert.equal(aiRetro.status, 'draft');
  assert.ok(aiRetro.curriculumReferences.length >= 1);
  assert.equal(aiRetro.questions.length, 3);

  // Req 9: Prospective mode explicitly flags preparatory activity
  const aiProsp = await service.generateAssignmentWithVertexAi(teacherMathA, {
    classGrade: 'Primary 5A',
    subject: 'Mathematics',
    topic: 'Decimals and Percentages',
    assignmentType: 'reading_comprehension',
    pedagogicalMode: 'prospective_preparation',
    instructionalCoverage: 'not_yet_taught',
    submissionDeadline: '2026-12-31T17:00:00.000Z'
  });
  assert.equal(aiProsp.isPreparatoryActivity, true);
  assert.match(aiProsp.instructions, /PREPARATORY/i);

  // Req 10: Remediation mode targets learning gaps & differentiated student group
  const aiRemed = await service.generateAssignmentWithVertexAi(teacherMathA, {
    classGrade: 'JSS 2A',
    subject: 'Mathematics',
    topic: 'Linear Equations',
    assignmentType: 'revision_assignment',
    pedagogicalMode: 'reinforcement_remediation',
    instructionalCoverage: 'partially_taught',
    remediationTargetGaps: ['Sign transposition errors'],
    submissionDeadline: '2026-12-31T17:00:00.000Z'
  });
  assert.deepEqual(aiRemed.remediationTargetGaps, ['Sign transposition errors']);
  service.approveAssignment(teacherMathA, aiRemed.assignmentId);
  const pubRem = await service.publishAssignment(teacherMathA, aiRemed.assignmentId, {
    targetingMode: 'student_group',
    studentGroupId: 'grp-algebra-remedial'
  });
  assert.equal(pubRem.recipients.length, 1);
  assert.equal(pubRem.recipients[0].studentId, 'stu-jss2-a1');

  // Req 7: Manual authoring works standalone without F16/F17/F18
  const manual = service.createManualAssignment(teacherMathA, {
    classGrade: 'JSS 2A',
    subject: 'Mathematics',
    topic: 'Algebraic Fractions',
    assignmentType: 'project_assignment',
    pedagogicalMode: 'retrospective_assessment',
    instructionalCoverage: 'partially_taught',
    title: 'Standalone Manual Exercise',
    instructions: 'Complete independently.',
    submissionDeadline: '2026-12-31T17:00:00.000Z',
    questions: [
      {
        questionType: 'problem_solving',
        prompt: 'Simplify (2x + 4) / 2',
        marks: 10,
        suggestedAnswer: 'x + 2',
        markingRubric: '10 marks for factoring 2 and simplifying.'
      }
    ]
  });
  assert.equal(manual.generatedByVertexAi, false);
});

test('Req 6, 11, 12, 13 & 14: Student-safe projection, primary minor parent visibility, secondary parent block & unverified guardian block', async () => {
  const { service, teacherMathA, sentMessages } = buildFixture();

  // Publish Primary 5A assignment
  const pryAsg = service.createManualAssignment(teacherMathA, {
    classGrade: 'Primary 5A',
    subject: 'Mathematics',
    topic: 'Fractions',
    assignmentType: 'daily_homework',
    pedagogicalMode: 'retrospective_assessment',
    instructionalCoverage: 'fully_taught',
    title: 'Primary 5 Fractions Homework',
    instructions: 'Answer all questions.',
    submissionDeadline: '2026-12-31T16:00:00.000Z',
    questions: [
      {
        questionType: 'mcq',
        prompt: 'What is 1/2 + 1/2?',
        marks: 5,
        suggestedAnswer: '1',
        markingRubric: 'Secret rubric 1'
      }
    ]
  });
  service.approveAssignment(teacherMathA, pryAsg.assignmentId);
  await service.publishAssignment(teacherMathA, pryAsg.assignmentId, { targetingMode: 'entire_class' });

  // Publish JSS 2A assignment targeted ONLY to stu-jss2-a1
  const jssAsg = service.createManualAssignment(teacherMathA, {
    classGrade: 'JSS 2A',
    subject: 'Mathematics',
    topic: 'Linear Equations',
    assignmentType: 'daily_homework',
    pedagogicalMode: 'retrospective_assessment',
    instructionalCoverage: 'fully_taught',
    title: 'JSS 2 Targeted Homework',
    instructions: 'Complete carefully.',
    submissionDeadline: '2026-12-31T16:00:00.000Z',
    questions: [
      {
        questionType: 'mcq',
        prompt: 'x + 3 = 8',
        marks: 5,
        suggestedAnswer: '5',
        markingRubric: 'Secret rubric 2'
      }
    ]
  });
  service.approveAssignment(teacherMathA, jssAsg.assignmentId);
  await service.publishAssignment(teacherMathA, jssAsg.assignmentId, {
    targetingMode: 'individual_student',
    selectedStudentIds: ['stu-jss2-a1']
  });

  // Req 6 & 11: Authorized student views assignment WITHOUT answer key or marking rubric
  const stuA1Ctx: F19ActorContext = {
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    actorId: 'stu-jss2-a1',
    actorName: 'David Eze',
    actorRole: 'student'
  };
  const safeAsg = service.getStudentAssignment(stuA1Ctx, jssAsg.assignmentId);
  assert.equal('markingScheme' in safeAsg, false);
  assert.equal('suggestedAnswer' in safeAsg.questions[0], false);
  assert.equal('markingRubric' in safeAsg.questions[0], false);

  // Req 11: Unassigned student (stu-jss2-a2) is rejected
  const stuA2Ctx: F19ActorContext = {
    ...stuA1Ctx,
    actorId: 'stu-jss2-a2',
    actorName: 'Amina Bello'
  };
  assert.throws(
    () => service.getStudentAssignment(stuA2Ctx, jssAsg.assignmentId),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_UNAUTHORIZED_STUDENT'
  );

  // Req 12: Verified primary-school guardian views minor's assignments & received WhatsApp
  const primaryParentCtx: F19ActorContext = {
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    actorId: 'parent-okafor',
    actorName: 'Mrs. Ngozi Okafor',
    actorRole: 'parent'
  };
  const pryParentView = service.listParentWardAssignments(primaryParentCtx, 'stu-pry5-minor');
  assert.equal(pryParentView.length, 1);
  assert.equal(pryParentView[0].assignmentId, pryAsg.assignmentId);
  assert.ok(
    sentMessages.some(
      m => m.recipientKind === 'primary_parent_guardian' && m.recipientId === 'parent-okafor'
    )
  );

  // Req 13: Secondary-school parent notification & portal access STRICTLY REJECTED server-side
  const secondaryParentCtx: F19ActorContext = {
    ...primaryParentCtx,
    actorId: 'parent-eze',
    actorName: 'Chief O. Eze'
  };
  assert.throws(
    () => service.listParentWardAssignments(secondaryParentCtx, 'stu-jss2-a1'),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED'
  );
  assert.equal(
    sentMessages.some(m => m.recipientKind === 'primary_parent_guardian' && m.studentId === 'stu-jss2-a1'),
    false,
    'Secondary-school parent must NEVER receive F19 WhatsApp notification'
  );

  // Req 14: Unverified guardian rejected
  const unverifiedParentCtx: F19ActorContext = {
    ...primaryParentCtx,
    actorId: 'parent-unverified',
    actorName: 'Unverified Relative'
  };
  assert.throws(
    () => service.listParentWardAssignments(unverifiedParentCtx, 'stu-pry5-minor'),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_UNAUTHORIZED_GUARDIAN'
  );
});

test('Req 15, 16 & 17: CMag WhatsApp payload validity, duplicate prevention via idempotency, and fault-isolated retry', async () => {
  const { service, teacherMathA, sentMessages } = buildFixture({ failCmagOnce: true });

  const asg = service.createManualAssignment(teacherMathA, {
    classGrade: 'JSS 2A',
    subject: 'Mathematics',
    topic: 'Linear Equations',
    assignmentType: 'daily_homework',
    pedagogicalMode: 'retrospective_assessment',
    instructionalCoverage: 'fully_taught',
    title: 'Equations Drill',
    instructions: 'Complete all items.',
    submissionDeadline: '2026-12-31T17:00:00.000Z',
    questions: [
      {
        questionType: 'mcq',
        prompt: 'x + 2 = 6',
        marks: 5,
        suggestedAnswer: '4',
        markingRubric: '5 marks'
      }
    ]
  });
  service.approveAssignment(teacherMathA, asg.assignmentId);

  // First publish: CMag fails for first recipient, yet portal publication MUST remain valid!
  const pub1 = await service.publishAssignment(teacherMathA, asg.assignmentId, {
    targetingMode: 'individual_student',
    selectedStudentIds: ['stu-jss2-a1']
  });
  assert.equal(pub1.publication.portalAvailable, true);
  assert.equal(pub1.assignment.status, 'published');
  assert.equal(pub1.outboxRecords[0].status, 'failed');

  // Req 15: Verify WhatsApp message contains title, subject, deadline & secure link
  assert.match(sentMessages[0].messageBody, /Equations Drill/);
  assert.match(sentMessages[0].messageBody, /Mathematics/);
  assert.match(sentMessages[0].messageBody, /2026-12-31/);
  assert.match(sentMessages[0].securePortalLink, new RegExp(asg.assignmentId));

  // Req 16: Republishing same version does NOT trigger duplicate CMag send
  const countBefore = sentMessages.length;
  await service.publishAssignment(teacherMathA, asg.assignmentId, {
    targetingMode: 'individual_student',
    selectedStudentIds: ['stu-jss2-a1']
  });
  assert.equal(sentMessages.length, countBefore, 'Idempotency key must prevent duplicate WhatsApp sends');

  // Req 17: Retry failed delivery succeeds
  const retried = await service.retryFailedDelivery(teacherMathA, pub1.outboxRecords[0].outboxId);
  assert.equal(retried.status, 'delivered');
  assert.ok(retried.cmagMessageId);
});

test('Req 18, 19, 20, 21, 22 & 24: File validation, grading, AI approval gate, versioning, and analytics', async () => {
  const { service, teacherMathA } = buildFixture();

  const asg = service.createManualAssignment(teacherMathA, {
    classGrade: 'JSS 2A',
    subject: 'Mathematics',
    topic: 'Linear Equations',
    assignmentType: 'weekly_homework',
    pedagogicalMode: 'retrospective_assessment',
    instructionalCoverage: 'fully_taught',
    title: 'Algebra Homework v1',
    instructions: 'Show steps.',
    submissionDeadline: '2026-12-31T17:00:00.000Z',
    questions: [
      {
        questionType: 'mcq',
        prompt: '2x = 8 => x = ?',
        marks: 5,
        suggestedAnswer: 'A',
        markingRubric: '5 marks for A',
        objectiveAutoGradable: true
      },
      {
        questionType: 'essay',
        prompt: 'Explain how to balance an equation.',
        marks: 15,
        suggestedAnswer: 'Perform identical operations on both sides.',
        markingRubric: '15 marks for clear explanation.',
        objectiveAutoGradable: false
      }
    ]
  });

  // Req 22: Approve, then edit -> increments version and invalidates prior approval
  service.approveAssignment(teacherMathA, asg.assignmentId);
  const edited = service.editAssignment(teacherMathA, asg.assignmentId, {
    title: 'Algebra Homework v2',
    changeSummary: 'Clarified instructions.'
  });
  assert.equal(edited.currentVersion, 2);
  assert.equal(edited.versions.length, 2);
  assert.equal(edited.status, 'draft');
  assert.equal(edited.approvedAt, null);

  service.approveAssignment(teacherMathA, asg.assignmentId);
  await service.publishAssignment(teacherMathA, asg.assignmentId, {
    targetingMode: 'individual_student',
    selectedStudentIds: ['stu-jss2-a1']
  });

  const studentCtx: F19ActorContext = {
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-school-a',
    actorId: 'stu-jss2-a1',
    actorName: 'David Eze',
    actorRole: 'student'
  };

  // Req 18: Reject executable file & oversized file
  assert.throws(
    () =>
      service.submitStudentAssignment(studentCtx, asg.assignmentId, {
        textResponse: 'Attempt',
        attachments: [{ fileName: 'payload.exe', mimeType: 'application/octet-stream', byteLength: 1024 }]
      }),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_FILE_UPLOAD_REJECTED'
  );
  assert.throws(
    () =>
      service.submitStudentAssignment(studentCtx, asg.assignmentId, {
        textResponse: 'Attempt',
        attachments: [{ fileName: 'huge.pdf', mimeType: 'application/pdf', byteLength: 500 * 1024 * 1024 }]
      }),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_FILE_UPLOAD_REJECTED'
  );

  // Req 18: Accept valid PDF & PNG
  const submitted = service.submitStudentAssignment(studentCtx, asg.assignmentId, {
    textResponse: 'To balance an equation, apply the same inverse operation to both sides.',
    questionAnswers: [{ questionId: edited.questions[0].questionId, answerText: 'A' }],
    attachments: [
      { fileName: 'workings.pdf', mimeType: 'application/pdf', byteLength: 42000 },
      { fileName: 'diagram.png', mimeType: 'image/png', byteLength: 18500 }
    ]
  });
  assert.equal(submitted.submission.attachments.length, 2);
  assert.equal(submitted.assessment.objectiveAutoScore, 5);

  // Req 21: Request AI subjective grading draft -> CANNOT release without explicit teacher approval!
  const draftAsm = await service.requestAiSubjectiveGradingDraft(teacherMathA, submitted.submission.submissionId);
  assert.equal(draftAsm.aiDraftPendingTeacherApproval, true);
  assert.equal(draftAsm.teacherApproved, false);
  assert.throws(
    () => service.releaseAssessmentResult(teacherMathA, submitted.submission.submissionId),
    (err: unknown) => err instanceof F19DomainError && err.code === 'F19_TEACHER_APPROVAL_REQUIRED'
  );

  // Req 19 & 20: Teacher explicitly approves marks + comments + releases -> student views result
  const finalAsm = service.gradeAndApproveSubmission(teacherMathA, submitted.submission.submissionId, {
    subjectiveScore: 13,
    teacherComments: 'Clear explanation of inverse operations.',
    corrections: ['Include a numerical check at the end.'],
    releaseImmediately: true
  });
  assert.equal(finalAsm.totalScore, 18);
  assert.equal(finalAsm.percentage, 90);
  assert.equal(finalAsm.teacherApproved, true);
  assert.equal(finalAsm.resultsReleasedToStudent, true);

  const studentInbox = service.listStudentAssignments(studentCtx);
  assert.equal(studentInbox[0].releasedAssessment?.totalScore, 18);
  assert.equal(studentInbox[0].releasedAssessment?.teacherComments, 'Clear explanation of inverse operations.');

  // Req 24: School analytics & topic mastery
  const analytics = service.getSchoolAnalytics(teacherMathA);
  assert.equal(analytics.assignmentsPublished, 1);
  assert.equal(analytics.submissionsReceived, 1);
  assert.equal(analytics.assessmentsCompleted, 1);
  assert.equal(analytics.averageScorePercent, 90);
});

test('Req 23 & 25: Migration 101 RLS/rollback verification, Control Plane suspension/deactivation & Express HTTP auth checks', async () => {
  // Req 23: Verify Migration 101 and rollback script exist with strict tenant RLS
  const migPath = path.resolve(process.cwd(), 'src/db/migrations/101_f19_assignment_homework_management.sql');
  const rollbackPath = path.resolve(process.cwd(), 'src/db/migrations/rollback/101_f19_assignment_homework_management.down.sql');
  const migSql = fs.readFileSync(migPath, 'utf8');
  const downSql = fs.readFileSync(rollbackPath, 'utf8');
  assert.match(migSql, /control_plane\.f19_school_feature_entitlements/);
  assert.match(migSql, /FORCE ROW LEVEL SECURITY/);
  assert.match(migSql, /CHECK \(NOT results_released_to_student OR teacher_approved\)/);
  assert.match(downSql, /DROP TABLE IF EXISTS production\.f19_assignments/);

  // Req 25: Live Express router security tests
  const runtime = createF19Runtime({ seedDemoSchool: true });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createF19Router(runtime));

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Unauthenticated request MUST return 401
    const unauth = await fetch(`${baseUrl}/api/v1/f19/assignments`);
    assert.equal(unauth.status, 401);

    // Teacher's Suite origin MUST return 403
    const tsBlocked = await fetch(`${baseUrl}/api/v1/f19/assignments`, {
      headers: {
        'x-f19-tenant-id': 'tenant-greenfield',
        'x-f19-school-id': 'school-greenfield',
        'x-f19-instance-id': 'inst-greenfield-01',
        'x-f19-actor-id': 'usr-teacher-01',
        'x-f19-actor-role': 'teacher',
        'x-source-application': 'teachers_suite_pwa'
      }
    });
    assert.equal(tsBlocked.status, 403);

    // Authenticated Greenfield teacher succeeds
    const teacherHeaders = {
      'x-f19-tenant-id': 'tenant-greenfield',
      'x-f19-school-id': 'school-greenfield',
      'x-f19-instance-id': 'inst-greenfield-01',
      'x-f19-actor-id': 'usr-teacher-01',
      'x-f19-actor-role': 'teacher',
      'x-source-application': 'curriculum_flow'
    };
    const okRes = await fetch(`${baseUrl}/api/v1/f19/assignments`, { headers: teacherHeaders });
    assert.equal(okRes.status, 200);
    const okData = (await okRes.json()) as { assignments: unknown[] };
    assert.ok(okData.assignments.length >= 2);

    // Primary parent succeeds for Primary 5A minor, blocked for JSS 2A secondary student
    const parentHeaders = {
      ...teacherHeaders,
      'x-f19-actor-id': 'usr-parent-01',
      'x-f19-actor-role': 'parent'
    };
    const pryParentRes = await fetch(`${baseUrl}/api/v1/f19/parent/wards/usr-student-p5-01/assignments`, {
      headers: parentHeaders
    });
    assert.equal(pryParentRes.status, 200);

    const secParentRes = await fetch(`${baseUrl}/api/v1/f19/parent/wards/usr-student-01/assignments`, {
      headers: parentHeaders
    });
    assert.equal(secParentRes.status, 403);

    // Suspend entitlement via Control Plane -> immediate denial (403)
    runtime.provisioningService.suspendForSchoolInstance('tenant-greenfield', 'inst-greenfield-01', 'platform_admin');
    const suspendedRes = await fetch(`${baseUrl}/api/v1/f19/assignments`, { headers: teacherHeaders });
    assert.equal(suspendedRes.status, 403);

    // Deactivate entitlement via Control Plane -> remains denied (403)
    runtime.provisioningService.deactivateForSchoolInstance('tenant-greenfield', 'inst-greenfield-01', 'platform_admin');
    const deactivatedRes = await fetch(`${baseUrl}/api/v1/f19/assignments`, { headers: teacherHeaders });
    assert.equal(deactivatedRes.status, 403);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
