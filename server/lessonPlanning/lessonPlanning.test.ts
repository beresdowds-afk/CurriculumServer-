import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { createAuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import {
  LessonPlanningError,
  LessonPlanningService,
  type LessonPlanNotificationHook
} from './lessonPlanningService';
import { principal as makeTenantPrincipal, TEST_CONTROL_PLANE_SECRET } from '../db/testSupport';

process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTANCE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SCHOOL_A = '33333333-3333-4333-8333-333333333333';
const ASSIGNMENT_A = '44444444-4444-4444-8444-444444444444';
const CLASS_A = '55555555-5555-4555-8555-555555555555';
const TEACHER_A_USER = '66666666-6666-4666-8666-666666666666';
const PRINCIPAL_A_USER = '77777777-7777-4777-8777-777777777777';
const TEACHER_B_USER = '88888888-8888-4888-8888-888888888888';

function makeActor(input: {
  tenantId: string;
  userId: string;
  roles: string[];
  permissions: string[];
}) {
  const tenant = makeTenantPrincipal(input.tenantId, input.roles[0] || 'teacher');
  return createAuthorizedPrincipal({
    tenant,
    userId: input.userId,
    sessionId: randomUUID(),
    grants: input.roles.map(roleCode => ({
      roleCode,
      permissions: input.permissions,
      scopes: []
    }))
  });
}

function createStatefulLessonPlanningPool() {
  const plans = new Map<string, Record<string, any>>();
  const versions: Array<Record<string, any>> = [];
  const reviews: Array<Record<string, any>> = [];
  let activeTenantId: string | null = null;

  const client: DatabaseClient = {
    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        if (normalized !== 'BEGIN') activeTenantId = null;
        return { rows: [], rowCount: 0 } as any;
      }
      if (normalized.includes("set_config('app.tenant_id'")) {
        activeTenantId = String(params[0] || '');
        return { rows: [], rowCount: 0 } as any;
      }
      if (normalized.includes('set_config(')) {
        return { rows: [], rowCount: 0 } as any;
      }

      if (normalized.startsWith('INSERT INTO production.lesson_note_records')) {
        const id = randomUUID();
        const now = new Date();
        const row = {
          id,
          tenant_id: params[0],
          application_instance_id: params[1],
          assignment_id: params[2],
          school_id: params[3],
          academic_session: params[4],
          term: params[5],
          class_id: params[6],
          class_grade_name: params[7],
          section: params[8],
          subject_id: params[9],
          curriculum_version_id: params[10],
          topic_id: params[11],
          topic_title: params[12],
          objective_ids: JSON.parse(String(params[13])),
          title: params[14],
          note_content: JSON.parse(String(params[15])),
          generation_source: params[16],
          ai_gateway_request_id: params[17],
          counts_as_taught: false,
          created_by_user_id: params[18],
          approval_status: 'draft',
          current_version: 1,
          attachments: JSON.parse(String(params[19])),
          allow_self_approval: Boolean(params[20]),
          submitted_at: null,
          submitted_by_user_id: null,
          approved_at: null,
          approved_by_user_id: null,
          rejected_at: null,
          rejected_by_user_id: null,
          rejection_reason: null,
          created_at: now,
          updated_at: now
        };
        plans.set(id, row);
        return { rows: [row], rowCount: 1 } as any;
      }

      if (normalized.startsWith('INSERT INTO production.lesson_plan_versions')) {
        const row = {
          id: randomUUID(),
          tenant_id: params[0],
          application_instance_id: params[1],
          lesson_plan_id: params[2],
          version_number: params[3],
          title: params[4],
          topic_title: params[5],
          objective_ids: JSON.parse(String(params[6])),
          note_content: JSON.parse(String(params[7])),
          attachments: JSON.parse(String(params[8])),
          change_summary: params[9],
          edited_by_user_id: params[10],
          created_at: new Date()
        };
        versions.push(row);
        return { rows: [row], rowCount: 1 } as any;
      }

      if (normalized.startsWith('INSERT INTO production.lesson_plan_review_events')) {
        const row = {
          id: randomUUID(),
          tenant_id: params[0],
          application_instance_id: params[1],
          lesson_plan_id: params[2],
          version_number: params[3],
          action: params[4],
          from_status: params[5],
          to_status: params[6],
          actor_user_id: params[7],
          actor_role: params[8],
          reason: params[9],
          notification_dispatch_id: params[10],
          created_at: new Date()
        };
        reviews.push(row);
        return { rows: [row], rowCount: 1 } as any;
      }

      if (normalized.startsWith('SELECT * FROM production.lesson_note_records')) {
        const tenantId = String(params[0]);
        const instanceId = String(params[1]);
        assert.equal(tenantId, activeTenantId, 'Forced RLS tenant match');
        if (normalized.includes('AND id = $3')) {
          const found = plans.get(String(params[2]));
          if (!found || found.tenant_id !== tenantId || found.application_instance_id !== instanceId) {
            return { rows: [], rowCount: 0 } as any;
          }
          return { rows: [found], rowCount: 1 } as any;
        }
        const matched = Array.from(plans.values()).filter(
          p => p.tenant_id === tenantId && p.application_instance_id === instanceId
        );
        return { rows: matched, rowCount: matched.length } as any;
      }

      if (normalized.startsWith('SELECT * FROM production.lesson_plan_versions')) {
        const matched = versions
          .filter(v => v.tenant_id === params[0] && v.application_instance_id === params[1] && v.lesson_plan_id === params[2])
          .sort((a, b) => b.version_number - a.version_number);
        return { rows: matched, rowCount: matched.length } as any;
      }

      if (normalized.startsWith('SELECT * FROM production.lesson_plan_review_events')) {
        const matched = reviews.filter(
          r => r.tenant_id === params[0] && r.application_instance_id === params[1] && r.lesson_plan_id === params[2]
        );
        return { rows: matched, rowCount: matched.length } as any;
      }

      if (normalized.startsWith('UPDATE production.lesson_note_records')) {
        const tenantId = String(params[0]);
        const instanceId = String(params[1]);
        const id = String(params[2]);
        const existing = plans.get(id);
        if (!existing || existing.tenant_id !== tenantId || existing.application_instance_id !== instanceId) {
          return { rows: [], rowCount: 0 } as any;
        }
        if (normalized.includes('SET title = $4')) {
          existing.title = params[3];
          existing.topic_title = params[4];
          existing.objective_ids = JSON.parse(String(params[5]));
          existing.note_content = JSON.parse(String(params[6]));
          existing.attachments = JSON.parse(String(params[7]));
          existing.current_version = params[8];
          existing.updated_at = new Date();
        } else if (normalized.includes("approval_status = 'submitted'")) {
          existing.approval_status = 'submitted';
          existing.submitted_at = new Date();
          existing.submitted_by_user_id = params[3];
          existing.rejection_reason = null;
          existing.updated_at = new Date();
        } else if (normalized.includes("approval_status = 'approved'")) {
          existing.approval_status = 'approved';
          existing.approved_at = new Date();
          existing.approved_by_user_id = params[3];
          existing.rejected_at = null;
          existing.rejected_by_user_id = null;
          existing.rejection_reason = null;
          existing.updated_at = new Date();
        } else if (normalized.includes("approval_status = 'rejected'")) {
          existing.approval_status = 'rejected';
          existing.rejected_at = new Date();
          existing.rejected_by_user_id = params[3];
          existing.rejection_reason = params[4];
          existing.updated_at = new Date();
        }
        return { rows: [existing], rowCount: 1 } as any;
      }

      return { rows: [], rowCount: 0 } as any;
    },
    release() {}
  };

  const pool = {
    async connect() {
      return client;
    }
  } as unknown as DatabasePool;

  return { pool, plans, versions, reviews };
}

