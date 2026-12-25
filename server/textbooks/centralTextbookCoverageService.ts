import type { DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { CurriculumTopicRecord } from '../curriculum/centralCurriculumTypes';
import {
  CurriculumRetrievalAdapter,
  type CurriculumRetrievalPort
} from '../curriculum/centralCurriculumAdapters';
import { CentralCurriculumRepository } from '../curriculum/centralCurriculumRepository';
import type {
  CentralTextbookCoverageBreakdown,
  CentralTextbookCoverageManifest,
  CentralTextbookDetail
} from './centralTextbookTypes';
import { CentralTextbookError } from './centralTextbookRepository';
import {
  evaluateSubstantiveCurriculumCoverage,
  type SubstantiveCoverageEvaluation
} from './curriculumIntegrityEngine';

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
}

/**
 * Computes and persists Curriculum Coverage Manifests for Central Textbooks
 * strictly via CurriculumRetrievalPort (zero direct SQL against curriculum tables and zero Question Bank access).
 *
 * Distinguishes:
 * - Topics included in outline vs topics covered by substantive sections
 * - Objectives assigned to chapters vs objectives addressed by sections vs independently verified objectives
 * - Partially addressed vs missing objectives & wrong-chapter objective mappings
 */
export class CentralTextbookCoverageService {
  private readonly curriculumPort: CurriculumRetrievalPort;

  constructor(
    private readonly pool: DatabasePool,
    curriculumPort?: CurriculumRetrievalPort
  ) {
    this.curriculumPort = curriculumPort || new CurriculumRetrievalAdapter(new CentralCurriculumRepository(pool));
  }

  /**
   * Pure substantive coverage evaluator for already-loaded textbook detail + required curriculum topics.
   */
  evaluateFromDetail(
    textbook: Pick<CentralTextbookDetail, 'chapters' | 'objectiveMappings'>,
    requiredTopics: CurriculumTopicRecord[],
    options: { targetChapterId?: string } = {}
  ): SubstantiveCoverageEvaluation {
    return evaluateSubstantiveCurriculumCoverage(textbook, requiredTopics, options);
  }

  async recomputeAndPersistCoverage(
    actor: VerifiedTenantPrincipal,
    textbookId: string
  ): Promise<CentralTextbookCoverageManifest> {
    return this.recomputeCoverage(actor, textbookId);
  }

  async recomputeCoverage(
    actor: VerifiedTenantPrincipal,
    textbookId: string
  ): Promise<CentralTextbookCoverageManifest> {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only central editorial administrators may recompute textbook coverage.');
    }

