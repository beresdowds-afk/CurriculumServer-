import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  normalizeClassGrade,
  toCompatibleClassGradeAliases
} from '../curriculum/acquisition/curriculumAcquisitionTypes';
type TenantPrincipal = VerifiedTenantPrincipal;
import {
  SchoolAssessmentError,
  type RetrievedCurriculumTopic,
  type RetrievedLearningObjective,
  type RetrievedTextbookChapter,
  type RetrievedTextbookSection,
  type TextbookGroundingPackage
} from './assessmentTypes';

export interface TextbookRetrievalQuery {
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId?: string;
  topicReferenceIds?: string[];
  chapterIds?: string[];
  sectionId?: string;
}

export interface TextbookGroundingProvider {
  retrieveApprovedTextbookPackage(
    principal: TenantPrincipal,
    query: TextbookRetrievalQuery
  ): Promise<TextbookGroundingPackage>;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(v => String(v || '').trim()).filter(Boolean);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Authoritative Central Curriculum & Approved Textbook Retrieval Adapter.
 *
 * Security & Academic Integrity Rules:
 *   1. Reads ONLY centrally published (`publication_status = 'published'`) and
 *      editorially approved (`editorial_approval_status = 'approved'`) textbooks.
 *   2. Never modifies central curriculum/textbook rows.
 *   3. Fails closed with `INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT` detailing missing
 *      material whenever published textbook chapters/sections/objectives are absent.
 *   4. Never fabricates textbook chapters, sections, or learning objectives.
 */
export class CentralTextbookRetrievalAdapter implements TextbookGroundingProvider {
  constructor(private readonly pool: DatabasePool) {}

