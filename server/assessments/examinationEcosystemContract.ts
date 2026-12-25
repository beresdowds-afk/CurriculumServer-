import type { Request } from 'express';
import type {
  ExamCompositionDeficiency,
  ExamCompositionValidationResult,
  GradingBandDto,
  SchoolAssessmentQuestionType
} from '../../packages/shared-types/src/assessmentGeneration';
import {
  evaluateQuestionsEligibilityForExam,
  type QuestionEligibilityCandidate
} from '../questionBank/questionEligibility';

/**
 * Authoritative Examination Ecosystem Ownership & Integration Contract.
 *
 * Establishes one coherent production architecture across the three existing
 * subsystems without creating a competing third engine:
 *   1. `server/questionBank/` — School-owned question bank repository, curated
 *      seed datasets, CSV/XLSX/JSON bulk import, question versioning, review
 *      lifecycle, and blueprint storage.
 *   2. `server/assessments/` — Textbook-grounded Gemini AI generation, academic
 *      & schema validation, cross-school privacy-preserving uniqueness, durable
 *      checkpointed jobs, exam composition validation, review/approval,
 *      immutable published snapshots, printable papers, and confidential
 *      marking schemes.
 *   3. `server/cbt/` — Snapshot-bound CBT exam scheduling, dual-control release,
 *      server-timed candidate sessions, autosave, lockdown incident telemetry,
 *      invigilator live controls, deterministic objective + manual rubric
 *      marking, moderation, separation-of-duties results approval, controlled
 *      results publication, student-only result retrieval, and appeals.
 */

export const ALL_CANONICAL_QUESTION_TYPES: readonly SchoolAssessmentQuestionType[] = [
  'objective',
  'true_false',
  'fill_in_the_gap',
  'short_answer',
  'structured',
  'theory',
  'essay',
  'calculation',
  'practical',
  'diagram',
  'application'
] as const;

export const CANONICAL_QUESTION_TYPE_SET = new Set<string>(ALL_CANONICAL_QUESTION_TYPES);

export const CANONICAL_BLOOM_LEVELS: readonly string[] = [
  'Remembering',
  'Understanding',
  'Applying',
  'Analyzing',
  'Evaluating',
  'Creating',
  // Nigerian curriculum aliases retained for compatibility
  'Knowledge',
  'Comprehension',
  'Application',
  'Analysis',
  'Synthesis',
  'Evaluation'
] as const;

export const CANONICAL_BLOOM_LEVEL_MAP = new Map<string, string>(
  CANONICAL_BLOOM_LEVELS.map(level => [level.toLowerCase(), level])
);

export const DEFAULT_NIGERIAN_GRADING_SCALE: readonly GradingBandDto[] = [
  { grade: 'A1', minPercentage: 75, maxPercentage: 100, remark: 'Excellent', passed: true },
  { grade: 'B2', minPercentage: 70, maxPercentage: 74.99, remark: 'Very Good', passed: true },
  { grade: 'B3', minPercentage: 65, maxPercentage: 69.99, remark: 'Good', passed: true },
  { grade: 'C4', minPercentage: 60, maxPercentage: 64.99, remark: 'Credit', passed: true },
  { grade: 'C5', minPercentage: 55, maxPercentage: 59.99, remark: 'Credit', passed: true },
  { grade: 'C6', minPercentage: 50, maxPercentage: 54.99, remark: 'Credit', passed: true },
  { grade: 'D7', minPercentage: 45, maxPercentage: 49.99, remark: 'Pass', passed: false },
  { grade: 'E8', minPercentage: 40, maxPercentage: 44.99, remark: 'Pass', passed: false },
  { grade: 'F9', minPercentage: 0, maxPercentage: 39.99, remark: 'Fail', passed: false }
];

export const HIGH_STAKES_ASSESSMENT_CATEGORIES = new Set<string>([
  'mid_term_exam',
  'end_of_term_exam',
  'mock_exam',
  'exam'
]);

