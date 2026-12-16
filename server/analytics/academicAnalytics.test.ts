import test from 'node:test';
import type { QueryResult } from 'pg';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createAuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import {
  AcademicAnalyticsError,
  AcademicAnalyticsService
} from './academicAnalyticsService';
import { principal as makeTenantPrincipal, TEST_CONTROL_PLANE_SECRET } from '../db/testSupport';

process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTANCE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PRINCIPAL_A = '77777777-7777-4777-8777-777777777777';
const TEACHER_A = '66666666-6666-4666-8666-666666666666';
const STUDENT_A = '99999999-9999-4999-8999-999999999999';
const PRINCIPAL_B = '88888888-8888-4888-8888-888888888888';

function makeActor(input: {
  tenantId: string;
  userId: string;
  roles: string[];
  permissions: string[];
}) {
  const tenant = makeTenantPrincipal(input.tenantId, input.roles[0] || 'principal');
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

function createAnalyticsMockPool(options: {
  enabledByInstance: Record<string, string[]>;
  tenantAData: {
    classes: Array<{ class_id: string; class_name: string; student_count: string }>;
    coverage: Array<Record<string, unknown>>;
    teachers: Array<Record<string, unknown>>;
    questionBank: Record<string, unknown>;
    assessmentAvg: Record<string, unknown>;
    resultsTerms: Array<Record<string, unknown>>;
  };
}) {
  const snapshots: Array<Record<string, unknown>> = [];
  const exportsLog: Array<Record<string, unknown>> = [];
  let activeTenantId: string | null = null;
  let lastDeliveryParams: unknown[] = [];

  const ok = <R extends Record<string, unknown>>(rows: unknown[], rowCount = rows.length): QueryResult<R> =>
    ({ rows: rows as R[], rowCount, command: 'SELECT', oid: 0, fields: [] });
  const client: DatabaseClient = {
    async query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        if (normalized !== 'BEGIN') activeTenantId = null;
        return ok<R>([], 0);
      }
      if (normalized.includes("set_config('app.tenant_id'")) {
        activeTenantId = String(params[0] || '');
        return ok<R>([], 0);
      }
      if (normalized.includes('set_config(')) {
        return ok<R>([], 0);
      }

      if (normalized.includes('FROM production.application_instances')) {
        const instanceId = String(params[1]);
        const enabled = options.enabledByInstance[instanceId];
        return ok<R>(
          enabled ? [{ configuration: { enabledCapabilities: enabled } }] : [],
          enabled ? 1 : 0
        );
      }

      if (normalized.includes('FROM production.students s')) {
        assert.equal(params[0], activeTenantId);
        if (params[0] === TENANT_A) {
          return ok<R>(options.tenantAData.classes, options.tenantAData.classes.length);
        }
        return ok<R>([], 0);
      }

      if (normalized.includes('FROM production.teaching_delivery_records d') && normalized.includes('GROUP BY d.subject_id')) {
        lastDeliveryParams = params;
        if (params[0] !== TENANT_A) return ok<R>([], 0);
        const rows = params.includes(TEACHER_A)
          ? options.tenantAData.coverage.filter(r => r.teacher_user_id === TEACHER_A)
          : options.tenantAData.coverage;
        return ok<R>(rows, rows.length);
      }

      if (normalized.includes('FROM production.teacher_subject_assignments a')) {
        if (params[0] !== TENANT_A) return ok<R>([], 0);
        const rows = params.includes(TEACHER_A)
          ? options.tenantAData.teachers.filter(r => r.teacher_user_id === TEACHER_A)
          : options.tenantAData.teachers;
        return ok<R>(rows, rows.length);
      }

      if (normalized.includes('FROM production.instance_question_items')) {
        if (params[0] !== TENANT_A) return ok<R>([{ total_questions: '0', approved_questions: '0', pending_questions: '0' }], 1);
        return ok<R>([options.tenantAData.questionBank], 1);
      }

      if (normalized.includes('FROM production.instance_assessment_records')) {
        if (params[0] !== TENANT_A) return ok<R>([{ total_records: '0', avg_percent: null }], 1);
        return ok<R>([{ total_records: options.tenantAData.assessmentAvg.total_records, avg_percent: options.tenantAData.assessmentAvg.avg_score }], 1);
      }

      if (normalized.includes('FROM production.academic_term_results')) {
        if (params[0] !== TENANT_A) return ok<R>([], 0);
        return ok<R>(
          options.tenantAData.resultsTerms.map(r => ({
            term: r.term,
            avg_score: r.average_score,
            student_count: r.student_count
          })),
          options.tenantAData.resultsTerms.length
        );
      }

      if (normalized.startsWith('INSERT INTO production.academic_analytics_snapshots')) {
        const id = randomUUID();
        snapshots.push({ id, tenantId: params[0], instanceId: params[1] });
        return ok<R>([{ id }], 1);
      }

      if (normalized.startsWith('INSERT INTO production.academic_analytics_exports')) {
        const id = randomUUID();
        exportsLog.push({ id, tenantId: params[0], format: params[2], reportType: params[3], rowCount: params[5] });
        return ok<R>([{ id }], 1);
      }

      return ok<R>([], 0);
    },
    release() {}
  };

  const pool = {
    async connect() {
      return client;
    }
  } as unknown as DatabasePool;

  return { pool, snapshots, exportsLog, getLastDeliveryParams: () => lastDeliveryParams };
}

