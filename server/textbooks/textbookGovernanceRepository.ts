import type {
  GovernedIllustrationMetadata,
  IndependentTextbookQaReport,
  ResolvedEffectiveTextbookPolicy,
  TextbookGenerationPolicyRecord,
  TextbookGovernanceDashboardMetrics,
  TextbookGovernanceMatrixRow,
  TextbookIllustrationValidationStatus,
  TextbookPolicyActivationHistoryRecord,
  TextbookPolicyScopeLevel,
  TextbookPolicyVersionRecord,
  UpsertTextbookPolicyRequest
} from '../../packages/shared-types/src/textbookGovernance';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { CentralTextbookError } from './centralTextbookRepository';
import { diffPolicyRules } from './textbookPolicyEngine';

export interface GovernanceAuditLogRecord {
  id: string;
  eventType: string;
  entityType: string;
  entityId: string;
  actor: string;
  actorRole: string;
  summary: string;
  payload: Record<string, unknown>;
  correlationId: string | null;
  recordedAt: string;
}

export interface ResolvedGenerationContextRecord {
  id: string;
  generationJobId: string | null;
  textbookId: string | null;
  educationLevelId: string;
  classGradeId: string;
  classGradeName: string;
  subjectId: string;
  subjectName: string;
  curriculumVersionId: string;
  academicSession: string;
  globalPolicyVersionId: string;
  classPolicyVersionId: string | null;
  subjectClassPolicyVersionId: string | null;
  resolvedPolicy: ResolvedEffectiveTextbookPolicy;
  compiledSystemInstruction: string;
  curriculumSnapshotChecksum: string;
  resolutionChecksum: string;
  isTestGeneration: boolean;
  initiatedBy: string;
  createdAt: string;
}

export interface TextbookGovernanceRepositoryContract {
  getDashboardMetrics(actor: VerifiedTenantPrincipal): Promise<TextbookGovernanceDashboardMetrics>;
  getDynamicCurriculumMatrix(
    actor: VerifiedTenantPrincipal,
    filters?: {
      educationLevelId?: string;
      classGradeId?: string;
      subjectId?: string;
      curriculumVersionId?: string;
      search?: string;
    }
  ): Promise<TextbookGovernanceMatrixRow[]>;
  listPolicies(
    actor: VerifiedTenantPrincipal,
    filters?: {
      scopeLevel?: TextbookPolicyScopeLevel;
      educationLevelId?: string;
      classGradeId?: string;
      subjectId?: string;
      enabled?: boolean;
    }
  ): Promise<TextbookGenerationPolicyRecord[]>;
  getPolicyById(
    actor: VerifiedTenantPrincipal,
    policyId: string
  ): Promise<TextbookGenerationPolicyRecord | undefined>;
  listPolicyVersions(
    actor: VerifiedTenantPrincipal,
    policyId: string
  ): Promise<TextbookPolicyVersionRecord[]>;
  listActivationHistory(
    actor: VerifiedTenantPrincipal,
    policyId: string
  ): Promise<TextbookPolicyActivationHistoryRecord[]>;
  upsertPolicy(
    actor: VerifiedTenantPrincipal,
    input: UpsertTextbookPolicyRequest
  ): Promise<{ policy: TextbookGenerationPolicyRecord; version: TextbookPolicyVersionRecord }>;
  activatePolicyVersion(
    actor: VerifiedTenantPrincipal,
    policyId: string,
    versionId: string,
    reason: string
  ): Promise<TextbookGenerationPolicyRecord>;
  rollbackPolicyToVersion(
    actor: VerifiedTenantPrincipal,
    policyId: string,
    targetVersionId: string,
    reason: string
  ): Promise<TextbookGenerationPolicyRecord>;
  togglePolicyEnabled(
    actor: VerifiedTenantPrincipal,
    policyId: string,
    enabled: boolean,
    reason: string
  ): Promise<TextbookGenerationPolicyRecord>;
  findApplicablePoliciesForScope(
    actor: VerifiedTenantPrincipal,
    scope: {
      educationLevelId: string;
      classGradeId: string;
      subjectId: string;
      curriculumVersionId?: string | null;
      academicSession?: string;
    }
  ): Promise<{
    globalPolicy: TextbookGenerationPolicyRecord | null;
    classLevelPolicy: TextbookGenerationPolicyRecord | null;
    subjectClassPolicy: TextbookGenerationPolicyRecord | null;
  }>;
  saveResolvedGenerationContext(
    actor: VerifiedTenantPrincipal,
    input: {
      generationJobId?: string | null;
      textbookId?: string | null;
      resolvedPolicy: ResolvedEffectiveTextbookPolicy;
      compiledSystemInstruction: string;
      curriculumSnapshotChecksum: string;
      isTestGeneration?: boolean;
    }
  ): Promise<ResolvedGenerationContextRecord>;
  getLatestResolvedContextForTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string
  ): Promise<ResolvedGenerationContextRecord | undefined>;
  recordGovernanceAuditLog(
    actor: VerifiedTenantPrincipal,
    input: {
      eventType: string;
      entityType: string;
      entityId: string;
      summary: string;
      payload?: Record<string, unknown>;
      correlationId?: string | null;
    }
  ): Promise<void>;
  listGovernanceAuditLogs(
    actor: VerifiedTenantPrincipal,
    limit?: number
  ): Promise<GovernanceAuditLogRecord[]>;
  getIllustrationsForTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string
  ): Promise<GovernedIllustrationMetadata[]>;
  updateIllustrationVerification(
    actor: VerifiedTenantPrincipal,
    illustrationId: string,
    patch: {
      mediaAssetId?: string | null;
      imageModel?: string | null;
      validationStatus: TextbookIllustrationValidationStatus;
      lessonConsistencyVerified: boolean;
      visualVerificationReport: GovernedIllustrationMetadata['visualVerificationReport'];
    }
  ): Promise<GovernedIllustrationMetadata>;
  saveIndependentQaReport(
    actor: VerifiedTenantPrincipal,
    report: IndependentTextbookQaReport,
    resolvedContextId?: string | null
  ): Promise<IndependentTextbookQaReport>;
  flagTextbooksForCurriculumVersionChange(
    actor: VerifiedTenantPrincipal,
    curriculumVersionId: string,
    reason: string
  ): Promise<number>;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
}

function mapPolicyVersion(row: Record<string, unknown>): TextbookPolicyVersionRecord {
  return {
    id: String(row.id),
    policyId: String(row.policy_id),
    versionNumber: Number(row.version_number),
    previousVersionId: row.previous_version_id ? String(row.previous_version_id) : null,
    status: String(row.status) as TextbookPolicyVersionRecord['status'],
    rules: (row.rules || {}) as TextbookPolicyVersionRecord['rules'],
    changedFields: Array.isArray(row.changed_fields) ? row.changed_fields.map(String) : [],
    changeReason: row.change_reason ? String(row.change_reason) : '',
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at)
  };
}

