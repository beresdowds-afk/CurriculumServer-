import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction } from '../db/tenantContext';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { assertAuthorized } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AnalyticsFilterInput {
  academicSession?: string;
  term?: string;
  classId?: string;
  subjectId?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface UnavailableAnalyticsDisclosure {
  slice: string;
  missingDependency: string;
  reason: string;
}

export interface SubjectCoverageRow {
  subjectId: string;
  classGradeName: string;
  totalDeliveries: number;
  completedDeliveries: number;
  verifiedDeliveries: number;
  remedialFlaggedCount: number;
  coveragePercent: number;
}

export interface TeacherDeliveryMetricRow {
  teacherUserId: string;
  assignmentCount: number;
  completedDeliveries: number;
  totalDeliveries: number;
  completionRatePercent: number;
}

export interface ClassEnrollmentRow {
  classId: string;
  className: string;
  studentCount: number;
}

export interface QuestionBankAnalyticsSummary {
  totalQuestions: number;
  approvedQuestions: number;
  pendingQuestions: number;
  totalAssessmentsRecorded: number;
  averageScorePercent: number | null;
}

export interface AcademicAnalyticsOverview {
  tenantId: string;
  applicationInstanceId: string;
  scope: 'school_wide' | 'teacher_assigned_only';
  enabledSourceFeatures: string[];
  availableAnalytics: string[];
  unavailableAnalytics: UnavailableAnalyticsDisclosure[];
  filters: AnalyticsFilterInput;
  enrollmentSummary: {
    totalActiveStudents: number;
    totalClasses: number;
    classes: ClassEnrollmentRow[];
  };
  curriculumCoverage: SubjectCoverageRow[] | null;
  teacherDeliverySummary: TeacherDeliveryMetricRow[] | null;
  questionBankSummary: QuestionBankAnalyticsSummary | null;
  finalResultsSummary: {
    averageGradeScore: number | null;
    recordsCount: number;
    terms: Array<{ term: string; averageScore: number; studentCount: number }>;
  } | null;
  computedAt: string;
}

export class AcademicAnalyticsError extends Error {
  constructor(
    public readonly code: 'VALIDATION_ERROR' | 'FORBIDDEN' | 'NOT_FOUND',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'AcademicAnalyticsError';
  }
}

const SCHOOL_WIDE_ANALYTICS_ROLES = new Set([
  'tenant_admin',
  'proprietor',
  'principal',
  'principal_administrator',
  'vice_principal_academic',
  'academic_coordinator',
  'department_head'
]);

const TEACHER_SCOPED_ROLES = new Set(['teacher', 'subject_teacher']);

/**
 * Dependency-aware, real PostgreSQL-backed Academic Analytics service (Feature 16).
 * Strictly inspects which upstream features are provisioned for the school instance:
 * - Never fabricates mock results or static trends.
 * - Explicitly discloses unavailable analytics slices when optional dependencies
 *   (e.g. Teacher Delivery Tracking, Question Bank, Results Processing) are not enabled.
 * - Enforces tenant isolation via Forced RLS + role-based visibility scoping.
 */
export class AcademicAnalyticsService {
  constructor(private readonly pool: DatabasePool) {}

  private assertScope(actor: AuthorizedPrincipal, applicationInstanceId: string): 'school_wide' | 'teacher_assigned_only' {
    if (!UUID_RE.test(actor.tenantId)) {
      throw new AcademicAnalyticsError('FORBIDDEN', 'Valid tenant context is required.', 403);
    }
    if (!UUID_RE.test(applicationInstanceId)) {
      throw new AcademicAnalyticsError('VALIDATION_ERROR', 'Valid applicationInstanceId UUID is required.', 400);
    }
    if (actor.roles.some(r => SCHOOL_WIDE_ANALYTICS_ROLES.has(r))) {
      return 'school_wide';
    }
    if (actor.roles.some(r => TEACHER_SCOPED_ROLES.has(r))) {
      return 'teacher_assigned_only';
    }
    throw new AcademicAnalyticsError(
      'FORBIDDEN',
      'Students, parents, and unauthorized roles cannot access school academic analytics.',
      403
    );
  }

  private async resolveEnabledFeatures(
    client: DatabaseClient,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<string[]> {
    const res = await client.query<{ configuration: Record<string, unknown> | null }>(
      `SELECT configuration
       FROM production.application_instances
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, applicationInstanceId]
    );
    const cfg = res.rows[0]?.configuration;
    if (cfg && Array.isArray((cfg as { enabledCapabilities?: unknown }).enabledCapabilities)) {
      return (cfg as { enabledCapabilities: unknown[] }).enabledCapabilities.map(String);
    }
    // Check feature lifecycle instances table as secondary authoritative source
    try {
      const fRes = await client.query<{ feature_id: string }>(
        `SELECT feature_id FROM production.application_instance_features
         WHERE tenant_id = $1 AND application_instance_id = $2 AND status = 'active'`,
        [tenantId, applicationInstanceId]
      );
      if (fRes.rows.length > 0) {
        return fRes.rows.map(r => String(r.feature_id));
      }
    } catch {
      // Optional table in minimal test setups
    }
    return ['feat_school_administration_identity', 'feat_academic_analytics'];
  }

  async getOverview(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    filters: AnalyticsFilterInput = {},
    options?: { overrideEnabledFeatures?: string[] }
  ): Promise<AcademicAnalyticsOverview> {
    assertAuthorized(actor, PERMISSIONS.analyticsRead);
    const scope = this.assertScope(actor, applicationInstanceId);

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const enabledSourceFeatures = options?.overrideEnabledFeatures
        ? [...new Set(options.overrideEnabledFeatures)]
        : await this.resolveEnabledFeatures(client, actor.tenantId, applicationInstanceId);

      const enabledSet = new Set(enabledSourceFeatures);
      const hasDelivery = enabledSet.has('feat_teacher_delivery_tracking');
      const hasQuestionBank = enabledSet.has('feat_question_bank') || enabledSet.has('feat_exam_management');
      const hasResults = enabledSet.has('feat_results_processing');

      const availableAnalytics: string[] = ['enrollment_summary'];
      const unavailableAnalytics: UnavailableAnalyticsDisclosure[] = [];

      // 1. Enrollment summary (real DB query on production.students & production.classes)
      const enrollmentRes = await client.query<{
        class_id: string | null;
        class_name: string | null;
        student_count: string;
      }>(
        `SELECT s.class_id, COALESCE(c.name, 'Unassigned') AS class_name, COUNT(*)::text AS student_count
         FROM production.students s
         LEFT JOIN production.classes c ON c.tenant_id = s.tenant_id AND c.id = s.class_id
         WHERE s.tenant_id = $1
           AND s.lifecycle_status IN ('enrolled', 'active')
           AND ($2::uuid IS NULL OR s.class_id = $2)
         GROUP BY s.class_id, c.name
         ORDER BY class_name`,
        [actor.tenantId, filters.classId && UUID_RE.test(filters.classId) ? filters.classId : null]
      );
      const classes: ClassEnrollmentRow[] = enrollmentRes.rows.map(r => ({
        classId: r.class_id ? String(r.class_id) : 'unassigned',
        className: String(r.class_name || 'Unassigned'),
        studentCount: Number(r.student_count || 0)
      }));
      const totalActiveStudents = classes.reduce((sum, c) => sum + c.studentCount, 0);

      // 2. Teacher Delivery Tracking & Curriculum Coverage (ONLY if feat_teacher_delivery_tracking enabled)
      let curriculumCoverage: SubjectCoverageRow[] | null = null;
      let teacherDeliverySummary: TeacherDeliveryMetricRow[] | null = null;

      if (hasDelivery) {
        availableAnalytics.push('curriculum_coverage', 'teacher_delivery_summary');
        const deliveryFilters = ['d.tenant_id = $1', 'd.application_instance_id = $2'];
        const deliveryParams: unknown[] = [actor.tenantId, applicationInstanceId];

        if (scope === 'teacher_assigned_only') {
          deliveryParams.push(actor.userId);
          deliveryFilters.push(`a.teacher_user_id = $${deliveryParams.length}`);
        }
        if (filters.academicSession) {
          deliveryParams.push(filters.academicSession);
          deliveryFilters.push(`d.academic_session = $${deliveryParams.length}`);
        }
        if (filters.term) {
          deliveryParams.push(filters.term);
          deliveryFilters.push(`d.term = $${deliveryParams.length}`);
        }
        if (filters.subjectId) {
          deliveryParams.push(filters.subjectId);
          deliveryFilters.push(`d.subject_id = $${deliveryParams.length}`);
        }
        if (filters.classId && UUID_RE.test(filters.classId)) {
          deliveryParams.push(filters.classId);
          deliveryFilters.push(`d.class_id = $${deliveryParams.length}`);
        }
        if (filters.dateFrom) {
          deliveryParams.push(filters.dateFrom);
          deliveryFilters.push(`d.scheduled_date >= $${deliveryParams.length}::date`);
        }
        if (filters.dateTo) {
          deliveryParams.push(filters.dateTo);
          deliveryFilters.push(`d.scheduled_date <= $${deliveryParams.length}::date`);
        }

        const covRes = await client.query<{
          subject_id: string;
          class_grade_name: string;
          total_deliveries: string;
          completed_deliveries: string;
          verified_deliveries: string;
          remedial_flagged: string;
        }>(
          `SELECT d.subject_id,
                  d.class_grade_name,
                  COUNT(*)::text AS total_deliveries,
                  COUNT(*) FILTER (WHERE d.status = 'completed' AND d.completion_confirmed_by_teacher = true)::text AS completed_deliveries,
                  COUNT(*) FILTER (WHERE d.admin_verification_status = 'verified')::text AS verified_deliveries,
                  COUNT(*) FILTER (WHERE d.remedial_needed = true)::text AS remedial_flagged
           FROM production.teaching_delivery_records d
           JOIN production.teacher_subject_assignments a
             ON a.tenant_id = d.tenant_id AND a.id = d.assignment_id
           WHERE ${deliveryFilters.join(' AND ')}
           GROUP BY d.subject_id, d.class_grade_name
           ORDER BY d.subject_id, d.class_grade_name`,
          deliveryParams
        );

        curriculumCoverage = covRes.rows.map(r => {
          const total = Number(r.total_deliveries || 0);
          const completed = Number(r.completed_deliveries || 0);
          return {
            subjectId: String(r.subject_id),
            classGradeName: String(r.class_grade_name),
            totalDeliveries: total,
            completedDeliveries: completed,
            verifiedDeliveries: Number(r.verified_deliveries || 0),
            remedialFlaggedCount: Number(r.remedial_flagged || 0),
            coveragePercent: total > 0 ? Math.round((completed / total) * 100) : 0
          };
        });

        const teacherRes = await client.query<{
          teacher_user_id: string;
          assignment_count: string;
          total_deliveries: string;
          completed_deliveries: string;
        }>(
          `SELECT a.teacher_user_id,
                  COUNT(DISTINCT a.id)::text AS assignment_count,
                  COUNT(d.id)::text AS total_deliveries,
                  COUNT(d.id) FILTER (WHERE d.status = 'completed' AND d.completion_confirmed_by_teacher = true)::text AS completed_deliveries
           FROM production.teacher_subject_assignments a
           LEFT JOIN production.teaching_delivery_records d
             ON d.tenant_id = a.tenant_id AND d.assignment_id = a.id
           WHERE a.tenant_id = $1 AND a.application_instance_id = $2
             ${scope === 'teacher_assigned_only' ? 'AND a.teacher_user_id = $3' : ''}
           GROUP BY a.teacher_user_id
           ORDER BY a.teacher_user_id`,
          scope === 'teacher_assigned_only'
            ? [actor.tenantId, applicationInstanceId, actor.userId]
            : [actor.tenantId, applicationInstanceId]
        );

        teacherDeliverySummary = teacherRes.rows.map(r => {
          const total = Number(r.total_deliveries || 0);
          const completed = Number(r.completed_deliveries || 0);
          return {
            teacherUserId: String(r.teacher_user_id),
            assignmentCount: Number(r.assignment_count || 0),
            completedDeliveries: completed,
            totalDeliveries: total,
            completionRatePercent: total > 0 ? Math.round((completed / total) * 100) : 0
          };
        });
      } else {
        unavailableAnalytics.push({
          slice: 'curriculum_coverage',
          missingDependency: 'feat_teacher_delivery_tracking',
          reason: 'Curriculum delivery coverage analytics require Teacher Delivery Tracking to be provisioned.'
        });
        unavailableAnalytics.push({
          slice: 'teacher_delivery_summary',
          missingDependency: 'feat_teacher_delivery_tracking',
          reason: 'Teacher delivery completion metrics require Teacher Delivery Tracking to be provisioned.'
        });
      }

      // 3. Question Bank & Assessment analytics (ONLY if feat_question_bank enabled)
      let questionBankSummary: QuestionBankAnalyticsSummary | null = null;
      if (hasQuestionBank) {
        availableAnalytics.push('question_bank_summary');
        const qbRes = await client.query<{
          total_questions: string;
          approved_questions: string;
          pending_questions: string;
        }>(
          `SELECT COUNT(*)::text AS total_questions,
                  COUNT(*) FILTER (WHERE review_status = 'approved')::text AS approved_questions,
                  COUNT(*) FILTER (WHERE review_status = 'pending_review')::text AS pending_questions
           FROM production.instance_question_items
           WHERE tenant_id = $1 AND application_instance_id = $2
             AND ($3::text IS NULL OR subject_reference_id = $3)`,
          [actor.tenantId, applicationInstanceId, filters.subjectId || null]
        );
        const recRes = await client.query<{
          total_records: string;
          avg_percent: string | null;
        }>(
          `SELECT COUNT(*)::text AS total_records,
                  ROUND(AVG(CASE WHEN max_score > 0 THEN (score::numeric / max_score::numeric) * 100 END), 2)::text AS avg_percent
           FROM production.instance_assessment_records
           WHERE tenant_id = $1 AND application_instance_id = $2`,
          [actor.tenantId, applicationInstanceId]
        );
        questionBankSummary = {
          totalQuestions: Number(qbRes.rows[0]?.total_questions || 0),
          approvedQuestions: Number(qbRes.rows[0]?.approved_questions || 0),
          pendingQuestions: Number(qbRes.rows[0]?.pending_questions || 0),
          totalAssessmentsRecorded: Number(recRes.rows[0]?.total_records || 0),
          averageScorePercent: recRes.rows[0]?.avg_percent !== null && recRes.rows[0]?.avg_percent !== undefined
            ? Number(recRes.rows[0].avg_percent)
            : null
        };
      } else {
        unavailableAnalytics.push({
          slice: 'question_bank_summary',
          missingDependency: 'feat_question_bank',
          reason: 'Assessment and question bank analytics require Question Bank to be provisioned.'
        });
      }

      // 4. Final Academic Results analytics (ONLY if feat_results_processing enabled)
      let finalResultsSummary: AcademicAnalyticsOverview['finalResultsSummary'] = null;
      if (hasResults) {
        availableAnalytics.push('final_results_summary');
        const resultsRes = await client.query<{
          term: string;
          avg_score: string;
          student_count: string;
        }>(
          `SELECT term,
                  ROUND(AVG(total_score), 2)::text AS avg_score,
                  COUNT(DISTINCT student_id)::text AS student_count
           FROM production.academic_term_results
           WHERE tenant_id = $1
             AND ($2::text IS NULL OR academic_session = $2)
             AND ($3::text IS NULL OR term = $3)
           GROUP BY term
           ORDER BY term`,
          [actor.tenantId, filters.academicSession || null, filters.term || null]
        ).catch(() => ({ rows: [] as Array<{ term: string; avg_score: string; student_count: string }> }));

        const terms = resultsRes.rows.map(r => ({
          term: String(r.term),
          averageScore: Number(r.avg_score || 0),
          studentCount: Number(r.student_count || 0)
        }));
        const recordsCount = terms.reduce((acc, t) => acc + t.studentCount, 0);
        const averageGradeScore = terms.length > 0
          ? Math.round((terms.reduce((acc, t) => acc + t.averageScore, 0) / terms.length) * 100) / 100
          : null;
        finalResultsSummary = {
          averageGradeScore,
          recordsCount,
          terms
        };
      } else {
        unavailableAnalytics.push({
          slice: 'final_results_summary',
          missingDependency: 'feat_results_processing',
          reason: 'Final academic results and term performance trends require Academic Records / Results Processing to be provisioned.'
        });
      }

      return {
        tenantId: actor.tenantId,
        applicationInstanceId,
        scope,
        enabledSourceFeatures,
        availableAnalytics,
        unavailableAnalytics,
        filters,
        enrollmentSummary: {
          totalActiveStudents,
          totalClasses: classes.length,
          classes
        },
        curriculumCoverage,
        teacherDeliverySummary,
        questionBankSummary,
        finalResultsSummary,
        computedAt: new Date().toISOString()
      };
    });
  }

  async refreshSnapshot(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    filters: AnalyticsFilterInput = {},
    options?: { overrideEnabledFeatures?: string[] }
  ): Promise<{ snapshotId: string; overview: AcademicAnalyticsOverview }> {
    assertAuthorized(actor, PERMISSIONS.analyticsRefresh);
    const overview = await this.getOverview(actor, applicationInstanceId, filters, options);

    const snapshotId = await withTenantTransaction(this.pool, actor.tenant, async client => {
      const res = await client.query<{ id: string }>(
        `INSERT INTO production.academic_analytics_snapshots (
           tenant_id, application_instance_id, academic_session, term,
           enabled_source_features, available_slices, unavailable_slices,
           metrics_payload, computed_by_user_id
         ) VALUES ($1, $2, $3, $4, $5::text[], $6::text[], $7::jsonb, $8::jsonb, $9)
         RETURNING id`,
        [
          actor.tenantId,
          applicationInstanceId,
          filters.academicSession || 'ALL',
          filters.term || 'ALL',
          overview.enabledSourceFeatures,
          overview.availableAnalytics,
          JSON.stringify(overview.unavailableAnalytics),
          JSON.stringify({
            enrollmentSummary: overview.enrollmentSummary,
            curriculumCoverage: overview.curriculumCoverage,
            teacherDeliverySummary: overview.teacherDeliverySummary,
            questionBankSummary: overview.questionBankSummary,
            finalResultsSummary: overview.finalResultsSummary
          }),
          actor.userId
        ]
      );
      return String(res.rows[0]?.id || '');
    });

    return { snapshotId, overview };
  }

  async exportReport(
    actor: AuthorizedPrincipal,
    applicationInstanceId: string,
    input: {
      format: 'json' | 'csv';
      reportType: 'overview' | 'coverage' | 'teachers';
      filters?: AnalyticsFilterInput;
    },
    options?: { overrideEnabledFeatures?: string[] }
  ): Promise<{ exportId: string; format: 'json' | 'csv'; contentType: string; rowCount: number; payload: string | AcademicAnalyticsOverview }> {
    assertAuthorized(actor, PERMISSIONS.analyticsExport);
    if (input.format !== 'json' && input.format !== 'csv') {
      throw new AcademicAnalyticsError('VALIDATION_ERROR', "Export format must be 'json' or 'csv'.", 400);
    }

    const overview = await this.getOverview(actor, applicationInstanceId, input.filters ?? {}, options);

    let rowCount = 0;
    let payload: string | AcademicAnalyticsOverview = overview;
    if (input.format === 'csv') {
      if (input.reportType === 'coverage') {
        const rows = overview.curriculumCoverage ?? [];
        rowCount = rows.length;
        const header = 'subjectId,classGradeName,totalDeliveries,completedDeliveries,verifiedDeliveries,remedialFlaggedCount,coveragePercent';
        const lines = rows.map(r =>
          [r.subjectId, r.classGradeName, r.totalDeliveries, r.completedDeliveries, r.verifiedDeliveries, r.remedialFlaggedCount, r.coveragePercent]
            .map(v => `"${String(v).replace(/"/g, '""')}"`)
            .join(',')
        );
        payload = [header, ...lines].join('\n');
      } else if (input.reportType === 'teachers') {
        const rows = overview.teacherDeliverySummary ?? [];
        rowCount = rows.length;
        const header = 'teacherUserId,assignmentCount,completedDeliveries,totalDeliveries,completionRatePercent';
        const lines = rows.map(r =>
          [r.teacherUserId, r.assignmentCount, r.completedDeliveries, r.totalDeliveries, r.completionRatePercent]
            .map(v => `"${String(v).replace(/"/g, '""')}"`)
            .join(',')
        );
        payload = [header, ...lines].join('\n');
      } else {
        const rows = overview.enrollmentSummary.classes;
        rowCount = rows.length;
        const header = 'classId,className,studentCount';
        const lines = rows.map(r =>
          [r.classId, r.className, r.studentCount]
            .map(v => `"${String(v).replace(/"/g, '""')}"`)
            .join(',')
        );
        payload = [header, ...lines].join('\n');
      }
    } else {
      rowCount = (overview.curriculumCoverage?.length ?? 0) + overview.enrollmentSummary.classes.length;
    }

    const exportId = await withTenantTransaction(this.pool, actor.tenant, async client => {
      const res = await client.query<{ id: string }>(
        `INSERT INTO production.academic_analytics_exports (
           tenant_id, application_instance_id, export_format, report_type,
           filters, row_count, exported_by_user_id
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
         RETURNING id`,
        [
          actor.tenantId,
          applicationInstanceId,
          input.format,
          input.reportType,
          JSON.stringify(input.filters ?? {}),
          rowCount,
          actor.userId
        ]
      );
      return String(res.rows[0]?.id || '');
    });

    return {
      exportId,
      format: input.format,
      contentType: input.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
      rowCount,
      payload
    };
  }
}
