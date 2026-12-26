/**
 * Express Router & Runtime Bootstrap for F19 — Curriculum-Aware Assignment & Homework Management System.
 *
 * Mounted under /api/v1/f19/* exclusively for Curriculum Flow provisioned school instances.
 * Zero unauthenticated public endpoints; strictly rejects Teacher's Suite / F0 origins.
 */

import express, { type Request, type Response } from 'express';
import {
  F19AssignmentService,
  F19DomainError,
  createDefaultF19VertexAiPort,
  createF19CmagEventHooksAdapter,
  type F19ActorContext,
  type F19CmagDispatchPort,
  type F19VertexAiPort
} from './f19AssignmentService';
import {
  F19ControlPlaneProvisioningService,
  F19ProvisioningError
} from './f19ProvisioningService';
import { AiGatewayError } from '../ai/types';

export interface F19Runtime {
  provisioningService: F19ControlPlaneProvisioningService;
  assignmentService: F19AssignmentService;
}

export const DEMO_F19_SCHOOL = {
  tenantId: 'tenant-greenfield',
  schoolId: 'school-greenfield',
  applicationInstanceId: 'inst-greenfield-01',
  teacherId: 'usr-teacher-01',
  teacherName: 'Mr. Daniel Adeyemi',
  secondaryStudentId: 'usr-student-01',
  seniorStudentId: 'usr-student-02',
  primaryMinorStudentId: 'usr-student-p5-01',
  parentUserId: 'usr-parent-01'
} as const;

export function createF19Runtime(options?: {
  seedDemoSchool?: boolean;
  cmagPort?: F19CmagDispatchPort;
  vertexAiPort?: F19VertexAiPort;
}): F19Runtime {
  const provisioningService = new F19ControlPlaneProvisioningService();
  const assignmentService = new F19AssignmentService(
    provisioningService,
    options?.cmagPort ?? createF19CmagEventHooksAdapter(null),
    options?.vertexAiPort ?? createDefaultF19VertexAiPort()
  );

  if (options?.seedDemoSchool) {
    seedGreenfieldDemoSchool(provisioningService, assignmentService);
  }

  return { provisioningService, assignmentService };
}