export function normalizeBloomCognitiveLevel(raw: string | null | undefined): string | null {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (!cleaned) return null;
  return CANONICAL_BLOOM_LEVEL_MAP.get(cleaned) ?? null;
}

export function isAutoGradableQuestionType(questionType: string): boolean {
  const t = String(questionType || '').trim().toLowerCase();
  return t === 'objective' || t === 'true_false' || t === 'fill_in_the_gap';
}

export function normalizeAnswerForAutoGrading(value: string | null | undefined, questionType: string): string {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (questionType === 'true_false') {
    if (raw === 't' || raw === 'true' || raw === 'yes' || raw === '1') return 'true';
    if (raw === 'f' || raw === 'false' || raw === 'no' || raw === '0') return 'false';
  }
  return raw.replace(/\s+/g, ' ');
}

export function computeDeterministicGrade(params: {
  totalScore: number;
  maxScore: number;
  passMarkPercentage?: number;
  gradingScale?: readonly GradingBandDto[];
}): {
  percentage: number;
  gradeLetter: string;
  remark: string;
  passed: boolean;
} {
  const safeMax = Number.isFinite(params.maxScore) && params.maxScore > 0 ? params.maxScore : 100;
  const clampedScore = Math.max(0, Math.min(safeMax, Number(params.totalScore || 0)));
  const percentage = Number(((clampedScore / safeMax) * 100).toFixed(2));
  const scale =
    Array.isArray(params.gradingScale) && params.gradingScale.length > 0
      ? params.gradingScale
      : DEFAULT_NIGERIAN_GRADING_SCALE;
  const passThreshold =
    typeof params.passMarkPercentage === 'number' && Number.isFinite(params.passMarkPercentage)
      ? params.passMarkPercentage
      : 50;

  const sortedScale = [...scale].sort((a, b) => b.minPercentage - a.minPercentage);
  const matched =
    sortedScale.find(band => percentage >= band.minPercentage) ||
    sortedScale[sortedScale.length - 1] || {
      grade: 'F9',
      minPercentage: 0,
      maxPercentage: 39.99,
      remark: 'Fail',
      passed: false
    };

  return {
    percentage,
    gradeLetter: matched.grade,
    remark: matched.remark,
    passed: percentage >= passThreshold
  };
}

export function assertSeparationOfDuties(params: {
  creatorUserId: string | null | undefined;
  approverUserId: string | null | undefined;
  enforce: boolean;
  actionDescription: string;
}): { allowed: boolean; reason?: string } {
  if (!params.enforce) return { allowed: true };
  const creator = String(params.creatorUserId || '').trim().toLowerCase();
  const approver = String(params.approverUserId || '').trim().toLowerCase();
  if (creator && approver && creator === approver) {
    return {
      allowed: false,
      reason: `Separation of duties violation: the same user (${params.approverUserId}) cannot both author/mark and approve ${params.actionDescription}.`
    };
  }
  return { allowed: true };
}

export interface TenantTamperingCheckResult {
  valid: boolean;
  message?: string;
}

/**
 * Rejects any client-supplied tenantId, schoolId, or applicationInstanceId in
 * request body, query, or headers that disagrees with the server-verified
 * tenant context and bound application instance.
 */
export function checkNoExaminationTenantTampering(
  req: Request,
  verified: {
    tenantId: string;
    applicationInstanceId: string;
    schoolId?: string;
  }
): TenantTamperingCheckResult {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const query = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>;

  const suppliedTenantIds = [
    body.tenantId,
    body.tenant_id,
    query.tenantId,
    query.tenant_id,
    req.headers['x-tenant-id']
  ]
    .map(v => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);

  for (const supplied of suppliedTenantIds) {
    if (supplied.toLowerCase() !== verified.tenantId.toLowerCase()) {
      return {
        valid: false,
        message: 'Cross-tenant request rejected: supplied tenant identifier does not match verified session tenant.'
      };
    }
  }

  const suppliedInstanceIds = [
    body.applicationInstanceId,
    body.application_instance_id,
    query.applicationInstanceId,
    query.application_instance_id
  ]
    .map(v => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);

  for (const supplied of suppliedInstanceIds) {
    if (supplied.toLowerCase() !== verified.applicationInstanceId.toLowerCase()) {
      return {
        valid: false,
        message: 'Cross-instance request rejected: supplied applicationInstanceId does not match bound school instance.'
      };
    }
  }

  if (verified.schoolId) {
    const suppliedSchoolIds = [body.schoolId, body.school_id, query.schoolId, query.school_id]
      .map(v => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);

    for (const supplied of suppliedSchoolIds) {
      if (supplied.toLowerCase() !== verified.schoolId.toLowerCase()) {
        return {
          valid: false,
          message: 'Cross-school request rejected: supplied schoolId does not belong to the verified school instance.'
        };
      }
    }
  }

  return { valid: true };
}

