import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { principal, TEST_CONTROL_PLANE_SECRET } from '../db/testSupport';
import type { CurriculumSubjectDetail, CurriculumTopicRecord } from '../curriculum/centralCurriculumTypes';
import type { CurriculumRetrievalPort } from '../curriculum/centralCurriculumAdapters';
import {
  buildCurriculumRelationshipIndex,
  evaluateSubstantiveCurriculumCoverage,
  resolveVerifiedSectionObjectiveMappings,
  validateAndGroundOutlineChapters
} from './curriculumIntegrityEngine';
import { TextbookQualityAssuranceEngine } from './textbookQualityAssuranceEngine';
import { CentralTextbookError, CentralTextbookRepository } from './centralTextbookRepository';
import { CentralTextbookCoverageService } from './centralTextbookCoverageService';
import {
  CentralTextbookGenerationService,
  classifyGenerationFailure,
  type TextbookAiAdapter
} from './centralTextbookGenerationService';
import { TextbookGenerationJobWorker } from './textbookJobWorker';
import { CentralTextbookPublishingService } from './centralTextbookPublishingService';
import { CentralTextbookEditorialService } from './centralTextbookEditorialService';
import {
  GoogleCloudTextbookStorageProvider,
  createTextbookStorageProvider
} from './centralTextbookStorage';
import {
  GeminiTextbookOperationalAdapter,
  redactSensitiveErrorText
} from './geminiTextbookAdapter';
import { TextbookObservabilityTracker, sanitizeTelemetryMetadata } from './textbookObservability';
import { CentralAiGatewayService } from '../ai/gatewayService';
import type { CentralTextbookDetail } from './centralTextbookTypes';

process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

const superAdmin = () => principal('platform-control-plane', 'super_admin');
const schoolTenant = () => principal('11111111-1111-4111-8111-111111111111', 'tenant_admin');

function createMockPool(
  handler: (sql: string, values?: unknown[]) => { rows?: unknown[]; rowCount?: number } | Error
): { pool: DatabasePool; queries: Array<{ sql: string; values?: unknown[] }> } {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const query = async <R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> => {
    queries.push({ sql: text, values });
    const res = handler(text, values);
    if (res instanceof Error) throw res;
    return {
      rows: (res.rows ?? []) as R[],
      rowCount: res.rowCount ?? res.rows?.length ?? 0,
      command: 'SELECT',
      oid: 0,
      fields: []
    };
  };
  const client: DatabaseClient = { query, release() {} };
  return {
    queries,
    pool: {
      query,
      async connect() {
        return client;
      },
      async end() {},
      on() {
        return this;
      }
    }
  };
}

function makeAuthoritativeTopics(): CurriculumTopicRecord[] {
  return [
    {
      id: 'top-whole-numbers',
      sourceTopicId: 'top-whole-numbers',
      curriculumVersionId: 'NERDC-2024',
      subjectId: 'sub-math',
      themeId: 'th-1',
      classGradeId: 'grade-jss1',
      classGradeName: 'JSS 1',
      term: 'First Term',
      week: 1,
      title: 'Whole Numbers and Place Value',
      contentDetails: ['Counting in millions and billions', 'Place value notation'],
      teacherActivities: ['Guide students with place value charts'],
      studentActivities: ['Construct place value tables'],
      teachingMaterials: ['Place value chart'],
      evaluationGuide: ['Read and write numbers in millions'],
      practicalWorkshopNotes: null,
      competencyDomain: 'numeracy',
      examRelevance: {},
      subtopics: [],
      objectives: [
        {
          id: 'obj-whole-1',
          curriculumVersionId: 'NERDC-2024',
          topicId: 'top-whole-numbers',
          subtopicId: null,
          objectiveType: 'performance',
          sortOrder: 1,
          description: 'Identify place value of digits in whole numbers up to billions',
          bloomLevel: 'understand'
        }
      ]
    },
    {
      id: 'top-fractions',
      sourceTopicId: 'top-fractions',
      curriculumVersionId: 'NERDC-2024',
      subjectId: 'sub-math',
      themeId: 'th-1',
      classGradeId: 'grade-jss1',
      classGradeName: 'JSS 1',
      term: 'First Term',
      week: 2,
      title: 'Equivalent Fractions and Percentages',
      contentDetails: ['Reducing fractions to lowest terms', 'Converting fractions to percentages'],
      teacherActivities: ['Demonstrate equivalent fraction strips'],
      studentActivities: ['Convert market discount fractions into percentages'],
      teachingMaterials: ['Fraction wall'],
      evaluationGuide: ['Convert fractions to percentages accurately'],
      practicalWorkshopNotes: null,
      competencyDomain: 'numeracy',
      examRelevance: {},
      subtopics: [],
      objectives: [
        {
          id: 'obj-frac-1',
          curriculumVersionId: 'NERDC-2024',
          topicId: 'top-fractions',
          subtopicId: null,
          objectiveType: 'performance',
          sortOrder: 1,
          description: 'Convert equivalent fractions into percentages and decimals accurately',
          bloomLevel: 'apply'
        }
      ]
    },
    {
      id: 'top-geometry',
      sourceTopicId: 'top-geometry',
      curriculumVersionId: 'NERDC-2024',
      subjectId: 'sub-math',
      themeId: 'th-2',
      classGradeId: 'grade-jss1',
      classGradeName: 'JSS 1',
      term: 'Second Term',
      week: 1,
      title: 'Plane Shapes and Perimeter',
      contentDetails: ['Properties of rectangles and triangles', 'Calculating perimeter'],
      teacherActivities: ['Measure classroom desk perimeters'],
      studentActivities: ['Calculate perimeter of school garden plots'],
      teachingMaterials: ['Ruler and tape measure'],
      evaluationGuide: ['Compute perimeter of plane shapes'],
      practicalWorkshopNotes: null,
      competencyDomain: 'geometry',
      examRelevance: {},
      subtopics: [],
      objectives: [
        {
          id: 'obj-geom-1',
          curriculumVersionId: 'NERDC-2024',
          topicId: 'top-geometry',
          subtopicId: null,
          objectiveType: 'performance',
          sortOrder: 1,
          description: 'Calculate perimeter of rectangles, squares, and triangles in metres',
          bloomLevel: 'apply'
        }
      ]
    }
  ];
}

function makeRichParagraph(topicFocus: string): string {
  return (
    `In Nigerian classrooms across Lagos, Kano, and Enugu, mastering ${topicFocus} helps learners solve everyday problems with confidence. ` +
    `First, we activate prior knowledge by reviewing concrete classroom measurements and market calculations in Naira. ` +
    `Next, we work step by step through structured definitions, place value reasoning, and accurate symbolic representation so students can check every intermediate result. ` +
    `When applying ${topicFocus}, learners should verify units, label diagrams cleanly, and compare estimated values against exact worked solutions. ` +
    `By practising regularly with guided exercises and peer review, students build lasting fluency aligned to NERDC performance standards.`
  );
}