    // Load textbook identity first so curriculum counts are retrieved cleanly via CurriculumRetrievalPort
    const tbIdentity = await withControlPlaneTransaction(this.pool, actor, async client => {
      const tbRes = await client.query<{
        id: string;
        curriculum_version_id: string;
        subject_id: string;
        class_grade_name: string;
      }>(
        `SELECT id, curriculum_version_id, subject_id, class_grade_name
         FROM production.central_textbooks
         WHERE id = $1`,
        [textbookId]
      );
      if (tbRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Central textbook ${textbookId} not found.`);
      }
      return tbRes.rows[0];
    });

    const counts = await this.curriculumPort.getCurriculumTopicAndObjectiveCounts(actor, {
      curriculumVersionId: tbIdentity.curriculum_version_id,
      subjectId: tbIdentity.subject_id,
      classGradeName: tbIdentity.class_grade_name
    });
    const totalRequiredTopics = Number(counts.totalTopics ?? 0);
    const totalLearningObjectives = Number(counts.totalLearningObjectives ?? 0);

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const chaptersRes = await client.query<{
        id: string;
        topic_ids: unknown;
        learning_objective_ids: unknown;
      }>(
        `SELECT id, topic_ids, learning_objective_ids
         FROM production.central_textbook_chapters
         WHERE textbook_id = $1`,
        [textbookId]
      );

      const outlineTopicIds = new Set<string>();
      const assignedObjectiveIds = new Set<string>();

      for (const ch of chaptersRes.rows) {
        if (Array.isArray(ch.topic_ids)) {
          for (const t of ch.topic_ids) {
            outlineTopicIds.add(String(t));
          }
        }
        if (Array.isArray(ch.learning_objective_ids)) {
          for (const o of ch.learning_objective_ids) {
            assignedObjectiveIds.add(String(o));
          }
        }
      }

      const sectionsRes = await client.query<{
        chapter_count_with_sections: string;
        awaiting_review: string;
        approved_count: string;
        rejected_count: string;
      }>(
        `SELECT
           count(DISTINCT chapter_id)::text AS chapter_count_with_sections,
           count(*) FILTER (WHERE review_status = 'pending')::text AS awaiting_review,
           count(*) FILTER (WHERE review_status = 'approved')::text AS approved_count,
           count(*) FILTER (WHERE review_status = 'rejected')::text AS rejected_count
         FROM production.central_textbook_sections
         WHERE textbook_id = $1`,
        [textbookId]
      );

      // Count ONLY mappings linked to non-empty authored sections (NEVER count section_id IS NULL outline-only mappings)
      const mappedRes = await client.query<{
        mapped_objectives: string;
        covered_topics: string;
        verified_objectives?: string;
        partial_objectives?: string;
        covered_topic_ids?: string[] | null;
        section_addressed_objective_ids?: string[] | null;
        verified_objective_ids?: string[] | null;
        partial_objective_ids?: string[] | null;
      }>(
        `SELECT
           count(DISTINCT m.learning_objective_id)::text AS mapped_objectives,
           count(DISTINCT m.topic_id)::text AS covered_topics,
           count(DISTINCT m.learning_objective_id) FILTER (
             WHERE length(trim(COALESCE(s.content_markdown, ''))) >= 180
               AND m.mapping_strength = 'primary'
           )::text AS verified_objectives,
           count(DISTINCT m.learning_objective_id) FILTER (
             WHERE length(trim(COALESCE(s.content_markdown, ''))) < 180
                OR m.mapping_strength = 'supporting'
           )::text AS partial_objectives,
           COALESCE(array_agg(DISTINCT m.topic_id) FILTER (WHERE m.topic_id IS NOT NULL), ARRAY[]::text[]) AS covered_topic_ids,
           COALESCE(array_agg(DISTINCT m.learning_objective_id), ARRAY[]::text[]) AS section_addressed_objective_ids,
           COALESCE(array_agg(DISTINCT m.learning_objective_id) FILTER (
             WHERE length(trim(COALESCE(s.content_markdown, ''))) >= 180
               AND m.mapping_strength = 'primary'
           ), ARRAY[]::text[]) AS verified_objective_ids,
           COALESCE(array_agg(DISTINCT m.learning_objective_id) FILTER (
             WHERE length(trim(COALESCE(s.content_markdown, ''))) < 180
                OR m.mapping_strength = 'supporting'
           ), ARRAY[]::text[]) AS partial_objective_ids
         FROM production.central_textbook_objective_mappings m
         INNER JOIN production.central_textbook_sections s
           ON s.id = m.section_id
          AND s.textbook_id = m.textbook_id
         WHERE m.textbook_id = $1
           AND m.section_id IS NOT NULL
           AND length(trim(COALESCE(s.content_markdown, ''))) >= 40`,
        [textbookId]
      );

      const topicsIncludedInOutline = outlineTopicIds.size;
      const chaptersWithSections = Number(sectionsRes.rows[0]?.chapter_count_with_sections ?? 0);
      const mappedRow = mappedRes.rows[0];
      const mappedFromTable = Number(mappedRow?.mapped_objectives ?? 0);
      const coveredTopicsFromTable = Number(mappedRow?.covered_topics ?? 0);
      const verifiedFromTable = mappedRow?.verified_objectives !== undefined
        ? Number(mappedRow.verified_objectives)
        : mappedFromTable;
      const partialFromTable = mappedRow?.partial_objectives !== undefined
        ? Number(mappedRow.partial_objectives)
        : 0;

      // Never inflate section coverage with outline-only presence when 0 sections exist
      const topicsCoveredBySections =
        chaptersWithSections > 0
          ? Math.min(totalRequiredTopics || Math.max(coveredTopicsFromTable, topicsIncludedInOutline), coveredTopicsFromTable)
          : 0;

      const objectivesAssignedToChapters = assignedObjectiveIds.size;
      const objectivesAddressedBySections = chaptersWithSections > 0 ? mappedFromTable : 0;
      const objectivesVerified = Math.min(objectivesAddressedBySections, verifiedFromTable);
      const objectivesPartiallyAddressed = Math.max(
        0,
        Math.min(objectivesAddressedBySections - objectivesVerified, partialFromTable)
      );
      const objectivesMissing = Math.max(0, totalLearningObjectives - objectivesAddressedBySections);

      // Maintain objectivesMappedToContent strictly as section-addressed count (never conflated with outline-only count)
      const objectivesMappedToContent = objectivesAddressedBySections;

      const missingRequirements: string[] = [];
      if (totalRequiredTopics > topicsIncludedInOutline) {
        missingRequirements.push(
          `${totalRequiredTopics - topicsIncludedInOutline} required curriculum topic(s) not yet included in textbook outline`
        );
      }
      if (totalRequiredTopics > topicsCoveredBySections) {
        missingRequirements.push(
          `${totalRequiredTopics - topicsCoveredBySections} required curriculum topic(s) not yet covered by substantive textbook sections`
        );
      }
      if (objectivesMissing > 0) {
        missingRequirements.push(
          `${objectivesMissing} curriculum learning objective(s) not yet addressed in authored textbook sections`
        );
      }
      if (objectivesPartiallyAddressed > 0) {
        missingRequirements.push(
          `${objectivesPartiallyAddressed} curriculum learning objective(s) are only partially addressed and need deeper verification`
        );
      }
      if (chaptersRes.rows.length > chaptersWithSections) {
        missingRequirements.push(
          `${chaptersRes.rows.length - chaptersWithSections} chapter(s) still awaiting authored section content`
        );
      }

      // Compute coveragePercentage strictly from independently verified substantive coverage
      // so outline-only or partially-addressed content never inflates coverage to 100%.
      const denominator = totalLearningObjectives > 0 ? totalLearningObjectives : Math.max(1, totalRequiredTopics);
      const numerator = totalLearningObjectives > 0 ? objectivesVerified : topicsCoveredBySections;
      const coveragePercentage = Math.min(100, Number(((numerator / denominator) * 100).toFixed(2)));

      const sectionsAwaitingReview = Number(sectionsRes.rows[0]?.awaiting_review ?? 0);
      const approvedContentCount = Number(sectionsRes.rows[0]?.approved_count ?? 0);
      const rejectedContentCount = Number(sectionsRes.rows[0]?.rejected_count ?? 0);

      const contentCoveredTopicIds = Array.isArray(mappedRow?.covered_topic_ids)
        ? mappedRow.covered_topic_ids.map(String)
        : [];
      const contentCoveredTopicSet = new Set(contentCoveredTopicIds);
      const sectionAddressedObjectiveIds = Array.isArray(mappedRow?.section_addressed_objective_ids)
        ? mappedRow.section_addressed_objective_ids.map(String)
        : [];
      const verifiedObjectiveIds = Array.isArray(mappedRow?.verified_objective_ids)
        ? mappedRow.verified_objective_ids.map(String)
        : [];
      const verifiedObjectiveSet = new Set(verifiedObjectiveIds);
      const partiallyAddressedObjectiveIds = Array.isArray(mappedRow?.partial_objective_ids)
        ? mappedRow.partial_objective_ids.map(String).filter(id => !verifiedObjectiveSet.has(id))
        : [];
      const addressedSet = new Set(sectionAddressedObjectiveIds);

      const breakdown: CentralTextbookCoverageBreakdown = {
        outlineTopicIds: Array.from(outlineTopicIds),
        contentCoveredTopicIds,
        missingTopicIds: Array.from(outlineTopicIds).filter(id => !contentCoveredTopicSet.has(id)),
        assignedObjectiveIds: Array.from(assignedObjectiveIds),
        sectionAddressedObjectiveIds,
        verifiedObjectiveIds,
        partiallyAddressedObjectiveIds,
        missingObjectiveIds: Array.from(assignedObjectiveIds).filter(id => !addressedSet.has(id)),
        fabricatedObjectiveIds: [],
        fabricatedTopicIds: [],
        wrongChapterObjectiveMappings: []
      };

      const upserted = await client.query(
        `INSERT INTO production.central_textbook_coverage_manifests
           (textbook_id, curriculum_version_id, subject_id, class_grade_name,
            total_required_topics, topics_included_in_outline, topics_covered_by_sections,
            total_learning_objectives, objectives_mapped_to_content,
            coverage_percentage, missing_requirements,
            sections_awaiting_review, approved_content_count, rejected_content_count,
            objectives_assigned_to_chapters, objectives_addressed_by_sections,
            objectives_verified, objectives_partially_addressed, objectives_missing,
            coverage_breakdown, last_evaluated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, $18, $19, $20::jsonb, now())
         ON CONFLICT (textbook_id) DO UPDATE SET
           total_required_topics = EXCLUDED.total_required_topics,
           topics_included_in_outline = EXCLUDED.topics_included_in_outline,
           topics_covered_by_sections = EXCLUDED.topics_covered_by_sections,
           total_learning_objectives = EXCLUDED.total_learning_objectives,
           objectives_mapped_to_content = EXCLUDED.objectives_mapped_to_content,
           coverage_percentage = EXCLUDED.coverage_percentage,
           missing_requirements = EXCLUDED.missing_requirements,
           sections_awaiting_review = EXCLUDED.sections_awaiting_review,
           approved_content_count = EXCLUDED.approved_content_count,
           rejected_content_count = EXCLUDED.rejected_content_count,
           objectives_assigned_to_chapters = EXCLUDED.objectives_assigned_to_chapters,
           objectives_addressed_by_sections = EXCLUDED.objectives_addressed_by_sections,
           objectives_verified = EXCLUDED.objectives_verified,
           objectives_partially_addressed = EXCLUDED.objectives_partially_addressed,
           objectives_missing = EXCLUDED.objectives_missing,
           coverage_breakdown = EXCLUDED.coverage_breakdown,
           last_evaluated_at = now()
         RETURNING *`,
        [
          tbIdentity.id,
          tbIdentity.curriculum_version_id,
          tbIdentity.subject_id,
          tbIdentity.class_grade_name,
          totalRequiredTopics,
          topicsIncludedInOutline,
          topicsCoveredBySections,
          totalLearningObjectives,
          objectivesMappedToContent,
          coveragePercentage,
          JSON.stringify(missingRequirements),
          sectionsAwaitingReview,
          approvedContentCount,
          rejectedContentCount,
          objectivesAssignedToChapters,
          objectivesAddressedBySections,
          objectivesVerified,
          objectivesPartiallyAddressed,
          objectivesMissing,
          JSON.stringify(breakdown)
        ]
      );

      const row = upserted.rows[0];
      return {
        textbookId: row.textbook_id,
        curriculumVersionId: row.curriculum_version_id,
        subjectId: row.subject_id,
        classGradeName: row.class_grade_name,
        totalRequiredTopics: Number(row.total_required_topics ?? totalRequiredTopics),
        topicsIncludedInOutline: Number(row.topics_included_in_outline ?? topicsIncludedInOutline),
        topicsCoveredBySections: Number(row.topics_covered_by_sections ?? topicsCoveredBySections),
        totalLearningObjectives: Number(row.total_learning_objectives ?? totalLearningObjectives),
        objectivesMappedToContent: Number(row.objectives_mapped_to_content ?? objectivesMappedToContent),
        objectivesAssignedToChapters: Number(row.objectives_assigned_to_chapters ?? objectivesAssignedToChapters),
        objectivesAddressedBySections: Number(row.objectives_addressed_by_sections ?? objectivesAddressedBySections),
        objectivesVerified: Number(row.objectives_verified ?? objectivesVerified),
        objectivesPartiallyAddressed: Number(row.objectives_partially_addressed ?? objectivesPartiallyAddressed),
        objectivesMissing: Number(row.objectives_missing ?? objectivesMissing),
        coveragePercentage: Number(row.coverage_percentage ?? coveragePercentage),
        missingRequirements: Array.isArray(row.missing_requirements)
          ? row.missing_requirements.map(String)
          : missingRequirements,
        coverageBreakdown: (row.coverage_breakdown && typeof row.coverage_breakdown === 'object'
          ? row.coverage_breakdown
          : breakdown) as CentralTextbookCoverageBreakdown,
        sectionsAwaitingReview: Number(row.sections_awaiting_review ?? sectionsAwaitingReview),
        approvedContentCount: Number(row.approved_content_count ?? approvedContentCount),
        rejectedContentCount: Number(row.rejected_content_count ?? rejectedContentCount),
        lastEvaluatedAt: toIso(row.last_evaluated_at)
      };
    });
  }
}