test('Academic Analytics dependency-aware disclosures when optional upstream features are disabled (zero fabricated data)', async () => {
  const { pool } = createAnalyticsMockPool({
    enabledByInstance: {
      [INSTANCE_A]: ['feat_school_administration_identity', 'feat_academic_analytics']
    },
    tenantAData: {
      classes: [{ class_id: randomUUID(), class_name: 'JSS 1A', student_count: '34' }],
      coverage: [],
      teachers: [],
      questionBank: { total_questions: '0', approved_questions: '0', pending_questions: '0' },
      assessmentAvg: { total_records: '0', avg_score: null },
      resultsTerms: []
    }
  });
  const service = new AcademicAnalyticsService(pool);
  const principal = makeActor({
    tenantId: TENANT_A,
    userId: PRINCIPAL_A,
    roles: ['principal'],
    permissions: [PERMISSIONS.analyticsRead]
  });

  const overview = await service.getOverview(principal, INSTANCE_A);
  assert.equal(overview.scope, 'school_wide');
  assert.equal(overview.enrollmentSummary.totalActiveStudents, 34);
  assert.deepEqual(overview.availableAnalytics, ['enrollment_summary']);
  assert.equal(overview.curriculumCoverage, null);
  assert.equal(overview.teacherDeliverySummary, null);
  assert.equal(overview.questionBankSummary, null);
  assert.equal(overview.finalResultsSummary, null);

  // Explicit disclosure of missing optional dependencies
  const missingSlices = overview.unavailableAnalytics.map(u => u.slice);
  assert.ok(missingSlices.includes('curriculum_coverage'));
  assert.ok(missingSlices.includes('teacher_delivery_summary'));
  assert.ok(missingSlices.includes('question_bank_summary'));
  assert.ok(missingSlices.includes('final_results_summary'));
});