  async retrieveApprovedTextbookPackage(
    principal: TenantPrincipal,
    query: TextbookRetrievalQuery
  ): Promise<TextbookGroundingPackage> {
    const subjectRef = (query.subjectReferenceId || '').trim();
    const classGrade = (query.classGradeName || '').trim();
    const curriculumVersion = (query.curriculumVersionId || '').trim();
    const requestedTopicIds = (query.topicReferenceIds || []).map(t => t.trim()).filter(Boolean);
    const requestedChapterIds = (query.chapterIds || []).map(c => c.trim()).filter(Boolean);
    const requestedSectionId = (query.sectionId || '').trim();

    if (!subjectRef || !classGrade) {
      throw new SchoolAssessmentError(
        'VALIDATION_ERROR',
        'Both subjectReferenceId and classGradeName are required to retrieve approved textbook material.',
        400
      );
    }

    const normalizedClassGrade = normalizeClassGrade(classGrade);
    const classGradeAliases = (
      normalizedClassGrade ? toCompatibleClassGradeAliases(normalizedClassGrade) : [classGrade]
    ).map(a => a.toLowerCase());

    return withTenantTransaction(this.pool, principal, async client => {
      // 1. Locate approved & published central textbook matching subject + class (+ optional curriculum version).
      const tbRes = await client.query<{
        id: string;
        curriculum_version_id: string;
        education_level_id: string;
        subject_id: string;
        subject_name: string;
        class_grade_name: string;
        title: string;
        current_version: string;
        publication_status: string;
        editorial_approval_status: string;
      }>(
        `SELECT
           id,
           curriculum_version_id,
           education_level_id,
           subject_id,
           subject_name,
           class_grade_name,
           title,
           current_version,
           publication_status,
           editorial_approval_status
         FROM production.central_textbooks
         WHERE publication_status = 'published'
           AND editorial_approval_status = 'approved'
           AND (lower(subject_id) = lower($1) OR lower(subject_name) = lower($1))
           AND lower(class_grade_name) = ANY($2::text[])
           AND ($3::text = '' OR curriculum_version_id = $3)
         ORDER BY is_verified_authoritative DESC, published_at DESC NULLS LAST, updated_at DESC
         LIMIT 1`,
        [subjectRef, classGradeAliases, curriculumVersion]
      );

      const textbook = tbRes.rows[0];
      if (!textbook) {
        throw new SchoolAssessmentError(
          'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT',
          `No approved and published central textbook was found for subject "${subjectRef}" and class "${classGrade}"${curriculumVersion ? ` (curriculum version "${curriculumVersion}")` : ''}. Assessment generation stopped to prevent ungrounded questions.`,
          422,
          {
            missingRequirements: [
              `Published and approved central textbook for ${subjectRef} (${classGrade})`
            ],
            subjectReferenceId: subjectRef,
            classGradeName: classGrade,
            curriculumVersionId: curriculumVersion || null
          }
        );
      }

      // 2. Fetch published/approved chapters for this textbook.
      const chapRes = await client.query<{
        id: string;
        chapter_number: number;
        title: string;
        summary: string;
        topic_ids: unknown;
        learning_objective_ids: unknown;
      }>(
        `SELECT id, chapter_number, title, summary, topic_ids, learning_objective_ids
         FROM production.central_textbook_chapters
         WHERE textbook_id = $1
           AND status IN ('approved', 'published')
         ORDER BY chapter_number ASC`,
        [textbook.id]
      );

      let matchedChapters = chapRes.rows.map(row => ({
        chapterId: row.id,
        chapterNumber: Number(row.chapter_number),
        title: row.title,
        summary: row.summary || '',
        topicIds: asStringArray(row.topic_ids),
        learningObjectiveIds: asStringArray(row.learning_objective_ids)
      }));

      if (requestedChapterIds.length > 0) {
        const chapSet = new Set(requestedChapterIds.map(c => c.toLowerCase()));
        matchedChapters = matchedChapters.filter(c => chapSet.has(c.chapterId.toLowerCase()));
      }

      if (requestedTopicIds.length > 0) {
        const topicLower = requestedTopicIds.map(t => t.toLowerCase());
        const byTopic = matchedChapters.filter(c => {
          const titleLower = c.title.toLowerCase();
          const summaryLower = c.summary.toLowerCase();
          const idsLower = c.topicIds.map(id => id.toLowerCase());
          return topicLower.some(
            reqT =>
              idsLower.includes(reqT) ||
              titleLower.includes(reqT) ||
              summaryLower.includes(reqT)
          );
        });
        if (byTopic.length > 0) {
          matchedChapters = byTopic;
        } else {
          // Also check curriculum_topics table by title/id to see if chapter topic_ids match canonical IDs
          const resolvedTopicRes = await client.query<{ id: string; title: string }>(
            `SELECT id, title
             FROM production.curriculum_topics
             WHERE lower(id) = ANY($1::text[]) OR lower(title) = ANY($1::text[])`,
            [topicLower]
          );
          const canonicalIds = new Set(resolvedTopicRes.rows.map(r => r.id.toLowerCase()));
          const byCanonical = matchedChapters.filter(c =>
            c.topicIds.some(tid => canonicalIds.has(tid.toLowerCase()))
          );
          if (byCanonical.length > 0) {
            matchedChapters = byCanonical;
          } else {
            throw new SchoolAssessmentError(
              'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT',
              `Approved textbook "${textbook.title}" has no published chapter covering the requested topic(s): ${requestedTopicIds.join(', ')}.`,
              422,
              {
                textbookId: textbook.id,
                missingRequirements: requestedTopicIds.map(
                  t => `Published textbook chapter covering topic "${t}" in ${textbook.title}`
                )
              }
            );
          }
        }
      }

      if (matchedChapters.length === 0) {
        throw new SchoolAssessmentError(
          'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT',
          `Approved textbook "${textbook.title}" does not have published chapters matching the requested scope.`,
          422,
          {
            textbookId: textbook.id,
            missingRequirements: ['At least one approved/published textbook chapter']
          }
        );
      }

      const chapterIds = matchedChapters.map(c => c.chapterId);

      // 3. Fetch approved textbook sections with narrative, worked examples, and practical activities.
      const secRes = await client.query<{
        id: string;
        chapter_id: string;
        section_number: number;
        title: string;
        content_markdown: string;
        examples: unknown;
        worked_solutions: unknown;
        practical_activities: unknown;
        key_vocabulary: unknown;
        common_misconceptions: unknown;
      }>(
        `SELECT
           id,
           chapter_id,
           section_number,
           title,
           content_markdown,
           examples,
           worked_solutions,
           practical_activities,
           key_vocabulary,
           common_misconceptions
         FROM production.central_textbook_sections
         WHERE textbook_id = $1
           AND chapter_id = ANY($2::text[])
           AND review_status = 'approved'
           AND ($3::text = '' OR id = $3)
         ORDER BY chapter_id ASC, section_number ASC`,
        [textbook.id, chapterIds, requestedSectionId]
      );

      const sectionsByChapter = new Map<string, RetrievedTextbookSection[]>();
      for (const row of secRes.rows) {
        const content = (row.content_markdown || '').trim();
        if (content.length < 20 && asArray(row.examples).length === 0 && asArray(row.practical_activities).length === 0) {
          continue;
        }
        const list = sectionsByChapter.get(row.chapter_id) || [];
        list.push({
          sectionId: row.id,
          sectionNumber: Number(row.section_number),
          title: row.title,
          contentMarkdown: content,
          examples: asArray(row.examples),
          workedSolutions: asArray(row.worked_solutions),
          practicalActivities: asArray(row.practical_activities),
          keyVocabulary: asStringArray(row.key_vocabulary),
          commonMisconceptions: asStringArray(row.common_misconceptions)
        });
        sectionsByChapter.set(row.chapter_id, list);
      }

      const chapters: RetrievedTextbookChapter[] = matchedChapters
        .map(c => ({
          ...c,
          sections: sectionsByChapter.get(c.chapterId) || []
        }))
        .filter(c => c.sections.length > 0);

      if (chapters.length === 0) {
        throw new SchoolAssessmentError(
          'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT',
          `Approved textbook "${textbook.title}" lacks approved substantive textbook sections for the requested chapter(s)/topic(s).`,
          422,
          {
            textbookId: textbook.id,
            chapterIds,
            missingRequirements: [
              `Approved textbook sections with instructional explanations or worked examples in "${textbook.title}"`
            ]
          }
        );
      }

      // 4. Retrieve authoritative curriculum topics and learning objectives mapped to these chapters.
      const allTopicIds = Array.from(new Set(chapters.flatMap(c => c.topicIds)));
      const allObjectiveIds = Array.from(new Set(chapters.flatMap(c => c.learningObjectiveIds)));

      const mappedRes = await client.query<{
        topic_id: string | null;
        learning_objective_id: string;
      }>(
        `SELECT topic_id, learning_objective_id
         FROM production.central_textbook_objective_mappings
         WHERE textbook_id = $1
           AND chapter_id = ANY($2::text[])`,
        [textbook.id, chapters.map(c => c.chapterId)]
      );

      for (const m of mappedRes.rows) {
        if (m.topic_id && !allTopicIds.includes(m.topic_id)) allTopicIds.push(m.topic_id);
        if (m.learning_objective_id && !allObjectiveIds.includes(m.learning_objective_id)) {
          allObjectiveIds.push(m.learning_objective_id);
        }
      }

      let topics: RetrievedCurriculumTopic[] = [];
      if (allTopicIds.length > 0) {
        const topicRows = await client.query<{
          id: string;
          title: string;
          term: string | null;
        }>(
          `SELECT id, title, term
           FROM production.curriculum_topics
           WHERE id = ANY($1::text[])`,
          [allTopicIds]
        );
        topics = topicRows.rows.map(r => ({
          id: r.id,
          title: r.title,
          ...(r.term ? { term: r.term } : {})
        }));
      }

      if (topics.length === 0) {
        // Derive topic records strictly from the textbook chapter's approved topic_ids (never invent new IDs)
        topics = chapters.flatMap(c =>
          (c.topicIds.length > 0 ? c.topicIds : [c.chapterId]).map(tid => ({
            id: tid,
            title: c.title
          }))
        );
      }

      let learningObjectives: RetrievedLearningObjective[] = [];
      if (allObjectiveIds.length > 0) {
        const objRows = await client.query<{
          id: string;
          topic_id: string;
          description: string;
          bloom_level: string;
        }>(
          `SELECT id, topic_id, description, bloom_level
           FROM production.curriculum_learning_objectives
           WHERE id = ANY($1::text[])`,
          [allObjectiveIds]
        );
        learningObjectives = objRows.rows.map(r => ({
          id: r.id,
          topicId: r.topic_id,
          description: r.description,
          bloomLevel: r.bloom_level || 'Application'
        }));
      }

      if (learningObjectives.length === 0) {
        throw new SchoolAssessmentError(
          'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT',
          `Approved textbook "${textbook.title}" has no mapped curriculum learning objectives for the selected chapter(s).`,
          422,
          {
            textbookId: textbook.id,
            chapterIds: chapters.map(c => c.chapterId),
            missingRequirements: [
              `Mapped NERDC learning objectives in production.curriculum_learning_objectives for textbook "${textbook.title}"`
            ]
          }
        );
      }

      // 5. Retrieve curriculum standards if available.
      let assessmentStandards: string[] = [];
      try {
        const stdRes = await client.query<{ statement: string }>(
          `SELECT statement
           FROM production.curriculum_standards
           WHERE curriculum_version_id = $1
             AND (subject_id = $2 OR subject_id IS NULL)
           LIMIT 10`,
          [textbook.curriculum_version_id, textbook.subject_id]
        );
        assessmentStandards = stdRes.rows.map(r => r.statement).filter(Boolean);
      } catch {
        // Optional standards table row absent; textbook + learning objectives remain strictly required above.
      }

      return {
        curriculumVersionId: textbook.curriculum_version_id,
        educationLevel: textbook.education_level_id,
        subjectId: textbook.subject_id,
        subjectName: textbook.subject_name,
        classGradeName: textbook.class_grade_name,
        textbookId: textbook.id,
        textbookTitle: textbook.title,
        textbookVersion: textbook.current_version,
        publicationStatus: 'published',
        editorialApprovalStatus: 'approved',
        chapters,
        topics,
        learningObjectives,
        assessmentStandards,
        retrievedAt: new Date().toISOString()
      };
    });
  }
}