test('Lesson Planning & Approval lifecycle: draft -> edit (versioned) -> submit -> reject (mandatory reason) -> edit -> resubmit -> approve + CMAG hook', async () => {
  const { pool } = createStatefulLessonPlanningPool();
  const dispatched: Array<{ action: string; lessonPlanId: string }> = [];
  const hook: LessonPlanNotificationHook = {
    async notify(event) {
      dispatched.push({ action: event.action, lessonPlanId: event.lessonPlanId });
      return `notif-${dispatched.length}`;
    }
  };
  const service = new LessonPlanningService(pool, hook);

  const teacherA = makeActor({
    tenantId: TENANT_A,
    userId: TEACHER_A_USER,
    roles: ['teacher'],
    permissions: [PERMISSIONS.lessonPlansRead, PERMISSIONS.lessonPlansManage, PERMISSIONS.lessonPlansSubmit]
  });
  const principalA = makeActor({
    tenantId: TENANT_A,
    userId: PRINCIPAL_A_USER,
    roles: ['principal'],
    permissions: [
      PERMISSIONS.lessonPlansRead,
      PERMISSIONS.lessonPlansReview,
      PERMISSIONS.lessonPlansApprove
    ]
  });

  // 1. Create draft with valid attachment (does not require Teacher Delivery Tracking)
  const created = await service.createLessonPlan(teacherA, INSTANCE_A, {
    assignmentId: ASSIGNMENT_A,
    schoolId: SCHOOL_A,
    academicSession: '2025/2026',
    term: 'First Term',
    classId: CLASS_A,
    classGradeName: 'SS 2',
    section: 'A',
    subjectId: 'MATH-SS2',
    topicTitle: 'Quadratic Equations',
    objectiveIds: ['obj-1'],
    title: 'Week 2: Solving Quadratic Equations by Factorisation',
    noteContent: { intro: 'Warm-up review', steps: ['Factorise x^2 + 5x + 6 = 0'] },
    attachments: [{ storageObjectId: 'obj-123', fileName: 'worksheet.pdf', mimeType: 'application/pdf', sizeBytes: 12000 }]
  });
  assert.equal(created.approvalStatus, 'draft');
  assert.equal(created.currentVersion, 1);

  // 2. Edit draft -> creates immutable version 2
  const edited = await service.updateLessonPlan(teacherA, INSTANCE_A, created.id, {
    title: 'Week 2: Solving Quadratic Equations (Revised)',
    changeSummary: 'Added worked examples'
  });
  assert.equal(edited.currentVersion, 2);

  // 3. Submit for review
  const submitted = await service.submitLessonPlan(teacherA, INSTANCE_A, created.id, 'Ready for HOD review');
  assert.equal(submitted.approvalStatus, 'submitted');
  assert.equal(dispatched.at(-1)?.action, 'submitted');

  // 4. Reject without mandatory reason -> 400 VALIDATION_ERROR
  await assert.rejects(
    () => service.reviewLessonPlan(principalA, INSTANCE_A, created.id, { decision: 'reject', reason: 'no' }),
    (err: unknown) => err instanceof LessonPlanningError && err.code === 'VALIDATION_ERROR' && err.httpStatus === 400
  );

  // 5. Reject with clear reason -> teacher can edit & resubmit
  const rejected = await service.reviewLessonPlan(principalA, INSTANCE_A, created.id, {
    decision: 'reject',
    reason: 'Please add differentiation steps for struggling learners.'
  });
  assert.equal(rejected.approvalStatus, 'rejected');
  assert.match(rejected.rejectionReason || '', /differentiation/);

  const revised = await service.updateLessonPlan(teacherA, INSTANCE_A, created.id, {
    noteContent: { intro: 'Warm-up', differentiation: 'Scaffolded quadratic factor pairs' },
    changeSummary: 'Added differentiation scaffolding'
  });
  assert.equal(revised.currentVersion, 3);

  const resubmitted = await service.submitLessonPlan(teacherA, INSTANCE_A, created.id);
  assert.equal(resubmitted.approvalStatus, 'submitted');
  assert.equal(dispatched.at(-1)?.action, 'resubmitted');

  // 6. Self-approval blocked when author also has approve permission
  const selfApprovingTeacher = makeActor({
    tenantId: TENANT_A,
    userId: TEACHER_A_USER,
    roles: ['department_head'],
    permissions: [PERMISSIONS.lessonPlansApprove]
  });
  await assert.rejects(
    () => service.reviewLessonPlan(selfApprovingTeacher, INSTANCE_A, created.id, { decision: 'approve' }),
    (err: unknown) => err instanceof LessonPlanningError && err.code === 'SELF_APPROVAL_BLOCKED' && err.httpStatus === 403
  );

  // 7. Principal approves cleanly
  const approved = await service.reviewLessonPlan(principalA, INSTANCE_A, created.id, { decision: 'approve' });
  assert.equal(approved.approvalStatus, 'approved');
  assert.equal(approved.approvedByUserId, PRINCIPAL_A_USER);
  assert.equal(dispatched.at(-1)?.action, 'approved');

  // 8. Editing an approved lesson plan is rejected (409 INVALID_STATE)
  await assert.rejects(
    () => service.updateLessonPlan(teacherA, INSTANCE_A, created.id, { title: 'Tampered Title' }),
    (err: unknown) => err instanceof LessonPlanningError && err.code === 'INVALID_STATE' && err.httpStatus === 409
  );

  // 9. Immutable version history & review audit trail preserved
  const detail = await service.getLessonPlanWithHistory(principalA, INSTANCE_A, created.id);
  assert.equal(detail.versions.length, 3);
  assert.deepEqual(detail.versions.map(v => v.versionNumber), [3, 2, 1]);
  assert.ok(detail.reviews.some(r => r.action === 'rejected'));
  assert.ok(detail.reviews.some(r => r.action === 'approved'));
});