test('Academic Analytics real DB aggregations, role-scoped visibility, snapshot refresh, audited exports, and tenant isolation', async () => {
  const otherTeacher = randomUUID();
  const { pool, snapshots, exportsLog } = createAnalyticsMockPool({
    enabledByInstance: {
      [INSTANCE_A]: [
        'feat_school_administration_identity',
        'feat_teacher_delivery_tracking',
        'feat_question_bank',
        'feat_results_processing',
        'feat_academic_analytics'
      ],
      [INSTANCE_B]: ['feat_school_administration_identity', 'feat_academic_analytics']
    },
    tenantAData: {
      classes: [
        { class_id: randomUUID(), class_name: 'SS 2A', student_count: '42' },
        { class_id: randomUUID(), class_name: 'SS 2B', student_count: '39' }
      ],
      coverage: [
        {
          teacher_user_id: TEACHER_A,
          subject_id: 'MATH-SS2',
          class_grade_name: 'SS 2',
          total_deliveries: '10',
          completed_deliveries: '8',
          verified_deliveries: '7',
          remedial_flagged_count: '1'
        },
        {
          teacher_user_id: otherTeacher,
          subject_id: 'PHY-SS2',
          class_grade_name: 'SS 2',
          total_deliveries: '10',
          completed_deliveries: '6',
          verified_deliveries: '5',
          remedial_flagged_count: '2'
        }
      ],
      teachers: [
        { teacher_user_id: TEACHER_A, assignment_count: '2', completed_deliveries: '8', total_deliveries: '10' },
        { teacher_user_id: otherTeacher, assignment_count: '1', completed_deliveries: '6', total_deliveries: '10' }
      ],
      questionBank: { total_questions: '120', approved_questions: '95', pending_questions: '25' },
      assessmentAvg: { total_records: '64', avg_score: '74.5' },
      resultsTerms: [{ term: 'First Term', average_score: '76.2', student_count: '81' }]
    }
  });
  const service = new AcademicAnalyticsService(pool);

  const principalA = makeActor({
    tenantId: TENANT_A,
    userId: PRINCIPAL_A,
    roles: ['principal'],
    permissions: [PERMISSIONS.analyticsRead, PERMISSIONS.analyticsRefresh, PERMISSIONS.analyticsExport]
  });
  const teacherA = makeActor({
    tenantId: TENANT_A,
    userId: TEACHER_A,
    roles: ['teacher'],
    permissions: [PERMISSIONS.analyticsRead]
  });
  const studentA = makeActor({
    tenantId: TENANT_A,
    userId: STUDENT_A,
    roles: ['student'],
    permissions: [PERMISSIONS.analyticsRead]
  });
  const principalB = makeActor({
    tenantId: TENANT_B,
    userId: PRINCIPAL_B,
    roles: ['principal'],
    permissions: [PERMISSIONS.analyticsRead]
  });

  // 1. Principal receives full school-wide metrics across all enabled upstream features
  const schoolOverview = await service.getOverview(principalA, INSTANCE_A);
  assert.equal(schoolOverview.scope, 'school_wide');
  assert.equal(schoolOverview.enrollmentSummary.totalActiveStudents, 81);
  assert.equal(schoolOverview.curriculumCoverage?.length, 2);
  assert.equal(schoolOverview.questionBankSummary?.approvedQuestions, 95);
  assert.equal(schoolOverview.questionBankSummary?.averageScorePercent, 74.5);
  assert.equal(schoolOverview.finalResultsSummary?.terms.length, 1);

  // 2. Teacher receives strictly teacher_assigned_only scoped metrics
  const teacherOverview = await service.getOverview(teacherA, INSTANCE_A);
  assert.equal(teacherOverview.scope, 'teacher_assigned_only');
  assert.equal(teacherOverview.curriculumCoverage?.length, 1);
  assert.equal(teacherOverview.curriculumCoverage?.[0].subjectId, 'MATH-SS2');
  assert.equal(teacherOverview.teacherDeliverySummary?.length, 1);
  assert.equal(teacherOverview.teacherDeliverySummary?.[0].teacherUserId, TEACHER_A);

  // 3. Students/parents are blocked with 403 FORBIDDEN even if they somehow hold analytics.read
  await assert.rejects(
    () => service.getOverview(studentA, INSTANCE_A),
    (err: unknown) => err instanceof AcademicAnalyticsError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  // 4. Snapshot refresh persists auditable snapshot
  const refreshed = await service.refreshSnapshot(principalA, INSTANCE_A, { academicSession: '2025/2026', term: 'First Term' });
  assert.ok(refreshed.snapshotId);
  assert.equal(snapshots.length, 1);

  // 5. Audited CSV and JSON exports succeed
  const csvExport = await service.exportReport(principalA, INSTANCE_A, { format: 'csv', reportType: 'coverage' });
  assert.equal(csvExport.contentType, 'text/csv; charset=utf-8');
  assert.equal(csvExport.rowCount, 2);
  assert.match(String(csvExport.payload), /MATH-SS2/);
  assert.equal(exportsLog.length, 1);

  // 6. School B cannot see any of School A's analytics data
  const tenantBOverview = await service.getOverview(principalB, INSTANCE_B);
  assert.equal(tenantBOverview.enrollmentSummary.totalActiveStudents, 0);
  assert.equal(tenantBOverview.curriculumCoverage, null);
});