function mapPolicy(row: Record<string, unknown>, activeVersion?: TextbookPolicyVersionRecord | null): TextbookGenerationPolicyRecord {
  return {
    id: String(row.id),
    scopeLevel: String(row.scope_level) as TextbookPolicyScopeLevel,
    educationLevelId: row.education_level_id ? String(row.education_level_id) : null,
    educationLevelName: row.education_level_name ? String(row.education_level_name) : null,
    classGradeId: row.class_grade_id ? String(row.class_grade_id) : null,
    classGradeName: row.class_grade_name ? String(row.class_grade_name) : null,
    subjectId: row.subject_id ? String(row.subject_id) : null,
    subjectName: row.subject_name ? String(row.subject_name) : null,
    curriculumVersionId: row.curriculum_version_id ? String(row.curriculum_version_id) : null,
    academicSession: row.academic_session ? String(row.academic_session) : '',
    policyCode: String(row.policy_code),
    title: String(row.title),
    enabled: Boolean(row.enabled),
    activeVersionId: row.active_version_id ? String(row.active_version_id) : null,
    currentVersionNumber: Number(row.current_version_number ?? 0),
    activeVersion: activeVersion ?? null,
    createdBy: String(row.created_by),
    updatedBy: String(row.updated_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapIllustration(row: Record<string, unknown>): GovernedIllustrationMetadata {
  return {
    id: String(row.id),
    textbookId: String(row.textbook_id),
    chapterId: row.chapter_id ? String(row.chapter_id) : null,
    sectionId: row.section_id ? String(row.section_id) : null,
    topicId: row.topic_id ? String(row.topic_id) : null,
    learningObjectiveIds: Array.isArray(row.learning_objective_ids)
      ? row.learning_objective_ids.map(String)
      : row.learning_objective_id
        ? [String(row.learning_objective_id)]
        : [],
    illustrationTitle: String(row.illustration_title || row.caption || 'Textbook Illustration'),
    illustrationType: String(row.illustration_type || 'diagram') as GovernedIllustrationMetadata['illustrationType'],
    conceptDescription: row.concept_description ? String(row.concept_description) : '',
    visualGenerationSpec: (row.visual_generation_spec || {}) as GovernedIllustrationMetadata['visualGenerationSpec'],
    requiredComponents: Array.isArray(row.required_components) && row.required_components.length > 0
      ? row.required_components.map(String)
      : Array.isArray(row.labels)
        ? row.labels.map(String)
        : [],
    requiredLabels: Array.isArray(row.labels) ? row.labels.map(String) : [],
    caption: row.caption ? String(row.caption) : '',
    verbalExplanation: String(row.verbal_explanation || row.concept_description || ''),
    valuesUnitsSymbols: Array.isArray(row.values_units_symbols) ? row.values_units_symbols.map(String) : [],
    accessibilityDescription: String(row.accessibility_description || row.age_appropriateness_note || row.caption || ''),
    validationStatus: String(row.validation_status || 'pending_validation') as TextbookIllustrationValidationStatus,
    lessonConsistencyVerified: Boolean(row.lesson_consistency_verified),
    mediaAssetId: row.media_asset_id ? String(row.media_asset_id) : null,
    imageModel: row.image_model ? String(row.image_model) : null,
    visualVerificationReport: (row.visual_verification_report || null) as GovernedIllustrationMetadata['visualVerificationReport']
  };
}

function buildDefaultPolicyCode(input: UpsertTextbookPolicyRequest): string {
  if (input.policyCode?.trim()) {
    return input.policyCode.trim().toUpperCase().replace(/[^A-Z0-9_-]+/g, '-');
  }
  if (input.scopeLevel === 'global') return 'POLICY-GLOBAL-CORE';
  if (input.scopeLevel === 'class_level') {
    const cls = (input.classGradeId || 'CLASS').toUpperCase().replace(/[^A-Z0-9]+/g, '-');
    return `POLICY-CLASS-${cls}`.slice(0, 110);
  }
  const cls = (input.classGradeId || 'CLASS').toUpperCase().replace(/[^A-Z0-9]+/g, '-');
  const subj = (input.subjectId || 'SUBJ').toUpperCase().replace(/[^A-Z0-9]+/g, '-');
  return `POLICY-SUBJ-${cls}-${subj}`.slice(0, 110);
}

export class TextbookGovernanceRepository implements TextbookGovernanceRepositoryContract {
  constructor(private readonly pool: DatabasePool) {}

  private assertSuperAdmin(actor: VerifiedTenantPrincipal): string {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError(
        'FORBIDDEN',
        'Only Super Admin control-plane operators may access or manage textbook generation governance policies.'
      );
    }
    return actor.email || actor.userId || 'super_admin';
  }

  async getDashboardMetrics(actor: VerifiedTenantPrincipal): Promise<TextbookGovernanceDashboardMetrics> {
    this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const policyStats = await client.query<{
        active_policies: string;
        disabled_policies: string;
        configured_subjects: string;
        configured_classes: string;
      }>(`
        SELECT
          count(*) FILTER (WHERE enabled = true AND active_version_id IS NOT NULL)::text AS active_policies,
          count(*) FILTER (WHERE enabled = false)::text AS disabled_policies,
          count(DISTINCT subject_id) FILTER (WHERE subject_id IS NOT NULL)::text AS configured_subjects,
          count(DISTINCT class_grade_id) FILTER (WHERE class_grade_id IS NOT NULL)::text AS configured_classes
        FROM central_textbooks.textbook_generation_policies
      `);

      const bookStats = await client.query<{
        generated_total: string;
        awaiting_validation: string;
        requiring_correction: string;
        awaiting_approval: string;
        published_total: string;
        test_generations: string;
        drift_flagged: string;
      }>(`
        SELECT
          count(*) FILTER (WHERE COALESCE(is_test_generation, false) = false)::text AS generated_total,
          count(*) FILTER (WHERE COALESCE(is_test_generation, false) = false AND latest_qa_decision IS NULL AND publication_status IN ('draft', 'generated'))::text AS awaiting_validation,
          count(*) FILTER (WHERE COALESCE(is_test_generation, false) = false AND latest_qa_decision IN ('reject', 'correction_required'))::text AS requiring_correction,
          count(*) FILTER (WHERE COALESCE(is_test_generation, false) = false AND latest_qa_decision IN ('eligible_for_academic_review', 'eligible_for_review_and_approval') AND editorial_approval_status <> 'approved' AND publication_status <> 'published')::text AS awaiting_approval,
          count(*) FILTER (WHERE publication_status = 'published' AND COALESCE(is_test_generation, false) = false)::text AS published_total,
          count(*) FILTER (WHERE COALESCE(is_test_generation, false) = true)::text AS test_generations,
          count(*) FILTER (WHERE COALESCE(curriculum_change_review_required, false) = true)::text AS drift_flagged
        FROM production.central_textbooks
      `);

      const jobStats = await client.query<{ failed_jobs: string }>(`
        SELECT count(*) FILTER (WHERE status IN ('failed', 'paused_for_recovery'))::text AS failed_jobs
        FROM production.central_textbook_generation_jobs
      `);

      const p = policyStats.rows[0];
      const b = bookStats.rows[0];
      const j = jobStats.rows[0];

      return {
        totalConfiguredSubjects: Number(p?.configured_subjects || 0),
        totalConfiguredClasses: Number(p?.configured_classes || 0),
        activeGenerationPolicies: Number(p?.active_policies || 0),
        disabledGenerationPolicies: Number(p?.disabled_policies || 0),
        textbooksGenerated: Number(b?.generated_total || 0),
        textbooksAwaitingValidation: Number(b?.awaiting_validation || 0),
        textbooksRequiringCorrection: Number(b?.requiring_correction || 0),
        textbooksAwaitingApproval: Number(b?.awaiting_approval || 0),
        publishedTextbooks: Number(b?.published_total || 0),
        failedGenerationJobs: Number(j?.failed_jobs || 0),
        testGenerationsCount: Number(b?.test_generations || 0),
        curriculumDriftFlaggedCount: Number(b?.drift_flagged || 0)
      };
    });
  }

  /**
   * Dynamically reads every Education Level -> Class Grade -> Subject -> Curriculum Version
   * directly from the central NERDC curriculum database and joins active policies & textbooks.
   * Zero hardcoded classes or subjects.
   */
  async getDynamicCurriculumMatrix(
    actor: VerifiedTenantPrincipal,
    filters: {
      educationLevelId?: string;
      classGradeId?: string;
      subjectId?: string;
      curriculumVersionId?: string;
      search?: string;
    } = {}
  ): Promise<TextbookGovernanceMatrixRow[]> {
    this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const conditions: string[] = [];
      const values: unknown[] = [];

      if (filters.educationLevelId?.trim()) {
        values.push(filters.educationLevelId.trim());
        conditions.push(`el.id = $${values.length}`);
      }
      if (filters.classGradeId?.trim()) {
        values.push(filters.classGradeId.trim());
        conditions.push(`cg.id = $${values.length}`);
      }
      if (filters.subjectId?.trim()) {
        values.push(filters.subjectId.trim());
        conditions.push(`s.id = $${values.length}`);
      }
      if (filters.curriculumVersionId?.trim()) {
        values.push(filters.curriculumVersionId.trim());
        conditions.push(`cv.id = $${values.length}`);
      }
      if (filters.search?.trim()) {
        values.push(`%${filters.search.trim()}%`);
        conditions.push(
          `(s.name ILIKE $${values.length} OR s.code ILIKE $${values.length} OR cg.name ILIKE $${values.length} OR el.name ILIKE $${values.length})`
        );
      }

      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = await client.query(
        `SELECT
           el.id AS education_level_id,
           el.code AS education_level_code,
           el.name AS education_level_name,
           cg.id AS class_grade_id,
           cg.code AS class_grade_code,
           cg.name AS class_grade_name,
           s.id AS subject_id,
           s.code AS subject_code,
           s.name AS subject_name,
           cv.id AS curriculum_version_id,
           cv.version_tag AS curriculum_version_tag,
           cv.title AS curriculum_version_title,
           (
             SELECT count(*)::int
             FROM production.curriculum_topics t
             WHERE t.subject_id = s.id AND t.class_grade_id = cg.id
           ) AS topic_count,
           (
             SELECT count(*)::int
             FROM production.curriculum_learning_objectives lo
             JOIN production.curriculum_topics t ON t.id = lo.topic_id
             WHERE t.subject_id = s.id AND t.class_grade_id = cg.id
           ) AS objective_count,
           (
             SELECT tb.id
             FROM production.central_textbooks tb
             WHERE tb.subject_id = s.id
               AND tb.class_grade_id = cg.id
               AND tb.curriculum_version_id = cv.id
               AND COALESCE(tb.is_test_generation, false) = false
             ORDER BY tb.updated_at DESC
             LIMIT 1
           ) AS latest_textbook_id,
           (
             SELECT tb.publication_status
             FROM production.central_textbooks tb
             WHERE tb.subject_id = s.id
               AND tb.class_grade_id = cg.id
               AND tb.curriculum_version_id = cv.id
               AND COALESCE(tb.is_test_generation, false) = false
             ORDER BY tb.updated_at DESC
             LIMIT 1
           ) AS latest_textbook_status,
           (
             SELECT tb.latest_qa_score
             FROM production.central_textbooks tb
             WHERE tb.subject_id = s.id
               AND tb.class_grade_id = cg.id
               AND tb.curriculum_version_id = cv.id
               AND COALESCE(tb.is_test_generation, false) = false
             ORDER BY tb.updated_at DESC
             LIMIT 1
           ) AS latest_qa_score
         FROM production.curriculum_subjects s
         JOIN production.curriculum_education_levels el ON el.id = s.education_level_id
         JOIN production.curriculum_class_grades cg ON cg.education_level_id = el.id
         JOIN production.curriculum_versions cv ON cv.id = s.curriculum_version_id
         ${where}
         ORDER BY el.sort_order ASC, cg.sort_order ASC, s.name ASC
         LIMIT 500`,
        values
      );

      const allPolicies = await this.loadPoliciesWithinClient(client, {});
      const globalPolicy = allPolicies.find(p => p.scopeLevel === 'global') || null;

      return rows.rows.map(r => {
        const subjectClassPolicy =
          allPolicies.find(
            p =>
              p.scopeLevel === 'subject_class' &&
              p.classGradeId === r.class_grade_id &&
              p.subjectId === r.subject_id &&
              (!p.curriculumVersionId || p.curriculumVersionId === r.curriculum_version_id)
          ) || null;
        const classLevelPolicy =
          allPolicies.find(
            p =>
              p.scopeLevel === 'class_level' &&
              p.classGradeId === r.class_grade_id &&
              (!p.curriculumVersionId || p.curriculumVersionId === r.curriculum_version_id)
          ) || null;

        const disabled =
          (globalPolicy && !globalPolicy.enabled) ||
          (classLevelPolicy && !classLevelPolicy.enabled) ||
          (subjectClassPolicy && !subjectClassPolicy.enabled);

        let effectiveStatus: TextbookGovernanceMatrixRow['effectiveStatus'] = 'unconfigured';
        if (disabled) {
          effectiveStatus = 'disabled';
        } else if (subjectClassPolicy?.activeVersion) {
          effectiveStatus = 'configured';
        } else if (classLevelPolicy?.activeVersion || globalPolicy?.activeVersion) {
          effectiveStatus = 'inherited';
        }

        return {
          educationLevelId: r.education_level_id,
          educationLevelCode: r.education_level_code,
          educationLevelName: r.education_level_name,
          classGradeId: r.class_grade_id,
          classGradeCode: r.class_grade_code,
          classGradeName: r.class_grade_name,
          subjectId: r.subject_id,
          subjectCode: r.subject_code,
          subjectName: r.subject_name,
          curriculumVersionId: r.curriculum_version_id,
          curriculumVersionTag: r.curriculum_version_tag,
          curriculumVersionTitle: r.curriculum_version_title,
          topicCount: Number(r.topic_count || 0),
          objectiveCount: Number(r.objective_count || 0),
          subjectClassPolicy,
          classLevelPolicy,
          effectiveEnabled: !disabled && Boolean(globalPolicy?.activeVersion),
          effectiveStatus,
          latestTextbookId: r.latest_textbook_id || null,
          latestTextbookStatus: r.latest_textbook_status || null,
          latestQaScore: r.latest_qa_score !== null && r.latest_qa_score !== undefined ? Number(r.latest_qa_score) : null
        };
      });
    });
  }

  private async loadPoliciesWithinClient(
    client: DatabaseClient,
    filters: {
      scopeLevel?: TextbookPolicyScopeLevel;
      educationLevelId?: string;
      classGradeId?: string;
      subjectId?: string;
      enabled?: boolean;
      policyId?: string;
    }
  ): Promise<TextbookGenerationPolicyRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (filters.policyId) {
      values.push(filters.policyId);
      conditions.push(`p.id = $${values.length}`);
    }
    if (filters.scopeLevel) {
      values.push(filters.scopeLevel);
      conditions.push(`p.scope_level = $${values.length}`);
    }
    if (filters.educationLevelId) {
      values.push(filters.educationLevelId);
      conditions.push(`p.education_level_id = $${values.length}`);
    }
    if (filters.classGradeId) {
      values.push(filters.classGradeId);
      conditions.push(`p.class_grade_id = $${values.length}`);
    }
    if (filters.subjectId) {
      values.push(filters.subjectId);
      conditions.push(`p.subject_id = $${values.length}`);
    }
    if (typeof filters.enabled === 'boolean') {
      values.push(filters.enabled);
      conditions.push(`p.enabled = $${values.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await client.query(
      `SELECT p.*,
              el.name AS education_level_name,
              cg.name AS class_grade_name,
              s.name AS subject_name
       FROM central_textbooks.textbook_generation_policies p
       LEFT JOIN production.curriculum_education_levels el ON el.id = p.education_level_id
       LEFT JOIN production.curriculum_class_grades cg ON cg.id = p.class_grade_id
       LEFT JOIN production.curriculum_subjects s ON s.id = p.subject_id
       ${where}
       ORDER BY
         CASE p.scope_level WHEN 'global' THEN 1 WHEN 'class_level' THEN 2 ELSE 3 END,
         p.updated_at DESC`,
      values
    );

    const versionIds = res.rows.map((r: Record<string, unknown>) => r.active_version_id).filter((id): id is string => Boolean(id));
    const versionMap = new Map<string, TextbookPolicyVersionRecord>();
    if (versionIds.length > 0) {
      const vRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM central_textbooks.textbook_policy_versions WHERE id = ANY($1::uuid[])`,
        [versionIds]
      );
      for (const vr of vRes.rows) {
        versionMap.set(String(vr.id), mapPolicyVersion(vr));
      }
    }

    return res.rows.map((r: Record<string, unknown>) =>
      mapPolicy(r, r.active_version_id ? versionMap.get(String(r.active_version_id)) || null : null)
    );
  }

  async listPolicies(
    actor: VerifiedTenantPrincipal,
    filters: {
      scopeLevel?: TextbookPolicyScopeLevel;
      educationLevelId?: string;
      classGradeId?: string;
      subjectId?: string;
      enabled?: boolean;
    } = {}
  ): Promise<TextbookGenerationPolicyRecord[]> {
    this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, client =>
      this.loadPoliciesWithinClient(client, filters)
    );
  }

  async getPolicyById(
    actor: VerifiedTenantPrincipal,
    policyId: string
  ): Promise<TextbookGenerationPolicyRecord | undefined> {
    this.assertSuperAdmin(actor);
    const list = await withControlPlaneTransaction(this.pool, actor, client =>
      this.loadPoliciesWithinClient(client, { policyId })
    );
    return list[0];
  }

  async listPolicyVersions(
    actor: VerifiedTenantPrincipal,
    policyId: string
  ): Promise<TextbookPolicyVersionRecord[]> {
    this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query(
        `SELECT * FROM central_textbooks.textbook_policy_versions
         WHERE policy_id = $1
         ORDER BY version_number DESC`,
        [policyId]
      );
      return res.rows.map(mapPolicyVersion);
    });
  }

  async listActivationHistory(
    actor: VerifiedTenantPrincipal,
    policyId: string
  ): Promise<TextbookPolicyActivationHistoryRecord[]> {
    this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query(
        `SELECT * FROM central_textbooks.textbook_policy_activation_history
         WHERE policy_id = $1
         ORDER BY recorded_at DESC
         LIMIT 100`,
        [policyId]
      );
      return res.rows.map(r => ({
        id: r.id,
        policyId: r.policy_id,
        previousVersionId: r.previous_version_id || null,
        newVersionId: r.new_version_id || null,
        eventType: r.event_type,
        reason: r.reason || '',
        actor: r.actor,
        recordedAt: toIso(r.recorded_at)
      }));
    });
  }

  async upsertPolicy(
    actor: VerifiedTenantPrincipal,
    input: UpsertTextbookPolicyRequest
  ): Promise<{ policy: TextbookGenerationPolicyRecord; version: TextbookPolicyVersionRecord }> {
    const actorName = this.assertSuperAdmin(actor);
    const title = (input.title || '').trim();
    const changeReason = (input.changeReason || '').trim();
    if (title.length < 2) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'Policy title must be at least 2 characters.');
    }
    if (changeReason.length < 3) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'A changeReason (at least 3 characters) is required for policy versioning.');
    }

    if (input.scopeLevel === 'class_level' && (!input.educationLevelId || !input.classGradeId)) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'class_level policies require educationLevelId and classGradeId.');
    }
    if (
      input.scopeLevel === 'subject_class' &&
      (!input.educationLevelId || !input.classGradeId || !input.subjectId)
    ) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        'subject_class policies require educationLevelId, classGradeId, and subjectId.'
      );
    }

    const educationLevelId = input.scopeLevel === 'global' ? null : input.educationLevelId || null;
    const classGradeId = input.scopeLevel === 'global' ? null : input.classGradeId || null;
    const subjectId = input.scopeLevel === 'subject_class' ? input.subjectId || null : null;
    const curriculumVersionId = input.curriculumVersionId || null;
    const academicSession = (input.academicSession || '').trim();
    const activateImmediately = input.activateImmediately !== false;
    const enabled = input.enabled !== false;

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const existingRes = await client.query(
        `SELECT * FROM central_textbooks.textbook_generation_policies
         WHERE scope_level = $1
           AND COALESCE(education_level_id, '') = COALESCE($2, '')
           AND COALESCE(class_grade_id, '') = COALESCE($3, '')
           AND COALESCE(subject_id, '') = COALESCE($4, '')
           AND COALESCE(curriculum_version_id, '') = COALESCE($5, '')
           AND academic_session = $6
         LIMIT 1`,
        [input.scopeLevel, educationLevelId, classGradeId, subjectId, curriculumVersionId, academicSession]
      );

      let policyId: string;
      let previousVersionId: string | null = null;
      let previousRules: TextbookPolicyVersionRecord['rules'] | null = null;
      let nextVersionNumber = 1;

      if (existingRes.rowCount && existingRes.rows[0]) {
        const prev = existingRes.rows[0];
        policyId = prev.id;
        previousVersionId = prev.active_version_id || null;
        nextVersionNumber = Number(prev.current_version_number || 0) + 1;
        if (previousVersionId) {
          const pv = await client.query(
            `SELECT rules FROM central_textbooks.textbook_policy_versions WHERE id = $1`,
            [previousVersionId]
          );
          previousRules = pv.rows[0]?.rules || null;
        }
      } else {
        const policyCode = buildDefaultPolicyCode(input);
        const inserted = await client.query(
          `INSERT INTO central_textbooks.textbook_generation_policies
             (scope_level, education_level_id, class_grade_id, subject_id, curriculum_version_id,
              academic_session, policy_code, title, enabled, current_version_number, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $10, $10)
           RETURNING id`,
          [
            input.scopeLevel,
            educationLevelId,
            classGradeId,
            subjectId,
            curriculumVersionId,
            academicSession,
            policyCode,
            title,
            enabled,
            actorName
          ]
        );
        policyId = inserted.rows[0].id;
      }

      const changedFields = diffPolicyRules(previousRules, input.rules || {});
      const vStatus = activateImmediately ? 'active' : 'draft';
      const versionRes = await client.query(
        `INSERT INTO central_textbooks.textbook_policy_versions
           (policy_id, version_number, previous_version_id, status, rules, changed_fields, change_reason, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
         RETURNING *`,
        [
          policyId,
          nextVersionNumber,
          previousVersionId,
          vStatus,
          JSON.stringify(input.rules || {}),
          JSON.stringify(changedFields),
          changeReason,
          actorName
        ]
      );
      const newVersion = mapPolicyVersion(versionRes.rows[0]);

      if (activateImmediately && previousVersionId) {
        await client.query(
          `UPDATE central_textbooks.textbook_policy_versions
           SET status = 'superseded'
           WHERE id = $1 AND status = 'active'`,
          [previousVersionId]
        );
      }

      await client.query(
        `UPDATE central_textbooks.textbook_generation_policies
         SET title = $2,
             enabled = $3,
             current_version_number = $4,
             active_version_id = CASE WHEN $5 THEN $6::uuid ELSE active_version_id END,
             updated_by = $7,
             updated_at = now()
         WHERE id = $1`,
        [policyId, title, enabled, nextVersionNumber, activateImmediately, newVersion.id, actorName]
      );

      if (activateImmediately) {
        await client.query(
          `INSERT INTO central_textbooks.textbook_policy_activation_history
             (policy_id, previous_version_id, new_version_id, event_type, reason, actor)
           VALUES ($1, $2, $3, 'activated', $4, $5)`,
          [policyId, previousVersionId, newVersion.id, changeReason, actorName]
        );
      }

      await client.query(
        `INSERT INTO central_textbooks.textbook_governance_audit_logs
           (event_type, entity_type, entity_id, actor, actor_role, summary, payload)
         VALUES ($1, 'textbook_policy', $2, $3, $4, $5, $6::jsonb)`,
        [
          activateImmediately ? 'policy_version_activated' : 'policy_version_drafted',
          policyId,
          actorName,
          actor.role,
          `${title} v${nextVersionNumber} (${vStatus}): ${changeReason}`,
          JSON.stringify({
            scopeLevel: input.scopeLevel,
            versionId: newVersion.id,
            versionNumber: nextVersionNumber,
            changedFields,
            enabled
          })
        ]
      );

      const loaded = await this.loadPoliciesWithinClient(client, { policyId });
      return { policy: loaded[0], version: newVersion };
    });
  }

  async activatePolicyVersion(
    actor: VerifiedTenantPrincipal,
    policyId: string,
    versionId: string,
    reason: string
  ): Promise<TextbookGenerationPolicyRecord> {
    const actorName = this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const pRes = await client.query(
        `SELECT * FROM central_textbooks.textbook_generation_policies WHERE id = $1`,
        [policyId]
      );
      if (pRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Policy ${policyId} not found.`);
      }
      const vRes = await client.query(
        `SELECT * FROM central_textbooks.textbook_policy_versions WHERE id = $1 AND policy_id = $2`,
        [versionId, policyId]
      );
      if (vRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Policy version ${versionId} not found for policy ${policyId}.`);
      }

      const prevVersionId = pRes.rows[0].active_version_id || null;
      if (prevVersionId && prevVersionId !== versionId) {
        await client.query(
          `UPDATE central_textbooks.textbook_policy_versions SET status = 'superseded' WHERE id = $1`,
          [prevVersionId]
        );
      }
      await client.query(
        `UPDATE central_textbooks.textbook_policy_versions SET status = 'active' WHERE id = $1`,
        [versionId]
      );
      await client.query(
        `UPDATE central_textbooks.textbook_generation_policies
         SET active_version_id = $2, enabled = true, updated_by = $3, updated_at = now()
         WHERE id = $1`,
        [policyId, versionId, actorName]
      );
      await client.query(
        `INSERT INTO central_textbooks.textbook_policy_activation_history
           (policy_id, previous_version_id, new_version_id, event_type, reason, actor)
         VALUES ($1, $2, $3, 'activated', $4, $5)`,
        [policyId, prevVersionId, versionId, reason || 'Activated by Super Admin', actorName]
      );
      await client.query(
        `INSERT INTO central_textbooks.textbook_governance_audit_logs
           (event_type, entity_type, entity_id, actor, actor_role, summary, payload)
         VALUES ('policy_version_activated', 'textbook_policy', $1, $2, $3, $4, $5::jsonb)`,
        [
          policyId,
          actorName,
          actor.role,
          `Activated version v${vRes.rows[0].version_number}: ${reason || 'Super Admin activation'}`,
          JSON.stringify({ previousVersionId: prevVersionId, newVersionId: versionId })
        ]
      );
      const loaded = await this.loadPoliciesWithinClient(client, { policyId });
      return loaded[0];
    });
  }

  async rollbackPolicyToVersion(
    actor: VerifiedTenantPrincipal,
    policyId: string,
    targetVersionId: string,
    reason: string
  ): Promise<TextbookGenerationPolicyRecord> {
    const actorName = this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const pRes = await client.query(
        `SELECT * FROM central_textbooks.textbook_generation_policies WHERE id = $1`,
        [policyId]
      );
      if (pRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Policy ${policyId} not found.`);
      }
      const vRes = await client.query(
        `SELECT * FROM central_textbooks.textbook_policy_versions WHERE id = $1 AND policy_id = $2`,
        [targetVersionId, policyId]
      );
      if (vRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Historical version ${targetVersionId} not found for policy ${policyId}.`);
      }

      const prevVersionId = pRes.rows[0].active_version_id || null;
      if (prevVersionId && prevVersionId !== targetVersionId) {
        await client.query(
          `UPDATE central_textbooks.textbook_policy_versions SET status = 'superseded' WHERE id = $1`,
          [prevVersionId]
        );
      }
      await client.query(
        `UPDATE central_textbooks.textbook_policy_versions SET status = 'active' WHERE id = $1`,
        [targetVersionId]
      );
      await client.query(
        `UPDATE central_textbooks.textbook_generation_policies
         SET active_version_id = $2, updated_by = $3, updated_at = now()
         WHERE id = $1`,
        [policyId, targetVersionId, actorName]
      );
      await client.query(
        `INSERT INTO central_textbooks.textbook_policy_activation_history
           (policy_id, previous_version_id, new_version_id, event_type, reason, actor)
         VALUES ($1, $2, $3, 'rolled_back', $4, $5)`,
        [policyId, prevVersionId, targetVersionId, reason || 'Rolled back by Super Admin', actorName]
      );
      await client.query(
        `INSERT INTO central_textbooks.textbook_governance_audit_logs
           (event_type, entity_type, entity_id, actor, actor_role, summary, payload)
         VALUES ('policy_rolled_back', 'textbook_policy', $1, $2, $3, $4, $5::jsonb)`,
        [
          policyId,
          actorName,
          actor.role,
          `Rolled back to version v${vRes.rows[0].version_number}: ${reason || 'Super Admin rollback'}`,
          JSON.stringify({ previousVersionId: prevVersionId, targetVersionId })
        ]
      );
      const loaded = await this.loadPoliciesWithinClient(client, { policyId });
      return loaded[0];
    });
  }

  async togglePolicyEnabled(
    actor: VerifiedTenantPrincipal,
    policyId: string,
    enabled: boolean,
    reason: string
  ): Promise<TextbookGenerationPolicyRecord> {
    const actorName = this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const pRes = await client.query(
        `SELECT * FROM central_textbooks.textbook_generation_policies WHERE id = $1`,
        [policyId]
      );
      if (pRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Policy ${policyId} not found.`);
      }
      await client.query(
        `UPDATE central_textbooks.textbook_generation_policies
         SET enabled = $2, updated_by = $3, updated_at = now()
         WHERE id = $1`,
        [policyId, enabled, actorName]
      );
      await client.query(
        `INSERT INTO central_textbooks.textbook_policy_activation_history
           (policy_id, previous_version_id, new_version_id, event_type, reason, actor)
         VALUES ($1, $2, $2, $3, $4, $5)`,
        [
          policyId,
          pRes.rows[0].active_version_id || null,
          enabled ? 'enabled' : 'disabled',
          reason || (enabled ? 'Policy enabled' : 'Policy disabled'),
          actorName
        ]
      );
      await client.query(
        `INSERT INTO central_textbooks.textbook_governance_audit_logs
           (event_type, entity_type, entity_id, actor, actor_role, summary, payload)
         VALUES ($1, 'textbook_policy', $2, $3, $4, $5, $6::jsonb)`,
        [
          enabled ? 'policy_enabled' : 'policy_disabled',
          policyId,
          actorName,
          actor.role,
          `${enabled ? 'Enabled' : 'Disabled'} policy ${pRes.rows[0].policy_code}: ${reason || 'Super Admin action'}`,
          JSON.stringify({ enabled })
        ]
      );
      const loaded = await this.loadPoliciesWithinClient(client, { policyId });
      return loaded[0];
    });
  }

  async findApplicablePoliciesForScope(
    actor: VerifiedTenantPrincipal,
    scope: {
      educationLevelId: string;
      classGradeId: string;
      subjectId: string;
      curriculumVersionId?: string | null;
      academicSession?: string;
    }
  ): Promise<{
    globalPolicy: TextbookGenerationPolicyRecord | null;
    classLevelPolicy: TextbookGenerationPolicyRecord | null;
    subjectClassPolicy: TextbookGenerationPolicyRecord | null;
  }> {
    this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const all = await this.loadPoliciesWithinClient(client, {});
      const session = (scope.academicSession || '').trim();
      const cvId = scope.curriculumVersionId || null;

      const pickMostSpecific = (candidates: TextbookGenerationPolicyRecord[]) => {
        if (candidates.length === 0) return null;
        return candidates.sort((a, b) => {
          const score = (p: TextbookGenerationPolicyRecord) =>
            (p.curriculumVersionId && p.curriculumVersionId === cvId ? 4 : p.curriculumVersionId ? -10 : 1) +
            (p.academicSession && p.academicSession === session ? 2 : p.academicSession ? -5 : 1);
          return score(b) - score(a);
        })[0];
      };

      const globalPolicy = pickMostSpecific(
        all.filter(
          p =>
            p.scopeLevel === 'global' &&
            (!p.curriculumVersionId || p.curriculumVersionId === cvId) &&
            (!p.academicSession || p.academicSession === session)
        )
      );

      const classLevelPolicy = pickMostSpecific(
        all.filter(
          p =>
            p.scopeLevel === 'class_level' &&
            p.classGradeId === scope.classGradeId &&
            (!p.curriculumVersionId || p.curriculumVersionId === cvId) &&
            (!p.academicSession || p.academicSession === session)
        )
      );

      const subjectClassPolicy = pickMostSpecific(
        all.filter(
          p =>
            p.scopeLevel === 'subject_class' &&
            p.classGradeId === scope.classGradeId &&
            p.subjectId === scope.subjectId &&
            (!p.curriculumVersionId || p.curriculumVersionId === cvId) &&
            (!p.academicSession || p.academicSession === session)
        )
      );

      return { globalPolicy, classLevelPolicy, subjectClassPolicy };
    });
  }

  async saveResolvedGenerationContext(
    actor: VerifiedTenantPrincipal,
    input: {
      generationJobId?: string | null;
      textbookId?: string | null;
      resolvedPolicy: ResolvedEffectiveTextbookPolicy;
      compiledSystemInstruction: string;
      curriculumSnapshotChecksum: string;
      isTestGeneration?: boolean;
    }
  ): Promise<ResolvedGenerationContextRecord> {
    const actorName = this.assertSuperAdmin(actor);
    const rp = input.resolvedPolicy;
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query(
        `INSERT INTO central_textbooks.textbook_resolved_generation_contexts
           (generation_job_id, textbook_id, education_level_id, class_grade_id, class_grade_name,
            subject_id, subject_name, curriculum_version_id, academic_session,
            global_policy_version_id, class_policy_version_id, subject_class_policy_version_id,
            resolved_policy, compiled_system_instruction, curriculum_snapshot_checksum,
            resolution_checksum, is_test_generation, initiated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17, $18)
         RETURNING *`,
        [
          input.generationJobId || null,
          input.textbookId || null,
          rp.educationLevelId,
          rp.classGradeId,
          rp.classGradeName,
          rp.subjectId,
          rp.subjectName,
          rp.curriculumVersionId,
          rp.academicSession || '',
          rp.sourcePolicies.global.versionId,
          rp.sourcePolicies.classLevel?.versionId || null,
          rp.sourcePolicies.subjectClass?.versionId || null,
          JSON.stringify(rp),
          input.compiledSystemInstruction,
          input.curriculumSnapshotChecksum,
          rp.resolutionChecksum,
          Boolean(input.isTestGeneration),
          actorName
        ]
      );
      const r = res.rows[0];
      return {
        id: r.id,
        generationJobId: r.generation_job_id || null,
        textbookId: r.textbook_id || null,
        educationLevelId: r.education_level_id,
        classGradeId: r.class_grade_id,
        classGradeName: r.class_grade_name,
        subjectId: r.subject_id,
        subjectName: r.subject_name,
        curriculumVersionId: r.curriculum_version_id,
        academicSession: r.academic_session || '',
        globalPolicyVersionId: r.global_policy_version_id,
        classPolicyVersionId: r.class_policy_version_id || null,
        subjectClassPolicyVersionId: r.subject_class_policy_version_id || null,
        resolvedPolicy: r.resolved_policy,
        compiledSystemInstruction: r.compiled_system_instruction,
        curriculumSnapshotChecksum: r.curriculum_snapshot_checksum,
        resolutionChecksum: r.resolution_checksum,
        isTestGeneration: Boolean(r.is_test_generation),
        initiatedBy: r.initiated_by,
        createdAt: toIso(r.created_at)
      };
    });
  }

  async getLatestResolvedContextForTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string
  ): Promise<ResolvedGenerationContextRecord | undefined> {
    this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query(
        `SELECT * FROM central_textbooks.textbook_resolved_generation_contexts
         WHERE textbook_id = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [textbookId]
      );
      if (res.rowCount === 0) return undefined;
      const r = res.rows[0];
      return {
        id: r.id,
        generationJobId: r.generation_job_id || null,
        textbookId: r.textbook_id || null,
        educationLevelId: r.education_level_id,
        classGradeId: r.class_grade_id,
        classGradeName: r.class_grade_name,
        subjectId: r.subject_id,
        subjectName: r.subject_name,
        curriculumVersionId: r.curriculum_version_id,
        academicSession: r.academic_session || '',
        globalPolicyVersionId: r.global_policy_version_id,
        classPolicyVersionId: r.class_policy_version_id || null,
        subjectClassPolicyVersionId: r.subject_class_policy_version_id || null,
        resolvedPolicy: r.resolved_policy,
        compiledSystemInstruction: r.compiled_system_instruction,
        curriculumSnapshotChecksum: r.curriculum_snapshot_checksum,
        resolutionChecksum: r.resolution_checksum,
        isTestGeneration: Boolean(r.is_test_generation),
        initiatedBy: r.initiated_by,
        createdAt: toIso(r.created_at)
      };
    });
  }

  async recordGovernanceAuditLog(
    actor: VerifiedTenantPrincipal,
    input: {
      eventType: string;
      entityType: string;
      entityId: string;
      summary: string;
      payload?: Record<string, unknown>;
      correlationId?: string | null;
    }
  ): Promise<void> {
    const actorName = this.assertSuperAdmin(actor);
    await withControlPlaneTransaction(this.pool, actor, async client => {
      await client.query(
        `INSERT INTO central_textbooks.textbook_governance_audit_logs
           (event_type, entity_type, entity_id, actor, actor_role, summary, payload, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [
          input.eventType,
          input.entityType,
          input.entityId,
          actorName,
          actor.role,
          input.summary,
          JSON.stringify(input.payload || {}),
          input.correlationId || null
        ]
      );
    });
  }

  async listGovernanceAuditLogs(
    actor: VerifiedTenantPrincipal,
    limit = 100
  ): Promise<GovernanceAuditLogRecord[]> {
    this.assertSuperAdmin(actor);
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query(
        `SELECT * FROM central_textbooks.textbook_governance_audit_logs
         ORDER BY recorded_at DESC
         LIMIT $1`,
        [safeLimit]
      );
      return res.rows.map(r => ({
        id: r.id,
        eventType: r.event_type,
        entityType: r.entity_type,
        entityId: r.entity_id,
        actor: r.actor,
        actorRole: r.actor_role,
        summary: r.summary,
        payload: r.payload || {},
        correlationId: r.correlation_id || null,
        recordedAt: toIso(r.recorded_at)
      }));
    });
  }

  async getIllustrationsForTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string
  ): Promise<GovernedIllustrationMetadata[]> {
    this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query(
        `SELECT * FROM central_textbooks.textbook_illustrations
         WHERE textbook_id = $1
         ORDER BY created_at ASC`,
        [textbookId]
      );
      return res.rows.map(mapIllustration);
    });
  }

  async updateIllustrationVerification(
    actor: VerifiedTenantPrincipal,
    illustrationId: string,
    patch: {
      mediaAssetId?: string | null;
      imageModel?: string | null;
      validationStatus: TextbookIllustrationValidationStatus;
      lessonConsistencyVerified: boolean;
      visualVerificationReport: GovernedIllustrationMetadata['visualVerificationReport'];
    }
  ): Promise<GovernedIllustrationMetadata> {
    const actorName = this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query(
        `UPDATE central_textbooks.textbook_illustrations
         SET media_asset_id = COALESCE($2, media_asset_id),
             image_model = COALESCE($3, image_model),
             validation_status = $4,
             lesson_consistency_verified = $5,
             visual_verification_report = $6::jsonb
         WHERE id = $1
         RETURNING *`,
        [
          illustrationId,
          patch.mediaAssetId || null,
          patch.imageModel || null,
          patch.validationStatus,
          patch.lessonConsistencyVerified,
          JSON.stringify(patch.visualVerificationReport || null)
        ]
      );
      if (res.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Illustration ${illustrationId} not found.`);
      }
      await client.query(
        `INSERT INTO central_textbooks.textbook_governance_audit_logs
           (event_type, entity_type, entity_id, actor, actor_role, summary, payload)
         VALUES ('illustration_verified', 'textbook_illustration', $1, $2, $3, $4, $5::jsonb)`,
        [
          illustrationId,
          actorName,
          actor.role,
          `Illustration verification updated to ${patch.validationStatus}`,
          JSON.stringify({
            validationStatus: patch.validationStatus,
            lessonConsistencyVerified: patch.lessonConsistencyVerified,
            imageModel: patch.imageModel || null
          })
        ]
      );
      return mapIllustration(res.rows[0]);
    });
  }

  async saveIndependentQaReport(
    actor: VerifiedTenantPrincipal,
    report: IndependentTextbookQaReport,
    resolvedContextId?: string | null
  ): Promise<IndependentTextbookQaReport> {
    const actorName = this.assertSuperAdmin(actor);
    const evaluationMode = report.evaluationMode || 'whole_textbook';
    const targetChapterId = evaluationMode === 'chapter' ? (report.targetChapterId || null) : null;

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const inserted = await client.query(
        `INSERT INTO central_textbooks.textbook_validation_reports
           (textbook_id, curriculum_version_id, overall_passed, readiness_score, findings, summary, validated_by,
            resolved_context_id, qa_decision, weighted_score, dimension_scores, critical_failures,
            curriculum_coverage, requires_human_approval, evaluation_mode, target_chapter_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, true, $14, $15)
         RETURNING *`,
        [
          report.textbookId,
          report.curriculumVersionId,
          report.overallPassed,
          Math.round(report.weightedScore),
          JSON.stringify(report.findings || []),
          JSON.stringify({
            qaDecision: report.qaDecision,
            weightedScore: report.weightedScore,
            evaluationMode,
            targetChapterId,
            policyResolutionChecksum: report.policyResolutionChecksum,
            criticalFailureCount: report.criticalFailures.length,
            requiresHumanApproval: true
          }),
          actorName,
          resolvedContextId || null,
          report.qaDecision,
          report.weightedScore,
          JSON.stringify(report.dimensionScores || []),
          JSON.stringify(report.criticalFailures || []),
          JSON.stringify(report.curriculumCoverage || {}),
          evaluationMode,
          targetChapterId
        ]
      );
      if (evaluationMode === 'whole_textbook') {
        await client.query(
          `UPDATE production.central_textbooks
           SET validation_passed = $2,
               latest_qa_decision = $3,
               latest_qa_score = $4,
               updated_at = now()
           WHERE id = $1`,
          [report.textbookId, report.overallPassed, report.qaDecision, report.weightedScore]
        );
      } else {
        // Chapter-level QA updates latest score/decision only if textbook has not yet passed whole-textbook validation
        await client.query(
          `UPDATE production.central_textbooks
           SET latest_qa_decision = COALESCE(latest_qa_decision, $2),
               latest_qa_score = COALESCE(latest_qa_score, $3),
               updated_at = now()
           WHERE id = $1`,
          [report.textbookId, report.qaDecision, report.weightedScore]
        );
      }
      await client.query(
        `INSERT INTO central_textbooks.textbook_governance_audit_logs
           (event_type, entity_type, entity_id, actor, actor_role, summary, payload)
         VALUES ('textbook_qa_evaluated', 'central_textbook', $1, $2, $3, $4, $5::jsonb)`,
        [
          report.textbookId,
          actorName,
          actor.role,
          `Independent QA [${evaluationMode}] scored ${report.weightedScore}/100 (${report.qaDecision}, criticalFailures=${report.criticalFailures.length})`,
          JSON.stringify({
            reportId: inserted.rows[0].id,
            evaluationMode,
            targetChapterId,
            weightedScore: report.weightedScore,
            qaDecision: report.qaDecision,
            overallPassed: report.overallPassed
          })
        ]
      );
      return {
        ...report,
        evaluationMode,
        targetChapterId,
        id: inserted.rows[0].id,
        validatedBy: inserted.rows[0].validated_by,
        validatedAt: toIso(inserted.rows[0].validated_at)
      };
    });
  }

  /**
   * Flags existing approved/published textbooks for review when their curriculum version changes,
   * without silently modifying approved or published textbook content.
   */
  async flagTextbooksForCurriculumVersionChange(
    actor: VerifiedTenantPrincipal,
    curriculumVersionId: string,
    reason: string
  ): Promise<number> {
    const actorName = this.assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query(
        `UPDATE production.central_textbooks
         SET curriculum_change_review_required = true,
             updated_at = now()
         WHERE curriculum_version_id = $1
           AND COALESCE(is_test_generation, false) = false
         RETURNING id`,
        [curriculumVersionId]
      );
      await client.query(
        `INSERT INTO central_textbooks.textbook_governance_audit_logs
           (event_type, entity_type, entity_id, actor, actor_role, summary, payload)
         VALUES ('curriculum_change_review_flagged', 'curriculum_version', $1, $2, $3, $4, $5::jsonb)`,
        [
          curriculumVersionId,
          actorName,
          actor.role,
          `Flagged ${res.rowCount || 0} textbook(s) for review due to curriculum change: ${reason}`,
          JSON.stringify({ textbookIds: res.rows.map((r: Record<string, unknown>) => String(r.id)), reason })
        ]
      );
      return res.rowCount || 0;
    });
  }
}