function seedGreenfieldDemoSchool(
  provisioning: F19ControlPlaneProvisioningService,
  service: F19AssignmentService
): void {
  const { tenantId, schoolId, applicationInstanceId } = DEMO_F19_SCHOOL;

  provisioning.provisionForSchoolInstance({
    tenantId,
    schoolId,
    applicationInstanceId,
    actorId: 'cp-admin-01',
    actorRole: 'platform_admin',
    sourceApplication: 'curriculum_flow',
    vertexAiEnabled: true,
    cmagWhatsappEnabled: true,
    primaryParentNotificationsEnabled: true
  });

  service.registerTeacherScope({
    teacherId: DEMO_F19_SCHOOL.teacherId,
    tenantId,
    schoolId,
    teacherName: DEMO_F19_SCHOOL.teacherName,
    assignedClasses: ['Primary 5A', 'JSS 2A', 'SS 2'],
    assignedSubjects: ['Mathematics', 'Basic Science', 'English Studies'],
    active: true
  });

  // Primary-school eligible minor student (age 10)
  service.registerStudentEnrollment({
    studentId: DEMO_F19_SCHOOL.primaryMinorStudentId,
    tenantId,
    schoolId,
    applicationInstanceId,
    fullName: 'Chisom Eze',
    admissionNumber: 'GA/2025/0314',
    classGrade: 'Primary 5A',
    schoolLevel: 'primary',
    dateOfBirth: '2016-04-12',
    ageYears: 10,
    isVerifiedMinor: true,
    activeEnrolment: true,
    whatsappPhoneE164: null,
    whatsappConsentGranted: false,
    studentGroupIds: ['group-primary-math-core']
  });

  // Junior secondary student (excluded from parent F19 notifications)
  service.registerStudentEnrollment({
    studentId: DEMO_F19_SCHOOL.secondaryStudentId,
    tenantId,
    schoolId,
    applicationInstanceId,
    fullName: 'David K. Eze',
    admissionNumber: 'GA/2024/0142',
    classGrade: 'JSS 2A',
    schoolLevel: 'junior_secondary',
    dateOfBirth: '2013-02-18',
    ageYears: 13,
    isVerifiedMinor: false,
    activeEnrolment: true,
    whatsappPhoneE164: '+2348011112233',
    whatsappConsentGranted: true,
    studentGroupIds: ['group-jss2-algebra-support', 'group-jss2-core']
  });

  // Senior secondary student (excluded from parent F19 notifications)
  service.registerStudentEnrollment({
    studentId: DEMO_F19_SCHOOL.seniorStudentId,
    tenantId,
    schoolId,
    applicationInstanceId,
    fullName: 'Chinedu Eze',
    admissionNumber: 'GA/2023/0088',
    classGrade: 'SS 2',
    schoolLevel: 'senior_secondary',
    dateOfBirth: '2010-08-05',
    ageYears: 16,
    isVerifiedMinor: false,
    activeEnrolment: true,
    whatsappPhoneE164: '+2348011112244',
    whatsappConsentGranted: true,
    studentGroupIds: ['group-ss2-science']
  });

  // Verified guardian linked to all three children
  for (const sid of [
    DEMO_F19_SCHOOL.primaryMinorStudentId,
    DEMO_F19_SCHOOL.secondaryStudentId,
    DEMO_F19_SCHOOL.seniorStudentId
  ]) {
    service.registerGuardianLink({
      guardianId: `grd-${sid}`,
      tenantId,
      schoolId,
      studentId: sid,
      guardianUserId: DEMO_F19_SCHOOL.parentUserId,
      guardianName: 'Chief O. Eze',
      relationship: 'Father',
      relationshipVerified: true,
      accountActive: true,
      canViewAcademics: true,
      whatsappPhoneE164: '+2348099991100',
      whatsappConsentGranted: true
    });
  }

  const teacherActor: F19ActorContext = {
    tenantId,
    schoolId,
    applicationInstanceId,
    actorId: DEMO_F19_SCHOOL.teacherId,
    actorName: DEMO_F19_SCHOOL.teacherName,
    actorRole: 'teacher',
    sourceApplication: 'curriculum_flow'
  };

  // Seed 1: JSS 2A Retrospective Homework (published directly to secondary student)
  const jssHw = service.createManualAssignment(teacherActor, {
    classGrade: 'JSS 2A',
    subject: 'Mathematics',
    topic: 'Linear Equations and Algebraic Expressions',
    assignmentType: 'weekly_homework',
    pedagogicalMode: 'retrospective_assessment',
    instructionalCoverage: 'fully_taught',
    instructionalContextSummary: 'Completed Week 5 & 6 classroom lessons on balancing linear equations.',
    title: 'Linear Equations Weekly Problem Set',
    instructions: 'Solve each equation cleanly and show every algebraic transposition step.',
    expectedDurationMinutes: 35,
    submissionDeadline: '2026-12-30T17:00:00.000Z',
    questions: [
      {
        questionType: 'mcq',
        prompt: 'Solve for x: 3x + 7 = 22',
        marks: 5,
        options: [
          { label: 'A', text: 'x = 5' },
          { label: 'B', text: 'x = 7' },
          { label: 'C', text: 'x = 9' },
          { label: 'D', text: 'x = 15' }
        ],
        suggestedAnswer: 'A',
        markingRubric: 'Full 5 marks for option A (3x = 15 => x = 5).',
        objectiveAutoGradable: true
      },
      {
        questionType: 'problem_solving',
        prompt: 'A school bus travels at 50 km/h and covers (2x + 10) km in 3 hours. Find x and explain each step.',
        marks: 15,
        suggestedAnswer: 'Distance = 50 * 3 = 150 km; 2x + 10 = 150 => 2x = 140 => x = 70.',
        markingRubric: '5 marks for distance formula, 5 marks for equation setup, 5 marks for accurate x = 70.',
        objectiveAutoGradable: false
      }
    ]
  });
  service.approveAssignment(teacherActor, jssHw.assignmentId);
  void service.publishAssignment(teacherActor, jssHw.assignmentId, {
    targetingMode: 'entire_class',
    dispatchWhatsApp: true
  });

  // Seed 2: Primary 5A Preparatory Homework (triggers Primary Minor Parent Monitor + Parent WhatsApp)
  const pryHw = service.createManualAssignment(teacherActor, {
    classGrade: 'Primary 5A',
    subject: 'Mathematics',
    topic: 'Fractions and Equivalent Ratios',
    assignmentType: 'daily_homework',
    pedagogicalMode: 'prospective_preparation',
    instructionalCoverage: 'not_yet_taught',
    instructionalContextSummary: 'Pre-lesson orientation before introducing equivalent fractions on Monday.',
    title: 'Fractions Kitchen Measurement Pre-Lesson Activity',
    instructions: 'With guardian guidance, measure two everyday kitchen items and answer the introductory prompts.',
    expectedDurationMinutes: 20,
    submissionDeadline: '2026-12-29T16:00:00.000Z',
    questions: [
      {
        questionType: 'mcq',
        prompt: 'If an orange is cut into 4 equal slices and you eat 2 slices, what fraction is eaten?',
        marks: 5,
        options: [
          { label: 'A', text: '1/2' },
          { label: 'B', text: '1/4' },
          { label: 'C', text: '3/4' },
          { label: 'D', text: '2/3' }
        ],
        suggestedAnswer: 'A',
        markingRubric: 'Award 5 marks for option A (2/4 = 1/2).',
        objectiveAutoGradable: true
      },
      {
        questionType: 'short_answer',
        prompt: 'Write two examples from home where something is shared into equal parts.',
        marks: 5,
        suggestedAnswer: 'Sharing a loaf of bread or measuring half a cup of water.',
        markingRubric: 'Award 2.5 marks per valid real-life equal-sharing example.',
        objectiveAutoGradable: false
      }
    ]
  });
  service.approveAssignment(teacherActor, pryHw.assignmentId);
  void service.publishAssignment(teacherActor, pryHw.assignmentId, {
    targetingMode: 'entire_class',
    dispatchWhatsApp: true
  });
}