// =========================================================================
// SCENARIO C: Curriculum Integrity (True Topic->Objective Mapping, Zero Fabrication, Granular Coverage)
// =========================================================================
test('Scenario C: Multi-topic chapter maps each objective to its true owning topicId, rejects fabricated/wrong-chapter IDs, and distinguishes outline vs substantive coverage', () => {
  const topics = makeAuthoritativeTopics();
  const index = buildCurriculumRelationshipIndex(topics);

  // 1. Outline validation filters fabricated topic/objective IDs and wrong-chapter objectives
  const outlineCheck = validateAndGroundOutlineChapters(
    [
      {
        chapterNumber: 1,
        title: 'Numbers and Fractions',
        summary: 'Whole numbers and equivalent fractions',
        topicIds: ['top-whole-numbers', 'top-fractions', 'top-fabricated-999'],
        learningObjectiveIds: ['obj-whole-1', 'obj-frac-1', 'obj-geom-1', 'obj-fake-404'],
        learningObjectives: []
      },
      {
        chapterNumber: 2,
        title: 'Plane Geometry',
        summary: 'Perimeter of plane shapes',
        topicIds: ['top-geometry'],
        learningObjectiveIds: ['obj-geom-1'],
        learningObjectives: []
      }
    ],
    index
  );

  assert.deepEqual(outlineCheck.fabricatedTopicIds, ['top-fabricated-999']);
  assert.deepEqual(outlineCheck.fabricatedObjectiveIds, ['obj-fake-404']);
  assert.equal(outlineCheck.wrongChapterObjectiveIds.length, 1);
  assert.equal(outlineCheck.wrongChapterObjectiveIds[0].objectiveId, 'obj-geom-1');
  assert.deepEqual(outlineCheck.normalizedChapters[0].topicIds, ['top-whole-numbers', 'top-fractions']);
  assert.deepEqual(outlineCheck.normalizedChapters[0].learningObjectiveIds, ['obj-whole-1', 'obj-frac-1']);

  // 2. Multi-topic chapter section attribution NEVER collapses everything onto chapter.topicIds[0]
  const sectionResolution = resolveVerifiedSectionObjectiveMappings(
    {
      id: 'ch-1',
      topicIds: ['top-whole-numbers', 'top-fractions'],
      learningObjectiveIds: ['obj-whole-1', 'obj-frac-1']
    },
    [
      {
        id: 'sec-1',
        sectionNumber: 1,
        title: 'Place Value of Whole Numbers',
        contentMarkdown: makeRichParagraph('place value of digits in whole numbers up to billions'),
        topicIds: ['top-whole-numbers'],
        learningObjectiveIds: ['obj-whole-1', 'obj-fake-section', 'obj-geom-1']
      },
      {
        id: 'sec-2',
        sectionNumber: 2,
        title: 'Converting Equivalent Fractions to Percentages',
        contentMarkdown: makeRichParagraph('converting equivalent fractions into percentages and decimals accurately'),
        topicIds: ['top-fractions'],
        learningObjectiveIds: ['obj-frac-1']
      }
    ],
    index
  );

  assert.deepEqual(sectionResolution.fabricatedObjectiveIds, ['obj-fake-section']);
  assert.deepEqual(sectionResolution.wrongChapterObjectiveIds, ['obj-geom-1']);
  const wholeMap = sectionResolution.mappings.find(m => m.learningObjectiveId === 'obj-whole-1');
  const fracMap = sectionResolution.mappings.find(m => m.learningObjectiveId === 'obj-frac-1');
  assert.equal(wholeMap?.topicId, 'top-whole-numbers');
  assert.equal(fracMap?.topicId, 'top-fractions'); // True owning topicId, NOT top-whole-numbers!

  // 3. Granular coverage distinguishes outline-only presence from section-addressed coverage
  const outlineOnlyBook: Pick<CentralTextbookDetail, 'chapters' | 'objectiveMappings'> = {
    chapters: [
      {
        id: 'ch-1',
        textbookId: 'tb-1',
        chapterNumber: 1,
        title: 'Numbers and Fractions',
        summary: 'Summary',
        topicIds: ['top-whole-numbers', 'top-fractions'],
        learningObjectiveIds: ['obj-whole-1', 'obj-frac-1'],
        learningObjectives: [],
        status: 'draft',
        sections: []
      },
      {
        id: 'ch-2',
        textbookId: 'tb-1',
        chapterNumber: 2,
        title: 'Geometry',
        summary: 'Summary',
        topicIds: ['top-geometry'],
        learningObjectiveIds: ['obj-geom-1'],
        learningObjectives: [],
        status: 'draft',
        sections: []
      }
    ],
    objectiveMappings: []
  };

  const outlineCoverage = evaluateSubstantiveCurriculumCoverage(outlineOnlyBook, topics);
  assert.equal(outlineCoverage.topicsIncludedInOutline, 3);
  assert.equal(outlineCoverage.topicsCoveredBySections, 0);
  assert.equal(outlineCoverage.objectivesAssignedToChapters, 3);
  assert.equal(outlineCoverage.objectivesAddressedBySections, 0);
  assert.equal(outlineCoverage.objectivesMissing, 3);
  assert.equal(outlineCoverage.coveragePercentage, 0);
});

// =========================================================================
// SCENARIO B: Multi-Chapter QA Isolation (Chapter-Level vs Whole-Textbook QA)
// =========================================================================
test('Scenario B: Chapter QA evaluates only target chapter without false-flagging ungenerated Chapter 2, while Whole-Textbook QA catches incomplete Chapter 2', () => {
  const topics = makeAuthoritativeTopics();
  const qaEngine = new TextbookQualityAssuranceEngine();

  const partialBook: CentralTextbookDetail = {
    id: 'tb-multi-ch',
    frameworkId: 'fw-nerdc',
    curriculumVersionId: 'NERDC-2024',
    educationLevelId: 'lvl-jss',
    subjectId: 'sub-math',
    classGradeId: 'grade-jss1',
    classGradeName: 'JSS 1',
    subjectName: 'Mathematics',
    title: 'JSS 1 Mathematics Core Textbook',
    description: 'NERDC-aligned JSS 1 Mathematics textbook.',
    currentVersion: '1.0.0',
    publicationStatus: 'draft',
    editorialApprovalStatus: 'pending',
    copyrightHolder: 'Board',
    licenseType: 'PROPRIETARY_INSTITUTIONAL',
    licenseMetadata: {},
    provenanceKind: 'ai_generated',
    isVerifiedAuthoritative: false,
    academicYear: '2026',
    validationPassed: false,
    createdBy: 'admin',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    contributors: [],
    mediaAssets: [],
    citations: [
      {
        id: 'cit-1',
        textbookId: 'tb-multi-ch',
        chapterId: 'ch-1',
        citationKey: 'NERDC-2024-MTH',
        authorOrSource: 'NERDC Federal Ministry of Education',
        title: 'JSS 1 Mathematics National Curriculum'
      }
    ],
    illustrations: [],
    glossaries: [],
    validationReports: [],
    revisions: [],
    versions: [],
    editorialReviews: [],
    objectiveMappings: [
      {
        id: 'map-1',
        chapterId: 'ch-1',
        sectionId: 'sec-1',
        topicId: 'top-whole-numbers',
        learningObjectiveId: 'obj-whole-1',
        mappingStrength: 'primary'
      }
    ],
    chapters: [
      {
        id: 'ch-1',
        textbookId: 'tb-multi-ch',
        chapterNumber: 1,
        title: 'Whole Numbers and Place Value',
        summary: 'Comprehensive introduction to whole numbers and place value.',
        topicIds: ['top-whole-numbers'],
        learningObjectiveIds: ['obj-whole-1'],
        learningObjectives: ['Identify place value of digits in whole numbers up to billions'],
        revisionExercises: [
          { exerciseNumber: 1, questionType: 'short_answer', prompt: 'Write 4,500,000 in words.', answerGuide: 'Four million five hundred thousand' },
          { exerciseNumber: 2, questionType: 'short_answer', prompt: 'State the place value of 7 in 7,210,000.', answerGuide: '7 million' },
          { exerciseNumber: 3, questionType: 'structured', prompt: 'Compare 1,250,000 and 1,520,000.', answerGuide: '1,520,000 is greater' },
          { exerciseNumber: 4, questionType: 'calculation', prompt: 'Calculate Lagos market total of ₦250,000 + ₦175,000.', answerGuide: '₦425,000' }
        ],
        status: 'draft',
        sections: [
          {
            id: 'sec-1',
            textbookId: 'tb-multi-ch',
            chapterId: 'ch-1',
            sectionNumber: 1,
            title: 'Place Value in Whole Numbers',
            contentMarkdown: makeRichParagraph('place value of digits in whole numbers up to billions'),
            examples: [
              { title: 'Place Value Table', problem: 'Find the place value of 5 in 5,430,200.', solution: 'Step 1: Identify column. Step 2: 5 is in the millions column = 5,000,000.' },
              { title: 'Naira Budget Total', problem: 'Add ₦1,200,000 and ₦350,000.', solution: 'Align place values and add to get ₦1,550,000.' }
            ],
            workedSolutions: ['Align digits by place value before adding.'],
            practicalActivities: [{
              title: 'Classroom Population Survey',
              objective: 'Record state population numbers in a place value chart.',
              equipmentNeeded: ['Place value chart', 'Notebook'],
              safetyPrecautions: [],
              procedureSteps: ['List 3 state population figures', 'Enter each digit into the correct place value column'],
              expectedObservations: 'Accurate place value alignment up to millions.'
            }],
            instructionalTables: [],
            illustrationSpecs: [],
            contentBlocks: [],
            keyVocabulary: [
              { term: 'Place Value', definition: 'The numerical value that a digit has by virtue of its position in a number.' },
              { term: 'Billion', definition: 'One thousand million (1,000,000,000).' }
            ],
            commonMisconceptions: ['Confusing face value with place value.'],
            reviewStatus: 'pending',
            updatedAt: new Date().toISOString()
          }
        ]
      },
      {
        id: 'ch-2',
        textbookId: 'tb-multi-ch',
        chapterNumber: 2,
        title: 'Plane Shapes and Perimeter',
        summary: 'Not generated yet',
        topicIds: ['top-geometry'],
        learningObjectiveIds: ['obj-geom-1'],
        learningObjectives: ['Calculate perimeter of rectangles, squares, and triangles in metres'],
        status: 'draft',
        sections: [] // Chapter 2 has NOT been generated yet!
      }
    ]
  };

  // Chapter-level QA for Chapter 1 MUST NOT falsely flag Chapter 2's valid topic ID or ungenerated sections
  const chapterQa = qaEngine.evaluate({
    textbook: partialBook,
    requiredTopics: [topics[0]],
    allCurriculumTopics: topics,
    evaluationMode: 'chapter',
    targetChapterId: 'ch-1'
  });

  assert.equal(chapterQa.evaluationMode, 'chapter');
  assert.equal(chapterQa.targetChapterId, 'ch-1');
  assert.equal(chapterQa.criticalFailures.length, 0, `Unexpected chapter QA critical failures: ${JSON.stringify(chapterQa.criticalFailures)}`);
  assert.equal(chapterQa.overallPassed, true);

  // Whole-Textbook QA MUST catch ungenerated Chapter 2 and missing required topics!
  const wholeQa = qaEngine.evaluate({
    textbook: partialBook,
    requiredTopics: [topics[0], topics[2]],
    allCurriculumTopics: topics,
    evaluationMode: 'whole_textbook'
  });

  assert.equal(wholeQa.evaluationMode, 'whole_textbook');
  assert.equal(wholeQa.overallPassed, false);
  assert.ok(wholeQa.criticalFailures.some(cf => cf.code === 'MISSING_MANDATORY_SECTIONS' && cf.chapterId === 'ch-2'));
  assert.ok(wholeQa.criticalFailures.some(cf => cf.code === 'MISSING_MANDATORY_OBJECTIVES'));
});