test('Lesson Planning cross-tenant isolation & invalid attachment rejection', async () => {
  const { pool } = createStatefulLessonPlanningPool();
  const service = new LessonPlanningService(pool);

  const teacherA = makeActor({
    tenantId: TENANT_A,
    userId: TEACHER_A_USER,
    roles: ['teacher'],
    permissions: [PERMISSIONS.lessonPlansRead, PERMISSIONS.lessonPlansManage]
  });
  const teacherB = makeActor({
    tenantId: TENANT_B,
    userId: TEACHER_B_USER,
    roles: ['principal'],
    permissions: [PERMISSIONS.lessonPlansRead, PERMISSIONS.lessonPlansApprove]
  });

  // Oversized attachment rejected
  await assert.rejects(
    () =>
      service.createLessonPlan(teacherA, INSTANCE_A, {
        assignmentId: ASSIGNMENT_A,
        schoolId: SCHOOL_A,
        academicSession: '2025/2026',
        term: 'First Term',
        classId: CLASS_A,
        classGradeName: 'SS 2',
        subjectId: 'MATH-SS2',
        topicTitle: 'Logarithms',
        title: 'Logarithms Intro',
        noteContent: {},
        attachments: [{ storageObjectId: 'obj-big', fileName: 'huge.bin', mimeType: 'application/octet-stream', sizeBytes: 99_999_999 }]
      }),
    (err: unknown) => err instanceof LessonPlanningError && err.code === 'VALIDATION_ERROR'
  );

  const created = await service.createLessonPlan(teacherA, INSTANCE_A, {
    assignmentId: ASSIGNMENT_A,
    schoolId: SCHOOL_A,
    academicSession: '2025/2026',
    term: 'First Term',
    classId: CLASS_A,
    classGradeName: 'SS 2',
    subjectId: 'MATH-SS2',
    topicTitle: 'Logarithms',
    title: 'Logarithms Intro',
    noteContent: {}
  });

  // Tenant B cannot view or approve Tenant A's lesson plan
  await assert.rejects(
    () => service.getLessonPlanWithHistory(teacherB, INSTANCE_B, created.id),
    (err: unknown) => err instanceof LessonPlanningError && err.code === 'NOT_FOUND' && err.httpStatus === 404
  );
  const tenantBList = await service.listLessonPlans(teacherB, INSTANCE_B);
  assert.equal(tenantBList.length, 0);
});