export interface ExamCompositionQuestionCandidate extends QuestionEligibilityCandidate {
  learningObjectiveIds?: string[];
  difficulty?: string;
  cognitiveDemand?: string;
  version?: number;
}

export interface ExamCompositionValidationInput {
  tenantId: string;
  applicationInstanceId: string;
  subjectReferenceId: string;
  classGradeName: string;
  term: string;
  academicSession: string;
  title: string;
  durationMinutes: number;
  expectedTotalMarks: number;
  passMark?: number | null;
  expectedQuestionCount?: number;
  requiredTopicIds?: string[];
  requiredLearningObjectiveIds?: string[];
  requiredQuestionTypeCounts?: Record<string, number>;
  requiredDifficultyCounts?: Record<string, number>;
  requiredCognitiveLevels?: Record<string, number>;
  allowAiPracticeQuestions?: boolean;
  allowVerifiedPastQuestions?: boolean;
  selectedQuestionIds: string[];
  loadedQuestions: ExamCompositionQuestionCandidate[];
}

/**
 * Comprehensive 11-point Examination Composition Validator.
 * Verifies every requirement before approval/publication and returns exact
 * structured deficiencies — NEVER silently lowering requirements.
 */
export function validateExamComposition(
  input: ExamCompositionValidationInput
): ExamCompositionValidationResult {
  const deficiencies: ExamCompositionDeficiency[] = [];

  // 1. Metadata completeness
  if (!String(input.title || '').trim()) {
    deficiencies.push({ code: 'MISSING_METADATA', field: 'title', message: 'Examination title is required.' });
  }
  if (!String(input.subjectReferenceId || '').trim()) {
    deficiencies.push({ code: 'MISSING_METADATA', field: 'subjectReferenceId', message: 'Examination subject is required.' });
  }
  if (!String(input.classGradeName || '').trim()) {
    deficiencies.push({ code: 'MISSING_METADATA', field: 'classGradeName', message: 'Examination class/grade is required.' });
  }
  if (!String(input.term || '').trim() || !String(input.academicSession || '').trim()) {
    deficiencies.push({
      code: 'MISSING_METADATA',
      field: 'academicSession',
      message: 'Examination term and academic session are required.'
    });
  }

  // 2. Duration validity
  if (!Number.isFinite(input.durationMinutes) || input.durationMinutes < 5 || input.durationMinutes > 360) {
    deficiencies.push({
      code: 'INVALID_DURATION',
      field: 'durationMinutes',
      message: `Examination duration must be between 5 and 360 minutes (got ${input.durationMinutes}).`,
      expected: '5..360',
      actual: input.durationMinutes
    });
  }

  // 3. Pass mark validity
  if (
    input.passMark !== undefined &&
    input.passMark !== null &&
    (!Number.isFinite(input.passMark) || input.passMark < 0 || input.passMark > input.expectedTotalMarks)
  ) {
    deficiencies.push({
      code: 'INVALID_PASS_MARK',
      field: 'passMark',
      message: `Pass mark (${input.passMark}) must be between 0 and total marks (${input.expectedTotalMarks}).`,
      expected: `0..${input.expectedTotalMarks}`,
      actual: input.passMark
    });
  }

  // 4. Duplicate question ID check
  const seenIds = new Set<string>();
  const duplicateIds: string[] = [];
  for (const id of input.selectedQuestionIds) {
    if (seenIds.has(id)) duplicateIds.push(id);
    seenIds.add(id);
  }
  if (duplicateIds.length > 0) {
    deficiencies.push({
      code: 'DUPLICATE_QUESTIONS',
      field: 'selectedQuestionIds',
      message: `Examination contains ${duplicateIds.length} duplicate question reference(s): ${duplicateIds.join(', ')}.`,
      actual: duplicateIds
    });
  }

  if (input.selectedQuestionIds.length === 0) {
    deficiencies.push({
      code: 'NO_QUESTIONS_SELECTED',
      field: 'selectedQuestionIds',
      message: 'Examination must include at least one approved question.'
    });
  }

  // 5. Question eligibility, approval, non-archived, non-withdrawn, school-owned, subject/class match
  const uniqueIds = Array.from(seenIds);
  const eligibility = evaluateQuestionsEligibilityForExam(uniqueIds, input.loadedQuestions, {
    tenantId: input.tenantId,
    applicationInstanceId: input.applicationInstanceId,
    subjectReferenceId: input.subjectReferenceId,
    classGradeName: input.classGradeName,
    allowAiPracticeQuestions: input.allowAiPracticeQuestions,
    allowVerifiedPastQuestions: input.allowVerifiedPastQuestions
  });
  if (!eligibility.eligible) {
    for (const item of eligibility.ineligibleQuestions) {
      deficiencies.push({
        code: item.reasonCode,
        field: 'selectedQuestionIds',
        message: `Question ${item.questionId}: ${item.message}`,
        actual: item.reviewStatus || item.questionId
      });
    }
  }

  const byId = new Map(input.loadedQuestions.map(q => [q.id, q]));
  const selected = uniqueIds
    .map(id => byId.get(id))
    .filter((q): q is ExamCompositionQuestionCandidate => Boolean(q));

  // 6. Exact question count match
  if (
    typeof input.expectedQuestionCount === 'number' &&
    input.expectedQuestionCount > 0 &&
    selected.length !== input.expectedQuestionCount
  ) {
    deficiencies.push({
      code: 'QUESTION_COUNT_MISMATCH',
      field: 'selectedQuestionIds',
      message: `Blueprint requires exactly ${input.expectedQuestionCount} question(s), but ${selected.length} were selected.`,
      expected: input.expectedQuestionCount,
      actual: selected.length
    });
  }

  // 7. Exact marks sum match
  const actualTotalMarks = selected.reduce((sum, q) => sum + Number(q.marks || 0), 0);
  if (
    Number.isFinite(input.expectedTotalMarks) &&
    input.expectedTotalMarks > 0 &&
    actualTotalMarks !== input.expectedTotalMarks
  ) {
    deficiencies.push({
      code: 'TOTAL_MARKS_MISMATCH',
      field: 'totalMarks',
      message: `Sum of selected question marks (${actualTotalMarks}) does not equal configured examination totalMarks (${input.expectedTotalMarks}).`,
      expected: input.expectedTotalMarks,
      actual: actualTotalMarks
    });
  }

  // 8. Required question type distribution
  if (input.requiredQuestionTypeCounts) {
    const actualByType = new Map<string, number>();
    for (const q of selected) {
      const key = String(q.questionType || '').trim().toLowerCase();
      actualByType.set(key, (actualByType.get(key) || 0) + 1);
    }
    for (const [typeKey, expectedCount] of Object.entries(input.requiredQuestionTypeCounts)) {
      if (!expectedCount || expectedCount <= 0) continue;
      const normType = typeKey.trim().toLowerCase();
      const actualCount = actualByType.get(normType) || 0;
      if (actualCount < expectedCount) {
        deficiencies.push({
          code: 'QUESTION_TYPE_SHORTFALL',
          field: `questionFormatsCount.${normType}`,
          message: `Blueprint requires ${expectedCount} "${normType}" question(s), but only ${actualCount} eligible item(s) are included.`,
          expected: expectedCount,
          actual: actualCount
        });
      }
    }
  }

  // 9. Required topics covered
  if (Array.isArray(input.requiredTopicIds) && input.requiredTopicIds.length > 0) {
    const coveredTopics = new Set(
      selected.map(q => String(q.topicReferenceId || '').trim().toLowerCase()).filter(Boolean)
    );
    const missingTopics = input.requiredTopicIds.filter(t => !coveredTopics.has(t.trim().toLowerCase()));
    if (missingTopics.length > 0) {
      deficiencies.push({
        code: 'MISSING_REQUIRED_TOPICS',
        field: 'requiredTopicIds',
        message: `Required blueprint topic(s) not covered: ${missingTopics.join(', ')}.`,
        expected: input.requiredTopicIds,
        actual: Array.from(coveredTopics)
      });
    }
  }

  // 10. Required learning objectives covered
  if (Array.isArray(input.requiredLearningObjectiveIds) && input.requiredLearningObjectiveIds.length > 0) {
    const coveredObjectives = new Set(
      selected.flatMap(q => (q.learningObjectiveIds || []).map(id => String(id).trim().toLowerCase())).filter(Boolean)
    );
    const missingObjectives = input.requiredLearningObjectiveIds.filter(
      lo => !coveredObjectives.has(lo.trim().toLowerCase())
    );
    if (missingObjectives.length > 0) {
      deficiencies.push({
        code: 'MISSING_REQUIRED_LEARNING_OBJECTIVES',
        field: 'requiredLearningObjectiveIds',
        message: `Required learning objective(s) not covered: ${missingObjectives.join(', ')}.`,
        expected: input.requiredLearningObjectiveIds,
        actual: Array.from(coveredObjectives)
      });
    }
  }

  // 11. Difficulty & cognitive-level distribution
  if (input.requiredDifficultyCounts) {
    const actualDiff = new Map<string, number>();
    for (const q of selected) {
      const k = String(q.difficulty || '').trim().toLowerCase();
      actualDiff.set(k, (actualDiff.get(k) || 0) + 1);
    }
    for (const [diffKey, expectedCount] of Object.entries(input.requiredDifficultyCounts)) {
      if (!expectedCount || expectedCount <= 0) continue;
      const norm = diffKey.trim().toLowerCase();
      const actualCount = actualDiff.get(norm) || 0;
      if (actualCount < expectedCount) {
        deficiencies.push({
          code: 'DIFFICULTY_DISTRIBUTION_SHORTFALL',
          field: `difficultyMix.${norm}`,
          message: `Blueprint requires at least ${expectedCount} "${diffKey}" question(s), but only ${actualCount} are included.`,
          expected: expectedCount,
          actual: actualCount
        });
      }
    }
  }

  if (input.requiredCognitiveLevels) {
    const actualCog = new Map<string, number>();
    for (const q of selected) {
      const k = String(q.cognitiveDemand || '').trim().toLowerCase();
      actualCog.set(k, (actualCog.get(k) || 0) + 1);
    }
    for (const [cogKey, expectedCount] of Object.entries(input.requiredCognitiveLevels)) {
      if (!expectedCount || expectedCount <= 0) continue;
      const norm = cogKey.trim().toLowerCase();
      const actualCount = actualCog.get(norm) || 0;
      if (actualCount < expectedCount) {
        deficiencies.push({
          code: 'COGNITIVE_LEVEL_SHORTFALL',
          field: `cognitiveLevelDistribution.${norm}`,
          message: `Blueprint requires at least ${expectedCount} "${cogKey}" cognitive-level question(s), but only ${actualCount} are included.`,
          expected: expectedCount,
          actual: actualCount
        });
      }
    }
  }

  return {
    valid: deficiencies.length === 0,
    totalQuestions: selected.length,
    actualTotalMarks,
    expectedTotalMarks: input.expectedTotalMarks,
    deficiencies
  };
}
