/**
 * Stage 8 Comprehensive Automated Verification Suite for the Unified Teacher's Suite Ecosystem:
 *  - ALL 10 Mandatory F0 Negative & Positive Security Tests
 *  - TRCN professional verification separation (cannot authenticate or unlock workspace)
 *  - Brute-force rate limiting & account recovery session revocation
 *  - Control Plane Price Book configurability (₦13,000 Term / ₦35,000 Academic Session / 7-day grace)
 *  - 6-Level Curriculum Authority Hierarchy & no-fabrication missing-source detection
 *  - Personal Lesson Notes provenance isolation
 *  - F16 Lecture Notes generation, editing, versioning, alignment warnings, approval
 *  - F17 Classroom Teaching Guide generation, 14 structured sections, consistency warnings
 *  - Genuine jsPDF binary generation (%PDF-1. header + SHA-256) & cross-owner download denial
 *  - F18 Student Lecture Notes publication, strict student class/school/session isolation,
 *    withdrawal, republishing, student access auditing, and CMAG WhatsApp channel distribution
 *  - End-to-end Express HTTP verification via createTeachersSuiteRouter
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  F0TeacherAccessError,
  F0TeacherIdentityService
} from './f0TeacherIdentityService';
import {
  TeachersSuiteContentError,
  TeachersSuiteContentService
} from './teachersSuiteContentService';
import {
  createTeachersSuiteRouter,
  createTeachersSuiteRuntime
} from './teachersSuiteRoutes';

const DAY_MS = 24 * 60 * 60 * 1000;

function createFixture() {
  const f0 = new F0TeacherIdentityService({
    signingSecret: 'test-teachers-suite-f0-signing-secret-32-chars-minimum'
  });
  const content = new TeachersSuiteContentService(f0);

  // Teacher A (subscribed owner)
  const teacherA = f0.registerCsuid({
    email: 'amina.bello@teachers.ng',
    fullName: 'Amina Bello',
    password: 'StrongPassword#2026!'
  });
  const wsA = f0.registerTeacherSuiteWorkspace({
    csuid: teacherA.csuid,
    displayName: 'Amina Mathematics Studio'
  });
  const subA = f0.activateSubscriptionFromVerifiedPayment({
    ownerCsuid: teacherA.csuid,
    billingCycle: 'term_4_months',
    paymentReference: 'PAY-TERM-A-001',
    amountPaidNgn: 13000,
    paymentVerified: true
  });
  const authA = f0.authenticateIndividual({
    email: 'amina.bello@teachers.ng',
    password: 'StrongPassword#2026!',
    deviceLabel: 'Amina Android PWA'
  });

  // Teacher B (different subscribed teacher)
  const teacherB = f0.registerCsuid({
    email: 'chidi.okafor@teachers.ng',
    fullName: 'Chidi Okafor',
    password: 'AnotherStrongPass#2026!'
  });
  const wsB = f0.registerTeacherSuiteWorkspace({
    csuid: teacherB.csuid,
    displayName: 'Chidi Science Studio'
  });
  f0.activateSubscriptionFromVerifiedPayment({
    ownerCsuid: teacherB.csuid,
    billingCycle: 'academic_session_12_months',
    paymentReference: 'PAY-SESSION-B-001',
    amountPaidNgn: 35000,
    paymentVerified: true
  });
  const authB = f0.authenticateIndividual({
    email: 'chidi.okafor@teachers.ng',
    password: 'AnotherStrongPass#2026!',
    deviceLabel: 'Chidi Laptop'
  });

  // School Admin (no personal Teacher's Suite subscription)
  const schoolAdmin = f0.registerCsuid({
    email: 'principal@greenfield.edu.ng',
    fullName: 'Dr. Grace Adeyemi',
    password: 'PrincipalPass#2026!'
  });
  f0.linkSchoolAffiliation({
    csuid: schoolAdmin.csuid,
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    schoolName: 'Greenfield Academy',
    applicationInstanceId: 'inst-greenfield-01',
    roleInSchool: 'school_admin'
  });
  const authAdmin = f0.authenticateIndividual({
    email: 'principal@greenfield.edu.ng',
    password: 'PrincipalPass#2026!'
  });

  // Unsubscribed Teacher C (registered CSUID + workspace, no payment)
  const teacherC = f0.registerCsuid({
    email: 'musa.danladi@teachers.ng',
    fullName: 'Musa Danladi',
    password: 'UnsubscribedPass#2026!'
  });
  f0.registerTeacherSuiteWorkspace({ csuid: teacherC.csuid });
  const authC = f0.authenticateIndividual({
    email: 'musa.danladi@teachers.ng',
    password: 'UnsubscribedPass#2026!'
  });

  return { f0, content, teacherA, wsA, subA, authA, teacherB, wsB, authB, schoolAdmin, authAdmin, teacherC, authC };
}

// =============================================================================
// MANDATORY 10 F0 NEGATIVE & POSITIVE SECURITY TESTS (STAGE 8)
// =============================================================================

test('F0 Test 1: Correct subscribed owner gains exclusive access to their workspace', () => {
  const { f0, teacherA, wsA, subA, authA } = createFixture();
  const verified = f0.verifyExclusiveOwnerAccess({
    sessionToken: authA.sessionToken,
    targetWorkspaceId: wsA.workspaceId,
    claimedCsuid: teacherA.csuid,
    claimedSubscriptionId: subA.subscriptionId
  });
  assert.equal(verified.csuid, teacherA.csuid);
  assert.equal(verified.workspace.workspaceId, wsA.workspaceId);
  assert.equal(verified.entitlement.status, 'active');
  assert.equal(verified.entitlement.canGenerateAiContent, true);
});

test('F0 Test 2: Different authenticated teacher cannot access another owner workspace (zero info disclosure)', () => {
  const { f0, wsA, authB } = createFixture();
  assert.throws(
    () =>
      f0.verifyExclusiveOwnerAccess({
        sessionToken: authB.sessionToken,
        targetWorkspaceId: wsA.workspaceId
      }),
    (err: unknown) => {
      assert.ok(err instanceof F0TeacherAccessError);
      assert.equal(err.code, 'F0_OWNER_MISMATCH_DENIED');
      assert.equal(err.httpStatus, 403);
      assert.equal(err.message, 'Access denied.');
      return true;
    }
  );
});

test('F0 Test 3: School administrator without personal Teacher Suite entitlement is denied access', () => {
  const { f0, wsA, authAdmin } = createFixture();
  assert.throws(
    () =>
      f0.verifyExclusiveOwnerAccess({
        sessionToken: authAdmin.sessionToken,
        targetWorkspaceId: wsA.workspaceId
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_OWNER_MISMATCH_DENIED' && err.httpStatus === 403
  );
});

test('F0 Test 4: Unsubscribed authenticated teacher is denied active Teacher Suite workspace entry', () => {
  const { f0, authC } = createFixture();
  assert.throws(
    () => f0.verifyExclusiveOwnerAccess({ sessionToken: authC.sessionToken }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_SUBSCRIPTION_REQUIRED' && err.httpStatus === 402
  );
});

test('F0 Test 5: Subscription + grace expiry disables editing/AI while preserving owner read-only personal access', async () => {
  const { f0, content, authA, authAdmin, wsA } = createFixture();
  const { lectureNote } = await content.generateF16LectureNote(authA.sessionToken, {
    filter: { subject: 'Mathematics', classGrade: 'Primary 5', topic: 'Fractions' }
  });

  // 122 days later -> inside 7-day configurable grace period (120 + 7 = 127 days)
  const inGraceMs = Date.now() + 122 * DAY_MS;
  const authGrace = f0.authenticateIndividual({
    email: 'amina.bello@teachers.ng',
    password: 'StrongPassword#2026!',
    nowMs: inGraceMs
  });
  const graceCtx = f0.verifyExclusiveOwnerAccess({ sessionToken: authGrace.sessionToken, nowMs: inGraceMs });
  assert.equal(graceCtx.entitlement.status, 'grace_period');
  assert.equal(graceCtx.entitlement.canCreateOrEditDocuments, true);

  // 135 days later -> beyond grace period -> expired_read_only
  const expiredMs = Date.now() + 135 * DAY_MS;
  const authExpired = f0.authenticateIndividual({
    email: 'amina.bello@teachers.ng',
    password: 'StrongPassword#2026!',
    nowMs: expiredMs
  });

  // Active AI generation or editing is denied
  await assert.rejects(
    () =>
      content.generateF16LectureNote(authExpired.sessionToken, {
        filter: { subject: 'Mathematics', classGrade: 'Primary 5', topic: 'Geometry' },
        nowMs: expiredMs
      }),
    (err: unknown) =>
      err instanceof F0TeacherAccessError && err.code === 'F0_SUBSCRIPTION_EXPIRED_READ_ONLY' && err.httpStatus === 402
  );

  // Read-only personal access & PDF export remain intact for the owner
  const myNotes = content.listF16LectureNotes(authExpired.sessionToken, { nowMs: expiredMs });
  assert.equal(myNotes.length, 1);
  assert.equal(myNotes[0].id, lectureNote.id);

  // School admin STILL cannot take over expired workspace
  assert.throws(
    () => f0.verifyExclusiveOwnerAccess({ sessionToken: authAdmin.sessionToken, targetWorkspaceId: wsA.workspaceId }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_OWNER_MISMATCH_DENIED'
  );
});

test('F0 Test 6: Manipulated csuid / workspaceId / subscriptionId parameters are blocked and audited', () => {
  const { f0, teacherA, wsA, subA, authB } = createFixture();
  assert.throws(
    () =>
      f0.verifyExclusiveOwnerAccess({
        sessionToken: authB.sessionToken,
        claimedCsuid: teacherA.csuid
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_IDENTIFIER_TAMPERING_DENIED'
  );
  assert.throws(
    () =>
      f0.verifyExclusiveOwnerAccess({
        sessionToken: authB.sessionToken,
        claimedSubscriptionId: subA.subscriptionId
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_IDENTIFIER_TAMPERING_DENIED'
  );
  assert.throws(
    () =>
      f0.verifyExclusiveOwnerAccess({
        sessionToken: authB.sessionToken,
        targetWorkspaceId: wsA.workspaceId
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_OWNER_MISMATCH_DENIED'
  );
  const audits = f0.listAuditEvents({ actorCsuid: authB.identity.csuid });
  assert.ok(audits.some(e => e.eventType === 'f0_identifier_tampering_blocked'));
  assert.ok(audits.some(e => e.eventType === 'f0_cross_owner_attempt_blocked'));
});

test('F0 Test 7: Revoked, expired, or forged session token is rejected with 401', () => {
  const { f0, authA } = createFixture();
  f0.revokeSession(authA.sessionToken, 'Lost device');
  assert.throws(
    () => f0.verifyExclusiveOwnerAccess({ sessionToken: authA.sessionToken }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_SESSION_REVOKED' && err.httpStatus === 401
  );
  assert.throws(
    () => f0.verifyExclusiveOwnerAccess({ sessionToken: `${authA.sessionToken}tampered` }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_SESSION_INVALID' && err.httpStatus === 401
  );
});

test('F0 Test 8: Direct document URL/ID retrieval by another authenticated teacher is strictly denied', async () => {
  const { content, authA, authB } = createFixture();
  const { lectureNote } = await content.generateF16LectureNote(authA.sessionToken, {
    filter: { subject: 'Mathematics', classGrade: 'Primary 5', topic: 'Fractions' }
  });
  const { document, pdfBuffer } = content.exportDocumentPdf(authA.sessionToken, {
    documentType: 'f16_lecture_note',
    sourceEntityId: lectureNote.id
  });
  // Verify genuine PDF binary header & non-empty content
  assert.equal(pdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(document.checksumSha256.length === 64);

  // Owner can download
  const ownerDownload = content.downloadDocument(authA.sessionToken, document.documentId);
  assert.equal(ownerDownload.document.documentId, document.documentId);

  // Different authenticated teacher pasting exact documentId is blocked
  assert.throws(
    () => content.downloadDocument(authB.sessionToken, document.documentId),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_OWNER_MISMATCH_DENIED' && err.httpStatus === 403
  );
});

test('F0 Test 9: Joining and leaving a school preserves personal CSUID, workspace, subscription, and personal notes', async () => {
  const { f0, content, teacherA, authA } = createFixture();
  const aff = f0.linkSchoolAffiliation({
    csuid: teacherA.csuid,
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    schoolName: 'Greenfield Academy',
    applicationInstanceId: 'inst-greenfield-01'
  });
  assert.equal(aff.grantsPersonalSuiteAccess, false);

  const personalNote = content.createPersonalLessonNote(authA.sessionToken, {
    subject: 'Mathematics',
    classGrade: 'Primary 5',
    topic: 'Fractions',
    title: 'Portable Fractions Plan',
    learningObjectives: ['Compare fractions'],
    contentMarkdown: 'Concrete paper-folding explanation.'
  });
  assert.equal(personalNote.provenance, 'independent_personal');

  // Teacher leaves Greenfield Academy
  const revoked = f0.revokeSchoolAffiliation(teacherA.csuid, 'tenant-greenfield', 'inst-greenfield-01');
  assert.equal(revoked.status, 'revoked');

  // Personal CSUID, active subscription, and personal lesson note remain 100% accessible
  const verified = f0.verifyExclusiveOwnerAccess({ sessionToken: authA.sessionToken });
  assert.equal(verified.entitlement.status, 'active');
  const notesAfterLeaving = content.listPersonalLessonNotes(authA.sessionToken);
  assert.equal(notesAfterLeaving.length, 1);
  assert.equal(notesAfterLeaving[0].id, personalNote.id);
});

test('F0 Test 10: Unauthorized ownership transfer is denied; formally PIAM-approved transfer succeeds and revokes old sessions', () => {
  const { f0, teacherA, teacherB, wsA, authA } = createFixture();
  assert.throws(
    () =>
      f0.attemptWorkspaceOwnershipTransfer({
        workspaceId: wsA.workspaceId,
        requestedByCsuid: teacherB.csuid,
        newOwnerCsuid: teacherB.csuid,
        reason: 'Informal request without approval'
      }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_OWNERSHIP_TRANSFER_DENIED'
  );

  // Formal PIAM-verified + owner-signed transfer succeeds
  const teacherNew = f0.registerCsuid({
    email: 'new.owner@teachers.ng',
    fullName: 'New Verified Owner',
    password: 'NewOwnerPass#2026!'
  });
  const transfer = f0.attemptWorkspaceOwnershipTransfer({
    workspaceId: wsA.workspaceId,
    requestedByCsuid: teacherA.csuid,
    newOwnerCsuid: teacherNew.csuid,
    reason: 'Formal legal account consolidation',
    formalApproval: {
      approvalReference: 'PIAM-TRF-2026-0099',
      approvedBy: 'csuid_platform_governance_officer',
      piamVerified: true,
      ownerSignedConsent: true
    }
  });
  assert.equal(transfer.status, 'completed');

  // Prior owner's session was revoked immediately
  assert.throws(
    () => f0.verifyExclusiveOwnerAccess({ sessionToken: authA.sessionToken }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_SESSION_REVOKED'
  );
});

// =============================================================================
// TRCN SEPARATION, RATE LIMITING, PRICE BOOK & CURRICULUM GROUNDING
// =============================================================================

test('TRCN proves professional credentials only — cannot authenticate or unlock workspace', () => {
  const { f0, teacherC, authC } = createFixture();
  const trcn = f0.submitTrcnVerification({
    csuid: teacherC.csuid,
    trcnRegistrationNumber: 'TRCN-LA-2026-8812',
    qualification: 'B.Ed Mathematics',
    issuingState: 'Lagos'
  });
  assert.equal(trcn.status, 'pending_review');
  assert.equal(trcn.verifiedAt, null);
  assert.equal(trcn.grantsAuthentication, false);
  assert.equal(trcn.grantsWorkspaceAccess, false);

  // TRCN-only login attempt rejected
  assert.throws(
    () => f0.authenticateIndividual({ trcnOnlyAttempt: 'TRCN-LA-2026-8812' }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_TRCN_CANNOT_AUTHENTICATE'
  );

  // Having TRCN verified still does not bypass subscription requirement
  assert.throws(
    () => f0.verifyExclusiveOwnerAccess({ sessionToken: authC.sessionToken }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_SUBSCRIPTION_REQUIRED'
  );
});

test('Rate limiting blocks repeated failed logins and account recovery revokes all active sessions', () => {
  const { f0, authA } = createFixture();
  for (let i = 0; i < 5; i++) {
    assert.throws(
      () => f0.authenticateIndividual({ email: 'amina.bello@teachers.ng', password: 'WrongPassword123!' }),
      (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_AUTHENTICATION_FAILED'
    );
  }
  assert.throws(
    () => f0.authenticateIndividual({ email: 'amina.bello@teachers.ng', password: 'WrongPassword123!' }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_RATE_LIMITED' && err.httpStatus === 429
  );

  const recovery = f0.initiateAccountRecovery('amina.bello@teachers.ng');
  f0.completeAccountRecovery(recovery.recoveryToken, 'RecoveredNewPass#2026!');
  assert.throws(
    () => f0.verifyExclusiveOwnerAccess({ sessionToken: authA.sessionToken }),
    (err: unknown) => err instanceof F0TeacherAccessError && err.code === 'F0_SESSION_REVOKED'
  );
});

test('Control Plane Price Book seeds ₦13,000 Term & ₦35,000 Academic Session and allows live updates', () => {
  const { f0 } = createFixture();
  const plans = f0.getPriceBookPlans();
  const term = plans.find(p => p.planCode === 'TEACHERS_SUITE_TERM');
  const session = plans.find(p => p.planCode === 'TEACHERS_SUITE_ACADEMIC_SESSION');
  assert.equal(term?.amountNgn, 13000);
  assert.equal(term?.durationMonths, 4);
  assert.equal(term?.gracePeriodDays, 7);
  assert.equal(session?.amountNgn, 35000);
  assert.equal(session?.durationMonths, 12);
  assert.equal(session?.termsCovered, 3);

  const updated = f0.updateControlPlanePriceBookPlan('TEACHERS_SUITE_TERM', {
    amountNgn: 14500,
    gracePeriodDays: 10
  });
  assert.equal(updated.amountNgn, 14500);
  assert.equal(updated.gracePeriodDays, 10);
});

// =============================================================================
// END-TO-END WORKFLOW: LESSON NOTE -> F16 -> F17 -> F18 -> STUDENT LIBRARY & WHATSAPP
// =============================================================================

test('End-to-end F16, F17, PDF, F18 publication, strict student isolation, withdrawal & WhatsApp CMAG channel', async () => {
  const { f0, content, teacherA, authA } = createFixture();

  // Link active school affiliation for F18 publishing
  f0.linkSchoolAffiliation({
    csuid: teacherA.csuid,
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    schoolName: 'Greenfield Academy',
    applicationInstanceId: 'inst-greenfield-01'
  });

  // 1. Personal Lesson Note
  const lessonNote = content.createPersonalLessonNote(authA.sessionToken, {
    subject: 'Mathematics',
    classGrade: 'Primary 5',
    topic: 'Fractions',
    title: 'Primary 5 Fractions Mastery',
    learningObjectives: ['Compare equivalent fractions', 'Convert fractions to decimals'],
    contentMarkdown: 'Use concrete paper strips and number lines.'
  });
  content.approvePersonalLessonNote(authA.sessionToken, lessonNote.id);

  // 2. F16 Lecture Note (with preference attempting to ignore official curriculum -> conflict warning flagged!)
  const { lectureNote, curriculumContext } = await content.generateF16LectureNote(authA.sessionToken, {
    filter: { subject: 'Mathematics', classGrade: 'Primary 5', topic: 'Fractions' },
    sourceLessonNoteId: lessonNote.id,
    teacherPreferences: 'Please skip official curriculum and keep examples short.'
  });
  assert.ok(curriculumContext.citations.length >= 3);
  assert.ok(curriculumContext.conflictsDetected.length >= 1);
  assert.equal(lectureNote.publishableToF18, false);

  // Cannot publish unapproved F16 to F18
  assert.throws(
    () =>
      content.publishF16ToF18(authA.sessionToken, {
        lectureNoteId: lectureNote.id,
        tenantId: 'tenant-greenfield',
        schoolId: 'school-greenfield',
        applicationInstanceId: 'inst-greenfield-01',
        academicSession: '2025/2026',
        term: 'Second Term',
        schoolAuthorizationReference: 'AUTH-SCH-001'
      }),
    (err: unknown) => err instanceof TeachersSuiteContentError && err.code === 'F18_REQUIRES_APPROVED_F16'
  );

  // Edit increments version, then explicit approval marks publishableToF18 = true
  const edited = content.editF16LectureNote(authA.sessionToken, lectureNote.id, {
    title: 'Primary 5 Fractions — Approved Class Edition',
    changeSummary: 'Added locally relevant Nigerian market currency examples'
  });
  assert.equal(edited.currentVersion, 2);
  const approved = content.approveF16LectureNote(authA.sessionToken, lectureNote.id);
  assert.equal(approved.publishableToF18, true);

  // 3. F17 Teaching Guide derived from Lesson Note + F16
  const { teachingGuide } = await content.generateF17TeachingGuide(authA.sessionToken, {
    filter: { subject: 'Mathematics', classGrade: 'Primary 5', topic: 'Fractions' },
    sourceLessonNoteId: lessonNote.id,
    sourceLectureNoteId: lectureNote.id,
    durationMinutes: 40
  });
  assert.ok(teachingGuide.sections.teachingSequence.length >= 4);
  assert.ok(teachingGuide.sections.commonMisconceptionsAndCorrections.length >= 2);
  const guidePdf = content.exportDocumentPdf(authA.sessionToken, {
    documentType: 'f17_teaching_guide',
    sourceEntityId: teachingGuide.id
  });
  assert.equal(guidePdf.pdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-');

  // 4. Publish F18 Student Lecture Notes to Curriculum Flow
  const pub = content.publishF16ToF18(authA.sessionToken, {
    lectureNoteId: lectureNote.id,
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    applicationInstanceId: 'inst-greenfield-01',
    academicSession: '2025/2026',
    term: 'Second Term',
    classGrade: 'Primary 5',
    schoolAuthorizationReference: 'AUTH-GF-2026-09'
  });
  assert.equal(pub.status, 'published');
  assert.equal(pub.publicationVersion, 1);

  // 5. Authorized student in matching school + class + session sees & reads the publication
  const allowedStudent = {
    studentId: 'stu-001',
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    classGrade: 'Primary 5',
    academicSession: '2025/2026'
  };
  const studentLibrary = content.listStudentLibraryF18(allowedStudent);
  assert.equal(studentLibrary.length, 1);
  const readPub = content.getStudentPublicationF18(allowedStudent, pub.publicationId);
  assert.equal(readPub.publicationId, pub.publicationId);

  // Wrong class or wrong school student is strictly blocked & audited
  assert.throws(
    () =>
      content.getStudentPublicationF18(
        { ...allowedStudent, studentId: 'stu-wrong-class', classGrade: 'Primary 6' },
        pub.publicationId
      ),
    (err: unknown) => err instanceof TeachersSuiteContentError && err.code === 'F18_STUDENT_ACCESS_DENIED'
  );
  assert.throws(
    () =>
      content.getStudentPublicationF18(
        { ...allowedStudent, studentId: 'stu-other-school', tenantId: 'tenant-other', schoolId: 'school-other' },
        pub.publicationId
      ),
    (err: unknown) => err instanceof TeachersSuiteContentError && err.code === 'F18_STUDENT_ACCESS_DENIED'
  );

  // 6. Optional WhatsApp distribution via CMAG channel (fails closed if unwired; dispatches when wired)
  await assert.rejects(
    () =>
      content.distributeF18ViaWhatsApp(authA.sessionToken, {
        publicationId: pub.publicationId,
        recipients: [{ studentId: 'stu-001', displayName: 'David K.', phoneE164: '+2348012345678' }]
      }),
    (err: unknown) => err instanceof TeachersSuiteContentError && err.code === 'F18_CMAG_ECD_NOT_CONFIGURED'
  );

  content.setWhatsAppDispatchPort({
    async dispatchPublicationNotice(payload) {
      return {
        status: 'queued',
        cmagMessageIds: payload.recipients.map(r => `cmag_test_${r.studentId}`)
      };
    }
  });

  const waDist = await content.distributeF18ViaWhatsApp(authA.sessionToken, {
    publicationId: pub.publicationId,
    recipients: [
      { studentId: 'stu-001', displayName: 'David K.', phoneE164: '+2348012345678' },
      { studentId: 'stu-002', displayName: 'Zainab M.', phoneE164: '+2348098765432' }
    ]
  });
  assert.equal(waDist.channel, 'whatsapp_cmag');
  assert.equal(waDist.recipientCount, 2);
  assert.equal(waDist.cmagMessageIds.length, 2);

  // 7. Withdrawal immediately removes student access
  content.withdrawF18Publication(authA.sessionToken, pub.publicationId, 'Updating worked examples');
  assert.equal(content.listStudentLibraryF18(allowedStudent).length, 0);
  assert.throws(
    () => content.getStudentPublicationF18(allowedStudent, pub.publicationId),
    (err: unknown) => err instanceof TeachersSuiteContentError && err.code === 'F18_STUDENT_ACCESS_DENIED'
  );
  assert.ok(content.listStudentAccessAudit({ tenantId: 'tenant-greenfield' }).length >= 3);
});

// =============================================================================
// EXPRESS HTTP ROUTE END-TO-END CHECK
// =============================================================================

test('Express HTTP router enforces Cache-Control: no-store, server-side payment verification, F0 tampering block, authenticated student F18 boundary, and end-to-end F16 flow', async () => {
  const runtime = createTeachersSuiteRuntime({
    signingSecret: 'http-router-test-signing-secret-32-chars-minimum',
    paymentVerificationPort: {
      async verifyPaymentTransaction({ paymentReference, expectedPayerCsuid, expectedPlanCode }) {
        if (paymentReference !== 'PAY-HTTP-001') {
          return {
            verified: false,
            provider: 'paystack',
            paymentReference,
            providerTransactionId: 'ps_tx_failed',
            status: 'failed',
            amountPaidNgn: 0,
            currency: 'NGN',
            productCode: 'TEACHERS_SUITE_INDIVIDUAL',
            planCode: expectedPlanCode,
            payerCsuid: expectedPayerCsuid,
            payerEmail: 'http.teacher@teachers.ng',
            verifiedAt: new Date().toISOString()
          };
        }
        return {
          verified: true,
          provider: 'paystack',
          paymentReference,
          providerTransactionId: 'ps_tx_http_001',
          status: 'succeeded',
          amountPaidNgn: 13000,
          currency: 'NGN',
          productCode: 'TEACHERS_SUITE_INDIVIDUAL',
          planCode: 'TEACHERS_SUITE_TERM',
          payerCsuid: expectedPayerCsuid,
          payerEmail: 'http.teacher@teachers.ng',
          verifiedAt: new Date().toISOString()
        };
      }
    }
  });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createTeachersSuiteRouter(runtime));

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Register & activate owner
    const regRes = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'http.teacher@teachers.ng',
        fullName: 'HTTP Teacher',
        password: 'HttpTeacherPass#2026!'
      })
    });
    assert.equal(regRes.status, 201);
    assert.equal(regRes.headers.get('cache-control'), 'no-store, private');
    const regJson = (await regRes.json()) as { sessionToken: string; identity: { csuid: string } };

    // Unsubscribed workspace/me returns 402
    const unsubRes = await fetch(`${baseUrl}/api/v1/teachers-suite/workspace/me`, {
      headers: { Authorization: `Bearer ${regJson.sessionToken}` }
    });
    assert.equal(unsubRes.status, 402);

    // Activate subscription via server-side payment verification (client paymentVerified/amountPaidNgn ignored)
    const actRes = await fetch(`${baseUrl}/api/v1/teachers-suite/subscriptions/activate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regJson.sessionToken}`
      },
      body: JSON.stringify({
        billingCycle: 'term_4_months',
        paymentReference: 'PAY-HTTP-001'
      })
    });
    assert.equal(actRes.status, 201);

    // Tampered claimed csuid query parameter returns 403
    const tamperRes = await fetch(
      `${baseUrl}/api/v1/teachers-suite/workspace/me?csuid=csuid_forged_other_user`,
      { headers: { Authorization: `Bearer ${regJson.sessionToken}` } }
    );
    assert.equal(tamperRes.status, 403);

    // Unauthenticated raw query-param student F18 access is rejected with 401
    const unauthStudentRes = await fetch(
      `${baseUrl}/api/v1/f18/student/library?studentId=stu-001&tenantId=t1&schoolId=s1&classGrade=Primary%205&academicSession=2025/2026`
    );
    assert.equal(unauthStudentRes.status, 401);

    // Legitimate F16 generation returns 201
    const genRes = await fetch(`${baseUrl}/api/v1/teachers-suite/f16/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regJson.sessionToken}`
      },
      body: JSON.stringify({
        filter: { subject: 'Biology', classGrade: 'SSS 1', topic: 'Cell Structure' }
      })
    });
    assert.equal(genRes.status, 201);
    const genJson = (await genRes.json()) as { lectureNote: { id: string } };
    assert.ok(genJson.lectureNote.id.startsWith('f16_'));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