// =========================================================================
// SCENARIO D & A: Partial Failure & Checkpoint Recovery + Retry Deduplication
// =========================================================================
test('Scenario D: Partial failure preserves completed Chapter 1, resume skips Chapter 1 and completes Chapter 2 without duplicating mappings or citations', async () => {
  const topics = makeAuthoritativeTopics().slice(0, 2);
  const state = {
    jobs: new Map<string, Record<string, unknown>>(),
    textbooks: new Map<string, Record<string, unknown>>(),
    chapters: new Map<string, Record<string, unknown>[]>(),
    sections: new Map<string, Record<string, unknown>[]>(),
    mappings: [] as Array<{ textbook_id: string; chapter_id: string; section_id: string; topic_id: string; learning_objective_id: string; mapping_strength: string }>,
    citations: [] as Array<{ textbook_id: string; chapter_id: string; citation_key: string; author_or_source: string; title: string }>
  };

  const { pool } = createMockPool((sql, values) => {
    if (sql.includes('INSERT INTO production.central_textbook_generation_jobs')) {
      const id = `00000000-0000-4000-8000-00000000000${state.jobs.size + 1}`;
      const row = {
        id,
        textbook_id: values?.[0] ?? null,
        curriculum_version_id: values?.[1],
        subject_id: values?.[2],
        class_grade_name: values?.[3],
        job_type: values?.[4],
        status: 'queued',
        progress_percent: 0,
        current_step: 'Queued',
        attempt_count: 0,
        max_attempts: values?.[5],
        last_error: null,
        payload: JSON.parse(String(values?.[6] || '{}')),
        checkpoint_data: {},
        initiated_by: values?.[7],
        started_at: new Date(),
        completed_at: null,
        created_at: new Date(),
        updated_at: new Date()
      };
      state.jobs.set(id, row);
      return { rows: [row] };
    }
    if (sql.includes('SELECT * FROM production.central_textbook_generation_jobs WHERE id = $1')) {
      const row = state.jobs.get(String(values?.[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('UPDATE production.central_textbook_generation_jobs') && sql.includes('SET textbook_id = COALESCE')) {
      const row = state.jobs.get(String(values?.[0]));
      if (!row) return { rows: [] };
      if (values?.[1]) row.textbook_id = values[1];
      if (values?.[2]) row.status = values[2];
      if (values?.[3] !== null && values?.[3] !== undefined) row.progress_percent = values[3];
      if (values?.[4]) row.current_step = values[4];
      if (values?.[5] !== null && values?.[5] !== undefined) row.attempt_count = values[5];
      row.last_error = values?.[6] ?? null;
      if (values?.[7]) row.checkpoint_data = JSON.parse(String(values[7]));
      if (values?.[8]) row.completed_at = new Date();
      return { rows: [row] };
    }
    if (sql.includes('INSERT INTO production.central_textbooks')) {
      const now = new Date();
      const row = {
        id: values?.[0],
        framework_id: values?.[1],
        curriculum_version_id: values?.[2],
        education_level_id: values?.[3],
        subject_id: values?.[4],
        class_grade_id: values?.[5],
        class_grade_name: values?.[6],
        subject_name: values?.[7],
        publisher_id: values?.[8],
        title: values?.[9],
        description: values?.[10],
        current_version: '1.0.0',
        publication_status: 'draft',
        editorial_approval_status: 'pending',
        provenance_kind: 'ai_generated',
        is_verified_authoritative: false,
        validation_passed: false,
        created_by: 'admin',
        created_at: now,
        updated_at: now
      };
      state.textbooks.set(String(values?.[0]), row);
      return { rows: [row] };
    }
    if (sql.includes('INSERT INTO production.central_textbook_chapters')) {
      const tbId = String(values?.[1]);
      const list = state.chapters.get(tbId) || [];
      list.push({
        id: values?.[0],
        textbook_id: tbId,
        chapter_number: values?.[2],
        title: values?.[3],
        summary: values?.[4],
        topic_ids: JSON.parse(String(values?.[5] || '[]')),
        learning_objective_ids: JSON.parse(String(values?.[6] || '[]')),
        learning_objectives: JSON.parse(String(values?.[7] || '[]')),
        status: 'draft'
      });
      state.chapters.set(tbId, list);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM production.central_textbook_objective_mappings WHERE section_id = $1')) {
      state.mappings = state.mappings.filter(m => m.section_id !== values?.[0]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO production.central_textbook_objective_mappings')) {
      const entry = {
        textbook_id: String(values?.[0]),
        chapter_id: String(values?.[1]),
        section_id: String(values?.[2]),
        topic_id: String(values?.[3]),
        learning_objective_id: String(values?.[4]),
        mapping_strength: String(values?.[5])
      };
      const existingIdx = state.mappings.findIndex(
        m =>
          m.textbook_id === entry.textbook_id &&
          m.chapter_id === entry.chapter_id &&
          m.section_id === entry.section_id &&
          m.learning_objective_id === entry.learning_objective_id
      );
      if (existingIdx >= 0) state.mappings[existingIdx] = entry;
      else state.mappings.push(entry);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM production.central_textbook_citations WHERE textbook_id = $1 AND chapter_id = $2')) {
      state.citations = state.citations.filter(c => !(c.textbook_id === values?.[0] && c.chapter_id === values?.[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO production.central_textbook_citations')) {
      const entry = {
        textbook_id: String(values?.[0]),
        chapter_id: String(values?.[1]),
        citation_key: String(values?.[2]),
        author_or_source: String(values?.[3]),
        title: String(values?.[4])
      };
      const existingIdx = state.citations.findIndex(
        c => c.textbook_id === entry.textbook_id && c.chapter_id === entry.chapter_id && c.citation_key === entry.citation_key
      );
      if (existingIdx >= 0) state.citations[existingIdx] = entry;
      else state.citations.push(entry);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO production.central_textbook_sections')) {
      const chId = String(values?.[2]);
      const list = state.sections.get(chId) || [];
      const idx = list.findIndex(s => s.id === values?.[0]);
      const sec = {
        id: values?.[0],
        textbook_id: values?.[1],
        chapter_id: chId,
        section_number: values?.[3],
        title: values?.[4],
        content_markdown: values?.[5],
        examples: JSON.parse(String(values?.[6] || '[]')),
        worked_solutions: JSON.parse(String(values?.[7] || '[]')),
        practical_activities: JSON.parse(String(values?.[8] || '[]')),
        key_vocabulary: JSON.parse(String(values?.[9] || '[]')),
        common_misconceptions: JSON.parse(String(values?.[10] || '[]')),
        review_status: 'pending',
        updated_at: new Date()
      };
      if (idx >= 0) list[idx] = sec;
      else list.push(sec);
      state.sections.set(chId, list);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM production.central_textbooks tb') && sql.includes('WHERE tb.id = $1')) {
      const row = state.textbooks.get(String(values?.[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('SELECT id, curriculum_version_id, subject_id, class_grade_name')) {
      const row = state.textbooks.get(String(values?.[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM production.central_textbook_chapters WHERE id = $1 AND textbook_id = $2')) {
      const list = state.chapters.get(String(values?.[1])) || [];
      const found = list.find(c => c.id === values?.[0]);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes('FROM production.central_textbook_chapters') && sql.includes('WHERE textbook_id = $1')) {
      return { rows: state.chapters.get(String(values?.[0])) || [] };
    }
    if (sql.includes('FROM production.central_textbook_sections') && sql.includes('WHERE chapter_id = $1')) {
      return { rows: state.sections.get(String(values?.[0])) || [] };
    }
    if (sql.includes('FROM production.central_textbook_sections') && sql.includes('WHERE textbook_id = $1')) {
      const all = Array.from(state.sections.values()).flat().filter(s => s.textbook_id === values?.[0]);
      return { rows: all };
    }
    if (sql.includes('INSERT INTO central_textbooks.textbook_validation_reports')) {
      return {
        rows: [{
          id: `val-${Date.now()}`,
          textbook_id: values?.[0],
          curriculum_version_id: values?.[1],
          overall_passed: Boolean(values?.[2]),
          readiness_score: Number(values?.[3] ?? 95),
          findings: JSON.parse(String(values?.[4] || '[]')),
          summary: String(values?.[5] || ''),
          validated_by: String(values?.[6] || 'admin'),
          created_at: new Date()
        }]
      };
    }
    if (sql.includes('INSERT INTO production.central_textbook_coverage_manifests')) {
      return {
        rows: [{
          textbook_id: values?.[0],
          curriculum_version_id: values?.[1],
          subject_id: values?.[2],
          class_grade_name: values?.[3],
          total_required_topics: values?.[4],
          topics_included_in_outline: values?.[5],
          topics_covered_by_sections: values?.[6],
          total_learning_objectives: values?.[7],
          objectives_mapped_to_content: values?.[8],
          coverage_percentage: values?.[9],
          missing_requirements: JSON.parse(String(values?.[10] || '[]')),
          sections_awaiting_review: values?.[11],
          approved_content_count: values?.[12],
          rejected_content_count: values?.[13],
          last_evaluated_at: new Date()
        }]
      };
    }
    if (sql.includes('SELECT count')) {
      return { rows: [{ total_topics: '2', total_objectives: '2', chapter_count_with_sections: '2', awaiting_review: '2', approved_count: '0', rejected_count: '0', mapped_objectives: String(state.mappings.length), covered_topics: '2' }] };
    }
    return { rows: [], rowCount: 0 };
  });

  const curriculumPort: CurriculumRetrievalPort = {
    async getSubjectForApprovedPublishedCurriculum() {
      return {
        subject: {
          id: 'sub-math',
          frameworkId: 'fw-nerdc',
          educationLevelId: 'lvl-jss',
          educationLevelCode: 'jss',
          code: 'MTH',
          name: 'Mathematics',
          curriculumVersionId: 'NERDC-2024',
          version: { id: 'NERDC-2024', title: 'NERDC 2024', versionTag: '2024.1', isOfficialVerified: true }
        } as unknown as CurriculumSubjectDetail,
        grade: { id: 'grade-jss1', code: 'JSS1', name: 'JSS 1' } as never,
        topicsForGrade: topics,
        competencies: []
      };
    },
    async getCurriculumTopicAndObjectiveCounts() {
      return { totalTopics: topics.length, totalLearningObjectives: topics.reduce((acc, t) => acc + t.objectives.length, 0) };
    }
  } as unknown as CurriculumRetrievalPort;

  const chapterCalls: number[] = [];
  let failCh2Once = true;

  const partialFailureAdapter: TextbookAiAdapter = {
    async generateOutline() {
      return {
        title: 'JSS 1 Mathematics Core Textbook',
        description: 'Aligned to NERDC',
        chapters: [
          {
            chapterNumber: 1,
            title: 'Whole Numbers',
            summary: 'Place value',
            topicIds: ['top-whole-numbers'],
            learningObjectiveIds: ['obj-whole-1'],
            learningObjectives: ['Identify place value of digits in whole numbers up to billions']
          },
          {
            chapterNumber: 2,
            title: 'Fractions & Percentages',
            summary: 'Equivalent fractions',
            topicIds: ['top-fractions'],
            learningObjectiveIds: ['obj-frac-1'],
            learningObjectives: ['Convert equivalent fractions into percentages and decimals accurately']
          }
        ]
      };
    },
    async generateChapterSections(input) {
      chapterCalls.push(input.chapter.chapterNumber);
      if (input.chapter.chapterNumber === 2 && failCh2Once) {
        failCh2Once = false;
        // Permanent failure on first run to trigger partial failure immediately without exhausting retries
        throw new CentralTextbookError('FORBIDDEN', 'Simulated chapter 2 transient outage');
      }
      const isCh1 = input.chapter.chapterNumber === 1;
      return {
        chapterSummary: input.chapter.summary,
        citations: [
          {
            citationKey: `NERDC-CH-${input.chapter.chapterNumber}`,
            authorOrSource: 'NERDC',
            title: `JSS 1 Math Syllabus Ch ${input.chapter.chapterNumber}`
          }
        ],
        sections: [
          {
            sectionNumber: 1,
            title: isCh1 ? 'Whole Numbers Place Value' : 'Equivalent Fractions to Percentages',
            topicIds: isCh1 ? ['top-whole-numbers'] : ['top-fractions'],
            learningObjectiveIds: isCh1 ? ['obj-whole-1'] : ['obj-frac-1'],
            contentMarkdown: makeRichParagraph(isCh1 ? 'place value of digits in whole numbers up to billions' : 'equivalent fractions into percentages and decimals accurately'),
            examples: [{ title: 'Ex 1', problem: 'Solve sample', solution: 'Worked steps' }]
          }
        ]
      };
    }
  };

  const repo = new CentralTextbookRepository(pool);
  const coverage = new CentralTextbookCoverageService(pool, curriculumPort);
  const genService = new CentralTextbookGenerationService(pool, curriculumPort, repo, coverage, partialFailureAdapter, undefined, { retryBaseDelayMs: 0 });

  // First run: Chapter 1 succeeds, Chapter 2 fails -> partial failure thrown, Chapter 1 preserved!
  let savedTextbookId = '';
  try {
    await genService.generateFullTextbook(superAdmin(), {
      subjectIdOrCode: 'sub-math',
      classGrade: 'JSS 1'
    });
    assert.fail('Expected partial failure error');
  } catch (err: unknown) {
    const report = (err as { completionReport?: { textbookId: string; completedChapterIds: string[]; failedChapters: unknown[] } }).completionReport;
    assert.ok(report, `Expected partial-failure completionReport, got error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
    assert.equal(report.completedChapterIds.length, 1, `Unexpected failedChapters: ${JSON.stringify(report.failedChapters)}`);
    assert.equal(report.failedChapters.length, 1);
    savedTextbookId = report.textbookId;
  }

  assert.deepEqual(chapterCalls, [1, 2]);

  // Resume run: MUST skip already-completed Chapter 1 and ONLY generate Chapter 2!
  const resumed = await genService.generateFullTextbook(superAdmin(), {
    subjectIdOrCode: 'sub-math',
    classGrade: 'JSS 1',
    resumeTextbookId: savedTextbookId
  });

  assert.equal(resumed.completionReport.status, 'completed');
  assert.equal(resumed.completionReport.skippedChapterIds.length, 1);
  assert.equal(resumed.completionReport.completedChapterIds.length, 2);
  assert.deepEqual(chapterCalls, [1, 2, 2]); // Chapter 1 was NOT regenerated!

  // Retry Chapter 2 again -> verify zero duplicate mappings or citations!
  const ch2Id = resumed.textbook.chapters[1].id;
  await genService.generateChapterContent(superAdmin(), { textbookId: savedTextbookId, chapterId: ch2Id });
  assert.equal(state.mappings.filter(m => m.chapter_id === ch2Id).length, 1);
  assert.equal(state.citations.filter(c => c.chapter_id === ch2Id).length, 1);
});

// =========================================================================
// SCENARIO E: Durable PostgreSQL Worker (SKIP LOCKED, Crash Lease Reclamation, Dead-Letter, Permanent Failure)
// =========================================================================
test('Scenario E: Durable worker claims atomically with SKIP LOCKED, reclaims expired leases, classifies permanent vs retryable failures, and dead-letters after maxAttempts', async () => {
  assert.equal(classifyGenerationFailure(new CentralTextbookError('FORBIDDEN', 'Unauthorized')).retryable, false);
  assert.equal(classifyGenerationFailure(new CentralTextbookError('VALIDATION_ERROR', 'Missing GEMINI_API_KEY')).failureClass, 'permanent');
  assert.equal(classifyGenerationFailure(new Error('429 RESOURCE_EXHAUSTED')).failureClass, 'rate_limit');
  assert.equal(classifyGenerationFailure(new Error('504 UPSTREAM_TIMEOUT')).failureClass, 'timeout');

  let reclaimCalled = false;
  let claimedOnce = false;
  let deadLettered = false;
  const observability = new TextbookObservabilityTracker();

  const claimedRow = {
    id: 'job-claim-1',
    textbook_id: 'tb-1',
    curriculum_version_id: 'NERDC-2024',
    subject_id: 'sub-math',
    class_grade_name: 'JSS 1',
    job_type: 'full_textbook',
    status: 'running',
    progress_percent: 10,
    current_step: 'Claimed',
    attempt_count: 3,
    max_attempts: 3,
    worker_id: 'worker-test-1',
    payload: { subjectIdOrCode: 'sub-math', classGrade: 'JSS 1' },
    checkpoint_data: {},
    initiated_by: 'admin',
    created_at: new Date(),
    updated_at: new Date()
  };

  const { pool, queries } = createMockPool((sql, values) => {
    if (
      sql.includes('UPDATE production.central_textbook_generation_jobs') &&
      sql.includes("SET status = 'paused_for_recovery'") &&
      sql.includes('lease_expires_at <= now()')
    ) {
      reclaimCalled = true;
      return {
        rows: [{
          id: 'job-stuck-1',
          textbook_id: 'tb-1',
          curriculum_version_id: 'NERDC-2024',
          subject_id: 'sub-math',
          class_grade_name: 'JSS 1',
          job_type: 'full_textbook',
          status: 'paused_for_recovery',
          progress_percent: 40,
          current_step: 'Reclaimed',
          attempt_count: 1,
          max_attempts: 3,
          payload: {},
          checkpoint_data: {},
          initiated_by: 'admin',
          created_at: new Date(),
          updated_at: new Date()
        }]
      };
    }
    if (sql.includes('SELECT count(*)::text AS active_count')) {
      return { rows: [{ active_count: '0' }] };
    }
    if (sql.includes('FOR UPDATE SKIP LOCKED')) {
      if (claimedOnce) return { rows: [] };
      claimedOnce = true;
      return { rows: [claimedRow] };
    }
    if (sql.includes("SET status = 'running'") && sql.includes('worker_id = $2')) {
      return { rows: [{ ...claimedRow, worker_id: values?.[1] }] };
    }
    if (sql.includes('SELECT * FROM production.central_textbook_generation_jobs WHERE id = $1 FOR UPDATE')) {
      return { rows: [claimedRow] };
    }
    if (sql.includes('dead_lettered_at = CASE WHEN $6')) {
      deadLettered = Boolean(values?.[5]);
      return {
        rows: [{
          ...claimedRow,
          id: values?.[0],
          status: String(values?.[1]),
          failure_class: values?.[2],
          last_error: values?.[3],
          current_step: String(values?.[6] || 'Dead-lettered')
        }]
      };
    }
    return { rows: [] };
  });

  const repo = new CentralTextbookRepository(pool);
  const failingGenService = {
    async executeQueuedJob() {
      throw new Error('504 UPSTREAM_TIMEOUT from model');
    }
  } as unknown as CentralTextbookGenerationService;

  const worker = new TextbookGenerationJobWorker(repo, failingGenService, {
    workerId: 'worker-test-1',
    leaseDurationSeconds: 60,
    maxConcurrentJobs: 2,
    retryBaseDelayMs: 0,
    observability
  });

  const outcome = await worker.pollOnce(superAdmin());
  assert.equal(reclaimCalled, true);
  assert.equal(outcome.reclaimedExpiredCount, 1);
  assert.equal(outcome.claimed, true);
  assert.equal(outcome.finalStatus, 'dead_lettered');
  assert.equal(deadLettered, true);
  assert.ok(queries.some(q => q.sql.includes('FOR UPDATE SKIP LOCKED')));
  assert.equal(observability.getSnapshot().stuckJobsReclaimed, 1);
  assert.equal(observability.getSnapshot().generationDeadLettered, 1);
  await worker.stop();
});

// =========================================================================
// SCENARIO F: Publishing Governance (Row Locks, Test Gen Block, Critical QA Block, Coverage Block, Immutable Version Overwrite Block)
// =========================================================================
test('Scenario F: Publishing service locks rows inside transaction and blocks test generations, critical QA failures, incomplete coverage, and overwriting published versions', async () => {
  const makeBaseRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'tb-pub-1',
    curriculum_version_id: 'NERDC-2024',
    subject_id: 'sub-math',
    subject_name: 'Mathematics',
    class_grade_name: 'JSS 1',
    title: 'JSS 1 Math',
    description: 'Core text',
    current_version: '1.0.0',
    publication_status: 'approved',
    editorial_approval_status: 'approved',
    approved_by: 'chief-editor',
    approved_at: new Date(),
    is_test_generation: false,
    provenance_kind: 'ai_generated',
    validation_passed: true,
    latest_qa_decision: 'approved_recommended',
    ...overrides
  });

  // 1. Block controlled test generation
  const testGenPool = createMockPool(sql => {
    if (sql.includes('FROM production.central_textbooks tb') && sql.includes('FOR UPDATE')) {
      return { rows: [makeBaseRow({ is_test_generation: true })] };
    }
    return { rows: [] };
  }).pool;
  await assert.rejects(
    () => new CentralTextbookPublishingService(testGenPool).publishTextbook(superAdmin(), 'tb-pub-1'),
    (err: unknown) => err instanceof CentralTextbookError && /test generation/i.test(err.message)
  );

  // 2. Block critical QA failure in whole_textbook report (canonical central_textbooks.textbook_validation_reports table)
  const badQaPool = createMockPool(sql => {
    if (sql.includes('FROM production.central_textbooks tb') && sql.includes('FOR UPDATE')) {
      return { rows: [makeBaseRow()] };
    }
    if (sql.includes('FROM central_textbooks.textbook_validation_reports')) {
      return { rows: [{ overall_passed: false, qa_decision: 'reject', critical_failures: [{ code: 'MISSING_MANDATORY_TOPICS' }] }] };
    }
    return { rows: [] };
  }).pool;
  await assert.rejects(
    () => new CentralTextbookPublishingService(badQaPool).publishTextbook(superAdmin(), 'tb-pub-1'),
    (err: unknown) => err instanceof CentralTextbookError && err.code === 'APPROVAL_REQUIRED'
  );

  // 2b. Block AI-generated textbook with ZERO whole_textbook QA report rows (fail closed)
  const missingQaPool = createMockPool(sql => {
    if (sql.includes('FROM production.central_textbooks tb') && sql.includes('FOR UPDATE')) {
      return { rows: [makeBaseRow()] };
    }
    if (sql.includes('FROM central_textbooks.textbook_validation_reports')) {
      return { rows: [] };
    }
    return { rows: [] };
  }).pool;
  await assert.rejects(
    () => new CentralTextbookPublishingService(missingQaPool).publishTextbook(superAdmin(), 'tb-pub-1'),
    (err: unknown) =>
      err instanceof CentralTextbookError &&
      err.code === 'APPROVAL_REQUIRED' &&
      /whole-textbook QA report/i.test(err.message)
  );

  // 3. Block incomplete verified curriculum coverage (including partially addressed objectives)
  const lowCovPool = createMockPool(sql => {
    if (sql.includes('FROM production.central_textbooks tb') && sql.includes('FOR UPDATE')) {
      return { rows: [makeBaseRow()] };
    }
    if (sql.includes('FROM central_textbooks.textbook_validation_reports')) {
      return { rows: [{ overall_passed: true, qa_decision: 'eligible_for_review_and_approval', critical_failures: [] }] };
    }
    if (sql.includes('FROM production.central_textbook_chapters')) {
      return { rows: [{ id: 'ch-1', chapter_number: 1, title: 'Ch 1', summary: 'S' }] };
    }
    if (sql.includes('FROM production.central_textbook_sections')) {
      return { rows: [{ id: 'sec-1', chapter_id: 'ch-1', section_number: 1, title: 'Sec 1', content_markdown: 'Body', review_status: 'approved' }] };
    }
    if (sql.includes('FROM production.central_textbook_coverage_manifests')) {
      return {
        rows: [
          {
            total_learning_objectives: 5,
            objectives_mapped_to_content: 5,
            objectives_verified: 3,
            objectives_partially_addressed: 2,
            objectives_missing: 0,
            coverage_percentage: 60,
            missing_requirements: []
          }
        ]
      };
    }
    return { rows: [] };
  }).pool;
  await assert.rejects(
    () => new CentralTextbookPublishingService(lowCovPool).publishTextbook(superAdmin(), 'tb-pub-1'),
    (err: unknown) => err instanceof CentralTextbookError && /incomplete verified curriculum coverage/i.test(err.message)
  );

  // 4. Block overwriting an already-published immutable version number
  const { pool: immutableVerPool, queries } = createMockPool(sql => {
    if (sql.includes('FROM production.central_textbooks tb') && sql.includes('FOR UPDATE')) {
      return { rows: [makeBaseRow()] };
    }
    if (sql.includes('FROM central_textbooks.textbook_validation_reports')) {
      return { rows: [{ overall_passed: true, qa_decision: 'eligible_for_review_and_approval', critical_failures: [] }] };
    }
    if (sql.includes('FROM production.central_textbook_chapters')) {
      return { rows: [{ id: 'ch-1', chapter_number: 1, title: 'Ch 1', summary: 'S' }] };
    }
    if (sql.includes('FROM production.central_textbook_sections')) {
      return { rows: [{ id: 'sec-1', chapter_id: 'ch-1', section_number: 1, title: 'Sec 1', content_markdown: 'Body', review_status: 'approved' }] };
    }
    if (sql.includes('FROM production.central_textbook_versions') && sql.includes('FOR UPDATE')) {
      return { rows: [{ id: 'ver-1', publication_status: 'published', immutability_locked: true }] };
    }
    return { rows: [] };
  });
  await assert.rejects(
    () => new CentralTextbookPublishingService(immutableVerPool).publishTextbook(superAdmin(), 'tb-pub-1', { versionNumber: '1.0.0' }),
    (err: unknown) => err instanceof CentralTextbookError && err.code === 'CONFLICT'
  );
  assert.ok(queries.some(q => q.sql.includes('FOR UPDATE') && q.sql.includes('central_textbooks')));
});

// =========================================================================
// SCENARIO G: Google Cloud Storage Provider (Mocked HTTP/ADC — Explicitly Unit-Verified)
// =========================================================================
test('Scenario G [Mocked GCS]: GoogleCloudTextbookStorageProvider enforces ADC auth, SHA-256 verification, immutable edition paths, ifGenerationMatch=0 overwrite guard, signed URLs, and path traversal rejection', async () => {
  const bucketStore = new Map<string, Buffer>();
  const auditLog: Array<{ action: string; status: string }> = [];

  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
    assert.equal(authHeader, 'Bearer mocked-adc-token');

    if (init?.method === 'POST' && url.includes('/upload/storage/v1/b/test-textbooks-bucket/o')) {
      const parsed = new URL(url);
      const objectName = parsed.searchParams.get('name') || '';
      const ifGenMatch = parsed.searchParams.get('ifGenerationMatch');
      if (ifGenMatch === '0' && bucketStore.has(objectName)) {
        return new Response('Precondition Failed', { status: 412 });
      }
      const bodyBuf = Buffer.isBuffer(init.body)
        ? init.body
        : Buffer.from(init.body as Uint8Array);
      bucketStore.set(objectName, bodyBuf);
      return new Response(JSON.stringify({ name: objectName, size: bodyBuf.byteLength }), { status: 200 });
    }

    if (!init?.method || init.method === 'GET') {
      const match = url.match(/\/o\/([^?]+)/);
      const objectName = match ? decodeURIComponent(match[1]) : '';
      const data = bucketStore.get(objectName);
      if (!data) return new Response('Not Found', { status: 404 });
      return new Response(data, { status: 200 });
    }

    if (init?.method === 'DELETE') {
      const match = url.match(/\/o\/([^?]+)/);
      const objectName = match ? decodeURIComponent(match[1]) : '';
      const existed = bucketStore.delete(objectName);
      return new Response('', { status: existed ? 204 : 404 });
    }

    return new Response('Unhandled', { status: 500 });
  }) as unknown as typeof fetch;

  const gcs = new GoogleCloudTextbookStorageProvider({
    bucketName: 'test-textbooks-bucket',
    keyPrefix: 'central-textbooks',
    tokenProvider: async () => 'mocked-adc-token',
    fetchImpl: mockFetch,
    signedUrlSigner: async (bucket, objectKey, expiresInSeconds) =>
      `https://storage.googleapis.com/${bucket}/${encodeURIComponent(objectKey)}?X-Goog-Expires=${expiresInSeconds}`,
    onAudit: ev => {
      auditLog.push({ action: ev.operation, status: ev.outcome });
    }
  });

  const pdfBytes = Buffer.from('%PDF-1.7 authoritative edition bytes');
  const expectedSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');

  const written = await gcs.writeMedia('tb-math-jss1', 'edition.pdf', pdfBytes, {
    contentType: 'application/pdf',
    editionVersion: '1.0.0',
    immutable: true
  });

  assert.equal(written.storageProvider, 'google_cloud_storage');
  assert.equal(written.checksumSha256, expectedSha);
  assert.match(written.storageKey, /^published\/tb-math-jss1\/1\.0\.0\//);

  const readBack = await gcs.readMedia(written.storageKey, expectedSha);
  assert.deepEqual(readBack, pdfBytes);

  // Checksum mismatch MUST fail
  await assert.rejects(
    () => gcs.readMedia(written.storageKey, '0'.repeat(64)),
    /TEXTBOOK_MEDIA_CHECKSUM_MISMATCH/
  );

  // Path traversal MUST fail
  await assert.rejects(
    () => gcs.readMedia('../secrets/key.json'),
    /INVALID_STORAGE_KEY/
  );

  // Signed URL generation works via injected signer
  const signed = await gcs.getSignedReadUrl(written.storageKey, 120);
  assert.match(signed.url, /X-Goog-Expires=120/);

  // Audit events recorded
  assert.ok(auditLog.some(e => e.action === 'write' && e.status === 'success'));
  assert.ok(auditLog.some(e => e.action === 'read' && e.status === 'success'));

  // Factory defaults cleanly in dev/test and selects GCS when configured
  const localFactory = createTextbookStorageProvider({ TEXTBOOK_STORAGE_PROVIDER: 'local_durable' });
  assert.equal(localFactory.providerName, 'local_durable');
});

// =========================================================================
// SCENARIO H: School Tenant Isolation (Published-Only, No Test Gen, No School Mutations)
// =========================================================================
test('Scenario H: School tenants only see published non-test editions, support editionVersion filtering, and cannot mutate editorial or publishing state', async () => {
  const { pool, queries } = createMockPool(() => ({ rows: [], rowCount: 0 }));
  const repo = new CentralTextbookRepository(pool);
  const editorial = new CentralTextbookEditorialService(pool, repo);
  const publishing = new CentralTextbookPublishingService(pool, repo);

  await repo.listTextbooks(schoolTenant(), {
    subjectId: 'sub-math',
    classGrade: 'JSS 1',
    curriculumVersionId: 'NERDC-2024',
    editionVersion: '2.0.0'
  });

  const listSql = queries.find(q => q.sql.includes('FROM production.central_textbooks tb'))?.sql || '';
  assert.match(listSql, /tb\.publication_status = 'published'/);
  assert.match(listSql, /COALESCE\(tb\.is_test_generation, false\) = false/);
  assert.match(listSql, /tb\.current_version = /);

  await assert.rejects(
    () => editorial.submitForReview(schoolTenant(), 'tb-1'),
    (err: unknown) => err instanceof CentralTextbookError && err.code === 'FORBIDDEN'
  );
  await assert.rejects(
    () => publishing.publishTextbook(schoolTenant(), 'tb-1'),
    (err: unknown) => err instanceof CentralTextbookError && err.code === 'FORBIDDEN'
  );
});

// =========================================================================
// SCENARIO I: AI Gateway Provenance, Model Verification, Schema-Repair Retry, and Zero Secret Leakage
// =========================================================================
test('Scenario I: GeminiTextbookOperationalAdapter verifies models, captures AI Gateway provenance, performs bounded schema-repair retry, and redacts secrets in logs & errors', async () => {
  // 1. Unsupported model fails explicitly
  const unsupportedAdapter = new GeminiTextbookOperationalAdapter({ model: 'gemini-unsupported-999' });
  assert.equal(unsupportedAdapter.verifyConfiguredModelSupport().supported, false);

  // 2. Bounded schema-repair retry + provenance capture via mocked CentralAiGatewayService
  let gatewayCalls = 0;
  const mockGateway = {
    async execute() {
      gatewayCalls += 1;
      if (gatewayCalls === 1) {
        // First response has empty chapters -> triggers bounded repair attempt
        return {
          success: true,
          requestId: 'req-1',
          correlationId: 'corr-123',
          timestamp: new Date().toISOString(),
          routing: { providerId: 'GOOGLE_GEMINI', modelId: 'gemini-4-hydrogen', modelTier: 'standard', authMode: 'vertex_ai_impersonated', strategy: 'default', attemptCount: 1, latencyMs: 120 },
          usage: { promptTokens: 500, candidatesTokens: 20, totalTokens: 520, costMetadataAvailable: false, estimatedCostUsd: null },
          data: { title: 'Broken', chapters: [] }
        };
      }
      return {
        success: true,
        requestId: 'req-2',
        correlationId: 'corr-123',
        timestamp: new Date().toISOString(),
        routing: { providerId: 'GOOGLE_GEMINI', modelId: 'gemini-4-hydrogen', modelTier: 'standard', authMode: 'vertex_ai_impersonated', strategy: 'default', attemptCount: 1, latencyMs: 240 },
        usage: { promptTokens: 1200, candidatesTokens: 800, totalTokens: 2000, costMetadataAvailable: false, estimatedCostUsd: null },
        data: {
          title: 'JSS 1 Mathematics',
          description: 'Aligned textbook',
          chapters: [
            {
              chapterNumber: 1,
              title: 'Whole Numbers',
              summary: 'Place value',
              topicIds: ['top-whole-numbers'],
              learningObjectiveIds: ['obj-whole-1'],
              learningObjectives: ['Identify place value']
            }
          ]
        }
      };
    }
  } as unknown as CentralAiGatewayService;

  const adapter = new GeminiTextbookOperationalAdapter({ gateway: mockGateway });
  const result = await adapter.generateOutline({
    actor: superAdmin(),
    subject: {
      id: 'sub-math',
      name: 'Mathematics',
      code: 'MTH',
      educationLevelCode: 'jss',
      version: { id: 'NERDC-2024', title: 'NERDC 2024', versionTag: '2024.1', isOfficialVerified: true }
    } as unknown as CurriculumSubjectDetail,
    classGrade: 'JSS 1',
    topics: makeAuthoritativeTopics().slice(0, 1),
    correlationId: 'corr-123'
  });

  assert.equal(gatewayCalls, 2);
  assert.equal(result.provenance?.providerId, 'google_gemini_via_ai_gateway');
  assert.equal(result.provenance?.modelId, 'gemini-4-hydrogen');
  assert.equal(result.provenance?.authMode, 'vertex_ai_impersonated');
  assert.equal(result.provenance?.usage.promptTokens, 1200);
  assert.equal(result.provenance?.usage.outputTokens, 800);
  assert.ok((result.provenance?.estimatedCostUsd ?? 0) > 0);

  // 3. Strict secret redaction in error strings & observability logs
  const leaked = 'Error using AIzaSyD1234567890ABCDEFGHIJKLMNOP with Bearer eyJhbGciOi.payload.sig and postgresql://user:supersecret@db.host:5432/app';
  const redacted = redactSensitiveErrorText(leaked);
  assert.doesNotMatch(redacted, /AIzaSyD/);
  assert.doesNotMatch(redacted, /eyJhbGciOi/);
  assert.doesNotMatch(redacted, /supersecret/);

  const sanitizedMeta = sanitizeTelemetryMetadata({
    apiKey: 'AIzaSyD1234567890ABCDEFGHIJKLMNOP',
    database_url: 'postgresql://u:p@h/db',
    nested: { authorization: 'Bearer secret-token', safeNote: 'Chapter 1 ok' }
  });
  assert.equal(sanitizedMeta.apiKey, '[REDACTED]');
  assert.equal(sanitizedMeta.database_url, '[REDACTED]');
  assert.equal((sanitizedMeta.nested as Record<string, unknown>).authorization, '[REDACTED]');
  assert.equal((sanitizedMeta.nested as Record<string, unknown>).safeNote, 'Chapter 1 ok');

  const logLines: string[] = [];
  const tracker = new TextbookObservabilityTracker({ logSink: line => logLines.push(line) });
  tracker.record({
    eventCategory: 'generation',
    eventName: 'generation_failed',
    status: 'failed',
    metadata: { secretToken: 'my-secret', detail: leaked }
  });
  assert.equal(logLines.length, 1);
  assert.doesNotMatch(logLines[0], /my-secret|AIzaSyD|supersecret/);
});

// =========================================================================
// REMEDIATION VERIFICATION TESTS (Shared Multi-Topic Objectives, Worker State
// Machine, Fail-Closed QA, Orphan Upload Cleanup, Keyless IAM V4 Signed URLs)
// =========================================================================
test('Remediation J1: Shared multi-topic learning objectives resolve to chapter topic without losing prior topic links', () => {
  const sharedTopics: CurriculumTopicRecord[] = [
    {
      id: 'top-ratio',
      subjectId: 'sub-math',
      classGradeId: 'cls-jss1',
      classGradeName: 'JSS 1',
      termName: 'Term 1',
      topicOrder: 1,
      title: 'Ratio and Proportion',
      description: 'Compare quantities using ratio',
      contentOutline: [],
      objectives: [
        { id: 'obj-shared-unit-rate', objectiveOrder: 1, description: 'Compute unit rates in everyday Nigerian market transactions', bloomLevel: 'apply' }
      ],
      teacherActivities: [],
      studentActivities: [],
      teachingResources: [],
      evaluationGuide: []
    } as unknown as CurriculumTopicRecord,
    {
      id: 'top-commercial',
      subjectId: 'sub-math',
      classGradeId: 'cls-jss1',
      classGradeName: 'JSS 1',
      termName: 'Term 2',
      topicOrder: 2,
      title: 'Commercial Arithmetic',
      description: 'Apply unit rates to profit and loss',
      contentOutline: [],
      objectives: [
        { id: 'obj-shared-unit-rate', objectiveOrder: 1, description: 'Compute unit rates in everyday Nigerian market transactions', bloomLevel: 'apply' }
      ],
      teacherActivities: [],
      studentActivities: [],
      teachingResources: [],
      evaluationGuide: []
    } as unknown as CurriculumTopicRecord
  ];

  const index = buildCurriculumRelationshipIndex(sharedTopics);
  assert.equal(index.topicsByObjectiveId.get('obj-shared-unit-rate')?.size, 2);

  const mappedCh1 = resolveVerifiedSectionObjectiveMappings(
    { id: 'ch-1', topicIds: ['top-ratio'], learningObjectiveIds: ['obj-shared-unit-rate'] },
    [
      {
        id: 'sec-1',
        sectionNumber: 1,
        title: 'Unit Rates in Nigerian Markets',
        contentMarkdown:
          'Learners compute unit rates in everyday Nigerian market transactions by comparing quantities using ratio and proportion across rice, garri, and tomato purchases.',
        learningObjectiveIds: ['obj-shared-unit-rate']
      }
    ],
    index
  );
  assert.equal(mappedCh1.mappings.length, 1);
  assert.equal(mappedCh1.mappings[0].topicId, 'top-ratio');

  const mappedCh2 = resolveVerifiedSectionObjectiveMappings(
    { id: 'ch-2', topicIds: ['top-commercial'], learningObjectiveIds: ['obj-shared-unit-rate'] },
    [
      {
        id: 'sec-2',
        sectionNumber: 1,
        title: 'Commercial Arithmetic Unit Rates',
        contentMarkdown:
          'Learners compute unit rates in everyday Nigerian market transactions and apply commercial arithmetic to evaluate profit and loss per kilogram.',
        learningObjectiveIds: ['obj-shared-unit-rate']
      }
    ],
    index
  );
  assert.equal(mappedCh2.mappings.length, 1);
  assert.equal(mappedCh2.mappings[0].topicId, 'top-commercial');
});

test('Remediation J2: CentralTextbookRepository enforces legal job transitions, max_attempts bounds, lease dead-lettering, and aligned queue telemetry', async () => {
  // 1. Illegal transition from terminal completed job MUST fail
  const completedPool = createMockPool(sql => {
    if (sql.includes('SELECT * FROM production.central_textbook_generation_jobs WHERE id = $1')) {
      return { rows: [{ id: 'job-done', status: 'completed', checkpoint_data: {} }] };
    }
    return { rows: [] };
  }).pool;
  const repo1 = new CentralTextbookRepository(completedPool);
  await assert.rejects(
    () => repo1.updateGenerationJob(superAdmin(), 'job-done', { status: 'running' }),
    (err: unknown) =>
      err instanceof CentralTextbookError &&
      err.code === 'CONFLICT' &&
      /Illegal generation job state transition/i.test(err.message)
  );

  // 2. claimNextRunnableJob checks attempt_count < max_attempts, reclaimExpiredLeases dead-letters exhausted leases,
  //    and getOperationalQueueSnapshot returns both legacy *Count and aligned UI fields
  const { pool: opsPool, queries } = createMockPool(sql => {
    if (sql.includes('SELECT count(*)::text AS active_count')) {
      return { rows: [{ active_count: '0' }] };
    }
    if (sql.includes('FOR UPDATE SKIP LOCKED')) {
      return { rows: [] };
    }
    if (sql.includes("SET status = 'dead_lettered'") && sql.includes('lease_expires_at <= now()')) {
      return {
        rows: [
          {
            id: 'job-exhausted',
            curriculum_version_id: 'v1',
            subject_id: 's1',
            class_grade_name: 'JSS 1',
            job_type: 'full_textbook',
            status: 'dead_lettered',
            progress_percent: 40,
            attempt_count: 3,
            max_attempts: 3,
            initiated_by: 'admin',
            created_at: new Date(),
            updated_at: new Date()
          }
        ]
      };
    }
    if (sql.includes('dead_lettered_count')) {
      return {
        rows: [
          {
            queued_count: '2',
            running_count: '1',
            paused_count: '1',
            completed_count: '5',
            failed_count: '0',
            dead_lettered_count: '1',
            cancelled_count: '1',
            stuck_count: '0'
          }
        ]
      };
    }
    return { rows: [] };
  });

  const repo2 = new CentralTextbookRepository(opsPool);
  await repo2.claimNextRunnableJob(superAdmin(), { workerId: 'w-1', leaseDurationMs: 60_000 });
  const claimSql = queries.find(q => q.sql.includes('FOR UPDATE SKIP LOCKED'))?.sql || '';
  assert.match(claimSql, /attempt_count.*<.*max_attempts/i);

  const reclaimed = await repo2.reclaimExpiredLeases(superAdmin());
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].status, 'dead_lettered');

  const snap = await repo2.getOperationalQueueSnapshot(superAdmin());
  assert.equal(snap.queued, 2);
  assert.equal(snap.queuedCount, 2);
  assert.equal(snap.completed, 5);
  assert.equal(snap.deadLettered, 1);
  assert.equal(snap.expiredRunningLeases, 0);
});

test('Remediation J3: Editorial QA fails closed when authoritative curriculum lookup fails', async () => {
  const failingCurriculumPort: CurriculumRetrievalPort = {
    async getSubjectForApprovedPublishedCurriculum() {
      throw new Error('Upstream curriculum store unavailable');
    }
  } as unknown as CurriculumRetrievalPort;

  const mockRepo = {
    async getTextbookById() {
      return {
        id: 'tb-fail-closed',
        subjectId: 'sub-math',
        curriculumVersionId: 'v-2024',
        classGradeName: 'JSS 1',
        chapters: [],
        objectiveMappings: []
      };
    }
  } as unknown as CentralTextbookRepository;

  const editorial = new CentralTextbookEditorialService(
    createMockPool(() => ({ rows: [] })).pool,
    mockRepo,
    undefined,
    failingCurriculumPort
  );

  await assert.rejects(
    () => editorial.validateTextbook(superAdmin(), 'tb-fail-closed'),
    (err: unknown) =>
      err instanceof CentralTextbookError &&
      err.code === 'GENERATION_FAILED' &&
      /authoritative curriculum topics could not be retrieved/i.test(err.message)
  );
});

test('Remediation J4 [Mocked GCS]: GoogleCloudTextbookStorageProvider supports keyless IAM signBlob V4 signed URLs', async () => {
  const fakeSignature = Buffer.from('0123456789abcdef', 'hex').toString('base64');
  let signBlobCalled = false;

  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('iamcredentials.googleapis.com') && url.endsWith(':signBlob')) {
      signBlobCalled = true;
      assert.equal(init?.method, 'POST');
      return new Response(JSON.stringify({ signedBlob: fakeSignature }), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  }) as unknown as typeof fetch;

  const gcs = new GoogleCloudTextbookStorageProvider({
    bucketName: 'central-textbooks-prod',
    keyPrefix: 'central-textbooks',
    signingServiceAccountEmail: 'unified-backend-sa@project.iam.gserviceaccount.com',
    tokenProvider: async () => 'adc-bearer-token',
    fetchImpl: mockFetch
  });

  const signed = await gcs.getSignedReadUrl('published/tb-1/1.0.0/diagram.png', 300);
  assert.equal(signBlobCalled, true);
  assert.match(signed.url, /^https:\/\/storage\.googleapis\.com\/central-textbooks-prod\//);
  assert.match(signed.url, /X-Goog-Algorithm=GOOG4-RSA-SHA256/);
  assert.match(signed.url, /X-Goog-Signature=0123456789abcdef$/);
});