function extractActorContext(req: Request): F19ActorContext | null {
  const actorId = String(req.header('x-f19-actor-id') || '').trim();
  const actorRole = String(req.header('x-f19-actor-role') || '').trim().toLowerCase();
  const tenantId = String(req.header('x-f19-tenant-id') || '').trim();
  const schoolId = String(req.header('x-f19-school-id') || '').trim();
  const applicationInstanceId = String(req.header('x-f19-instance-id') || '').trim();
  const actorName = String(req.header('x-f19-actor-name') || actorId).trim();
  const sourceApplication = req.header('x-source-application') || req.header('x-f19-source-app') || 'curriculum_flow';
  const subscriptionType = req.header('x-subscription-type') || null;

  if (!actorId || !actorRole || !tenantId || !schoolId || !applicationInstanceId) {
    return null;
  }

  const allowedRoles = new Set(['teacher', 'student', 'parent', 'school_admin', 'platform_admin']);
  if (!allowedRoles.has(actorRole)) {
    return null;
  }

  return {
    tenantId,
    schoolId,
    applicationInstanceId,
    actorId,
    actorName,
    actorRole: actorRole as F19ActorContext['actorRole'],
    sourceApplication,
    subscriptionType
  };
}

function handleF19Error(res: Response, err: unknown): void {
  if (err instanceof F19ProvisioningError || err instanceof F19DomainError) {
    res.status(err.httpStatus).json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof AiGatewayError) {
    res.status(err.httpStatus).json({ error: err.message, code: err.code });
    return;
  }
  res.status(500).json({ error: 'Unexpected F19 assignment service error.', code: 'F19_INTERNAL_ERROR' });
}

export function createF19Router(runtime: F19Runtime): express.Router {
  const router = express.Router();
  const { provisioningService, assignmentService } = runtime;

  // Enforce authentication & block Teacher's Suite on all F19 endpoints
  router.use('/f19', (req: Request, res: Response, next) => {
    const actor = extractActorContext(req);
    if (!actor) {
      res.status(401).json({
        error: 'Authentication and school instance context headers are required for F19 endpoints.',
        code: 'F19_AUTHENTICATION_REQUIRED'
      });
      return;
    }
    const sourceApp = String(actor.sourceApplication || '').toLowerCase();
    const subType = String(actor.subscriptionType || '').toLowerCase();
    if (sourceApp.includes('teachers_suite') || subType.includes('teachers_suite') || subType.includes('f0_teachers')) {
      res.status(403).json({
        error: 'F19 is exclusively a Curriculum Flow school-instance feature and is prohibited from Teacher Suite.',
        code: 'F19_TEACHERS_SUITE_PROHIBITED'
      });
      return;
    }
    (req as Request & { f19Actor: F19ActorContext }).f19Actor = actor;
    next();
  });

  const getActor = (req: Request): F19ActorContext =>
    (req as Request & { f19Actor: F19ActorContext }).f19Actor;

  // --- Control Plane Provisioning Endpoints ---
  router.get('/f19/provisioning/status', (req, res) => {
    try {
      const actor = getActor(req);
      const record = provisioningService.getProvisioningRecord(actor.tenantId, actor.applicationInstanceId);
      res.json({ provisioned: Boolean(record && record.status === 'active'), record });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/provisioning/activate', (req, res) => {
    try {
      const actor = getActor(req);
      const record = provisioningService.provisionForSchoolInstance({
        tenantId: req.body?.tenantId || actor.tenantId,
        schoolId: req.body?.schoolId || actor.schoolId,
        applicationInstanceId: req.body?.applicationInstanceId || actor.applicationInstanceId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        sourceApplication: req.body?.sourceApplication || actor.sourceApplication || undefined,
        subscriptionType: req.body?.subscriptionType || actor.subscriptionType || undefined,
        vertexAiEnabled: req.body?.vertexAiEnabled,
        cmagWhatsappEnabled: req.body?.cmagWhatsappEnabled,
        primaryParentNotificationsEnabled: req.body?.primaryParentNotificationsEnabled
      });
      res.status(201).json({ record });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/provisioning/suspend', (req, res) => {
    try {
      const actor = getActor(req);
      const record = provisioningService.suspendForSchoolInstance(
        req.body?.tenantId || actor.tenantId,
        req.body?.applicationInstanceId || actor.applicationInstanceId,
        actor.actorRole
      );
      res.json({ record });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/provisioning/deactivate', (req, res) => {
    try {
      const actor = getActor(req);
      const record = provisioningService.deactivateForSchoolInstance(
        req.body?.tenantId || actor.tenantId,
        req.body?.applicationInstanceId || actor.applicationInstanceId,
        actor.actorRole
      );
      res.json({ record });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  // --- Teacher Assignment Studio Endpoints ---
  router.get('/f19/students', (req, res) => {
    try {
      res.json({ students: assignmentService.listSchoolStudents(getActor(req)) });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.get('/f19/assignments', (req, res) => {
    try {
      res.json({ assignments: assignmentService.listTeacherAssignments(getActor(req)) });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.get('/f19/assignments/:assignmentId', (req, res) => {
    try {
      res.json({ assignment: assignmentService.getTeacherAssignment(getActor(req), req.params.assignmentId) });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments', (req, res) => {
    try {
      const assignment = assignmentService.createManualAssignment(getActor(req), req.body);
      res.status(201).json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments/generate-ai', async (req, res) => {
    try {
      const assignment = await assignmentService.generateAssignmentWithVertexAi(getActor(req), req.body);
      res.status(201).json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.put('/f19/assignments/:assignmentId', (req, res) => {
    try {
      const assignment = assignmentService.editAssignment(getActor(req), req.params.assignmentId, req.body);
      res.json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments/:assignmentId/approve', (req, res) => {
    try {
      const assignment = assignmentService.approveAssignment(getActor(req), req.params.assignmentId);
      res.json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments/:assignmentId/schedule', (req, res) => {
    try {
      const assignment = assignmentService.schedulePublication(
        getActor(req),
        req.params.assignmentId,
        String(req.body?.scheduledPublishAt || '')
      );
      res.json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments/:assignmentId/publish', async (req, res) => {
    try {
      const result = await assignmentService.publishAssignment(getActor(req), req.params.assignmentId, {
        targetingMode: req.body?.targetingMode || 'entire_class',
        selectedStudentIds: req.body?.selectedStudentIds,
        studentGroupId: req.body?.studentGroupId,
        portalBaseUrl: req.body?.portalBaseUrl,
        dispatchWhatsApp: req.body?.dispatchWhatsApp ?? true
      });
      res.json(result);
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments/:assignmentId/extend-deadline', (req, res) => {
    try {
      const assignment = assignmentService.extendDeadline(
        getActor(req),
        req.params.assignmentId,
        String(req.body?.submissionDeadline || '')
      );
      res.json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments/:assignmentId/withdraw', (req, res) => {
    try {
      const assignment = assignmentService.withdrawAssignment(
        getActor(req),
        req.params.assignmentId,
        String(req.body?.reason || '')
      );
      res.json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments/:assignmentId/duplicate', (req, res) => {
    try {
      const assignment = assignmentService.duplicateAssignment(
        getActor(req),
        req.params.assignmentId,
        req.body?.newTitle
      );
      res.status(201).json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/assignments/:assignmentId/archive', (req, res) => {
    try {
      const assignment = assignmentService.archiveAssignment(getActor(req), req.params.assignmentId);
      res.json({ assignment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  // --- Teacher Submissions, AI Draft Grading & Release Endpoints ---
  router.get('/f19/assignments/:assignmentId/submissions', (req, res) => {
    try {
      const submissions = assignmentService.listAssignmentSubmissions(getActor(req), req.params.assignmentId);
      res.json({ submissions });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/submissions/:submissionId/ai-draft-grade', async (req, res) => {
    try {
      const assessment = await assignmentService.requestAiSubjectiveGradingDraft(
        getActor(req),
        req.params.submissionId
      );
      res.json({ assessment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/submissions/:submissionId/grade', (req, res) => {
    try {
      const assessment = assignmentService.gradeAndApproveSubmission(getActor(req), req.params.submissionId, {
        subjectiveScore: Number(req.body?.subjectiveScore ?? 0),
        teacherComments: String(req.body?.teacherComments || ''),
        corrections: Array.isArray(req.body?.corrections) ? req.body.corrections : [],
        resubmissionRequested: Boolean(req.body?.resubmissionRequested),
        resubmissionInstructions: req.body?.resubmissionInstructions || null,
        releaseImmediately: Boolean(req.body?.releaseImmediately)
      });
      res.json({ assessment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/submissions/:submissionId/release', (req, res) => {
    try {
      const assessment = assignmentService.releaseAssessmentResult(getActor(req), req.params.submissionId);
      res.json({ assessment });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  // --- Student Assignment Centre Endpoints (Student-Safe Projection ONLY) ---
  router.get('/f19/student/assignments', (req, res) => {
    try {
      res.json({ items: assignmentService.listStudentAssignments(getActor(req)) });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.get('/f19/student/assignments/:assignmentId', (req, res) => {
    try {
      res.json({ assignment: assignmentService.getStudentAssignment(getActor(req), req.params.assignmentId) });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/student/assignments/:assignmentId/submit', (req, res) => {
    try {
      const result = assignmentService.submitStudentAssignment(getActor(req), req.params.assignmentId, req.body);
      res.status(201).json({
        submission: result.submission,
        submitted: true,
        // Never leak marking schemes or unreleased scores back on submission
        objectiveAutoEvaluated: true
      });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  // --- Primary-School Minor Parent Assignment Monitor Endpoint ---
  router.get('/f19/parent/wards/:studentId/assignments', (req, res) => {
    try {
      const assignments = assignmentService.listParentWardAssignments(getActor(req), req.params.studentId);
      res.json({ assignments });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  // --- CMag WhatsApp Delivery Outbox, Analytics & Audit Endpoints ---
  router.get('/f19/delivery-outbox', (req, res) => {
    try {
      const assignmentId = typeof req.query.assignmentId === 'string' ? req.query.assignmentId : undefined;
      res.json({ outbox: assignmentService.listDeliveryOutbox(getActor(req), assignmentId) });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.post('/f19/delivery-outbox/:outboxId/retry', async (req, res) => {
    try {
      const outbox = await assignmentService.retryFailedDelivery(getActor(req), req.params.outboxId);
      res.json({ outbox });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.get('/f19/analytics', (req, res) => {
    try {
      res.json({ analytics: assignmentService.getSchoolAnalytics(getActor(req)) });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  router.get('/f19/audit', (req, res) => {
    try {
      res.json({ auditLogs: assignmentService.listAuditLogs(getActor(req)) });
    } catch (err) {
      handleF19Error(res, err);
    }
  });

  return router;
}
