import type {
  MarkingRubricStep,
  QuestionOptionItem,
  SchoolAssessmentQuestionType,
  TextbookGroundingReference
} from '../../packages/shared-types/src/assessmentGeneration';
import type {
  CandidateGeneratedQuestion,
  TextbookGroundingPackage,
  ValidatedQuestionCandidate
} from './assessmentTypes';
import { buildQuestionFingerprint } from './uniquenessEngine';
import {
  ALL_CANONICAL_QUESTION_TYPES,
  normalizeBloomCognitiveLevel
} from './examinationEcosystemContract';

export interface QuestionValidationOutcome {
  valid: boolean;
  errors: string[];
  warnings?: string[];
  validated?: ValidatedQuestionCandidate;
}

const VALID_QUESTION_TYPES = new Set<SchoolAssessmentQuestionType>(ALL_CANONICAL_QUESTION_TYPES);

const FORBIDDEN_PAST_QUESTION_CLAIM_REGEX =
  /\b(verified past question|official (?:waec|neco|jamb|bece)\s+\d{4}\s+past question|copied from (?:waec|neco|jamb|bece))\b/i;

const TRIVIAL_DISTRACTOR_REGEX = /^(?:none|n\/a|nil|nothing|idk|not applicable|dummy|placeholder|option\s*[a-e])$/i;
const PLACEHOLDER_STEM_REGEX = /\b(?:lorem ipsum|tbd|todo|insert question here|\?\?\?)\b/i;

/**
 * Safe recursive-descent arithmetic expression evaluator (NO eval / NO Function).
 * Supports +, -, *, /, ^, parentheses, unary minus, and numeric literals.
 */
export function evaluateSafeArithmeticExpression(expr: string): number | null {
  const cleaned = expr.replace(/×/g, '*').replace(/÷/g, '/').replace(/\s+/g, '');
  if (!cleaned || cleaned.length > 120 || !/^[0-9+\-*/^().]+$/.test(cleaned)) {
    return null;
  }

  let pos = 0;

  const parseExpression = (): number => {
    let left = parseTerm();
    while (pos < cleaned.length && (cleaned[pos] === '+' || cleaned[pos] === '-')) {
      const op = cleaned[pos++];
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  const parseTerm = (): number => {
    let left = parsePower();
    while (pos < cleaned.length && (cleaned[pos] === '*' || cleaned[pos] === '/')) {
      const op = cleaned[pos++];
      const right = parsePower();
      if (op === '/' && Math.abs(right) < 1e-12) {
        throw new Error('Division by zero');
      }
      left = op === '*' ? left * right : left / right;
    }
    return left;
  };

  const parsePower = (): number => {
    const base = parseUnary();
    if (pos < cleaned.length && cleaned[pos] === '^') {
      pos += 1;
      const exp = parsePower();
      return Math.pow(base, exp);
    }
    return base;
  };

  const parseUnary = (): number => {
    if (cleaned[pos] === '+') {
      pos += 1;
      return parseUnary();
    }
    if (cleaned[pos] === '-') {
      pos += 1;
      return -parseUnary();
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    if (cleaned[pos] === '(') {
      pos += 1;
      const value = parseExpression();
      if (cleaned[pos] !== ')') {
        throw new Error('Unmatched parenthesis');
      }
      pos += 1;
      return value;
    }
    const start = pos;
    let dotCount = 0;
    while (pos < cleaned.length && (/[0-9]/.test(cleaned[pos]) || cleaned[pos] === '.')) {
      if (cleaned[pos] === '.') dotCount += 1;
      if (dotCount > 1) throw new Error('Invalid decimal literal');
      pos += 1;
    }
    if (start === pos) {
      throw new Error('Unexpected token');
    }
    return Number(cleaned.slice(start, pos));
  };

  try {
    const result = parseExpression();
    if (pos !== cleaned.length || !Number.isFinite(result)) return null;
    return result;
  } catch {
    return null;
  }
}

function extractNumericValue(raw: string): number | null {
  const match = raw.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const num = Number(match[0]);
  return Number.isFinite(num) ? num : null;
}

/**
 * Validates every AI-generated question candidate against:
 *   1. Textbook & learning-objective traceability (rejects hallucinated chapter/section/objective IDs).
 *   2. Objective MCQ integrity (4-5 distinct options, valid single answer key matching an option).
 *   3. Mathematical calculation verification (when verificationExpression is provided).
 *   4. Theory / essay / practical / short-answer marking rubric sum & clarity.
 *   5. Anti-fabrication guard (never claims to be a verified historical past exam paper).
 */
export function validateGeneratedQuestionCandidate(
  candidate: CandidateGeneratedQuestion,
  grounding: TextbookGroundingPackage,
  externalEmbedding?: { vector: number[]; model: string } | null
): QuestionValidationOutcome {
  const errors: string[] = [];
  const warnings: string[] = [];

  const stem = String(candidate.stem || '').trim();
  if (stem.length < 12) {
    errors.push('Question stem is too short or empty (minimum 12 characters).');
  }
  if (PLACEHOLDER_STEM_REGEX.test(stem)) {
    errors.push('Question stem contains placeholder or ambiguous draft text.');
  }
  if (FORBIDDEN_PAST_QUESTION_CLAIM_REGEX.test(stem)) {
    errors.push('AI-generated question must never claim to be a verified historical past examination question.');
  }

  if (!VALID_QUESTION_TYPES.has(candidate.questionType)) {
    errors.push(`Unsupported questionType "${String(candidate.questionType)}".`);
  }

  const marks = Number(candidate.marks);
  if (!Number.isInteger(marks) || marks < 1 || marks > 100) {
    errors.push(`Question marks must be a positive integer (received ${String(candidate.marks)}).`);
  }

  const difficulty = candidate.difficulty;
  if (difficulty !== 'Easy' && difficulty !== 'Medium' && difficulty !== 'Hard') {
    errors.push(`Invalid difficulty "${String(difficulty)}". Expected Easy, Medium, or Hard.`);
  }

  const normalizedBloom = normalizeBloomCognitiveLevel(candidate.cognitiveDemand);
  if (!normalizedBloom) {
    warnings.push(
      `Non-standard cognitiveDemand "${String(candidate.cognitiveDemand || '')}"; human reviewer should verify Bloom taxonomy alignment.`
    );
  }

  // 1. Strict textbook chapter, section, topic, and learning objective traceability
  const chapter = grounding.chapters.find(c => c.chapterId === candidate.chapterId);
  if (!chapter) {
    errors.push(
      `Hallucinated or unapproved chapterId "${String(candidate.chapterId)}" not present in retrieved textbook "${grounding.textbookId}".`
    );
  }
  const section = chapter?.sections.find(s => s.sectionId === candidate.sectionId);
  if (chapter && !section) {
    errors.push(
      `Hallucinated or unapproved sectionId "${String(candidate.sectionId)}" not present in chapter "${chapter.chapterId}".`
    );
  }

  const allowedObjectiveIds = new Set(grounding.learningObjectives.map(o => o.id));
  const candidateObjectives = Array.isArray(candidate.learningObjectiveIds)
    ? candidate.learningObjectiveIds.map(id => String(id).trim()).filter(Boolean)
    : [];
  const validObjectives = candidateObjectives.filter(id => allowedObjectiveIds.has(id));
  if (candidateObjectives.length === 0 || validObjectives.length !== candidateObjectives.length) {
    errors.push(
      `All learningObjectiveIds must reference retrieved approved objectives (invalid: ${candidateObjectives.filter(id => !allowedObjectiveIds.has(id)).join(', ') || 'none provided'}).`
    );
  }

  const allowedTopicIds = new Set(grounding.topics.map(t => t.id));
  const topicId = String(candidate.topicId || '').trim();
  if (!topicId || !allowedTopicIds.has(topicId)) {
    errors.push(
      `Topic reference "${topicId}" does not match any retrieved curriculum topic (${Array.from(allowedTopicIds).join(', ')}).`
    );
  }

  // 2. Question-type specific validation
  let normalizedOptions: QuestionOptionItem[] | null = null;
  let normalizedCorrectAnswer = String(candidate.correctAnswer || '').trim();
  let normalizedRubric: MarkingRubricStep[] | null = null;
  const explanation = String(candidate.explanation || '').trim();

  if (explanation.length < 8) {
    errors.push('Question must include a clear textbook-grounded explanation or model answer.');
  }

  if (candidate.questionType === 'objective' || String(candidate.questionType) === 'mcq') {
    if (!Array.isArray(candidate.options) || candidate.options.length < 4 || candidate.options.length > 5) {
      errors.push('Objective/MCQ multiple-choice questions must provide 4 or 5 options.');
    } else {
      const seenKeys = new Set<string>();
      const seenTexts = new Set<string>();
      normalizedOptions = [];
      for (const opt of candidate.options) {
        const key = String(opt?.key || '').trim().toUpperCase();
        const text = String(opt?.text || '').trim();
        if (!/^[A-E]$/.test(key)) {
          errors.push(`Invalid option key "${key}"; expected A-E.`);
        }
        if (!text) {
          errors.push(`Option ${key || '?'} has empty text.`);
        } else if (TRIVIAL_DISTRACTOR_REGEX.test(text)) {
          errors.push(`Option ${key || '?'} contains a trivial or placeholder distractor ("${text}").`);
        }
        if (seenKeys.has(key)) {
          errors.push(`Duplicate option key "${key}".`);
        }
        const normText = text.toLowerCase().replace(/\s+/g, ' ');
        if (seenTexts.has(normText)) {
          errors.push(`Duplicate option text detected for option "${key}".`);
        }
        seenKeys.add(key);
        seenTexts.add(normText);
        normalizedOptions.push({ key, text });
      }

      // Match correctAnswer to option key or exact option text
      const upperAnswer = normalizedCorrectAnswer.toUpperCase();
      if (seenKeys.has(upperAnswer)) {
        normalizedCorrectAnswer = upperAnswer;
      } else {
        const matchedOpt = normalizedOptions.find(
          o => o.text.toLowerCase() === normalizedCorrectAnswer.toLowerCase()
        );
        if (matchedOpt) {
          normalizedCorrectAnswer = matchedOpt.key;
        } else {
          errors.push(
            `Objective correctAnswer "${normalizedCorrectAnswer}" does not match any provided option key (${Array.from(seenKeys).join(', ')}).`
          );
        }
      }

      // Check for extreme length imbalance indicating obvious giveaway answer
      const lengths = normalizedOptions.map(o => o.text.length).filter(l => l > 0);
      if (lengths.length >= 4) {
        const minLen = Math.min(...lengths);
        const maxLen = Math.max(...lengths);
        if (maxLen >= 120 && maxLen > minLen * 8) {
          warnings.push('Objective options show extreme length imbalance; review distractors for plausibility.');
        }
      }
    }
  } else if (candidate.questionType === 'true_false') {
    const lowerAns = normalizedCorrectAnswer.toLowerCase();
    if (lowerAns === 'true' || lowerAns === 't' || lowerAns === 'a') {
      normalizedCorrectAnswer = 'True';
    } else if (lowerAns === 'false' || lowerAns === 'f' || lowerAns === 'b') {
      normalizedCorrectAnswer = 'False';
    } else {
      errors.push(
        `True/False question correctAnswer must be "True" or "False" (received "${normalizedCorrectAnswer}").`
      );
    }
    normalizedOptions = [
      { key: 'A', text: 'True' },
      { key: 'B', text: 'False' }
    ];
  } else if (candidate.questionType === 'fill_in_the_gap') {
    if (!normalizedCorrectAnswer) {
      errors.push('Fill-in-the-gap questions must provide a non-empty exact expected answer.');
    }
    if (!/_{2,}|\[\s*blank\s*\]|\(\s*\.{2,}\s*\)/i.test(stem)) {
      warnings.push('Fill-in-the-gap stem does not contain a visible blank marker (e.g., "____"); verify phrasing.');
    }
    if (Array.isArray(candidate.markingRubric) && candidate.markingRubric.length > 0) {
      normalizedRubric = candidate.markingRubric.map(step => ({
        stepDescription: String(step?.stepDescription || '').trim() || `Exact response: ${normalizedCorrectAnswer}`,
        marksAwarded: Number(step?.marksAwarded) || marks,
        ...(Array.isArray(step?.keywords) ? { keywords: step.keywords.map(k => String(k).trim()).filter(Boolean) } : {})
      }));
    } else {
      normalizedRubric = [
        {
          stepDescription: `Exact or equivalent textbook term: ${normalizedCorrectAnswer}`,
          marksAwarded: marks,
          keywords: [normalizedCorrectAnswer]
        }
      ];
    }
  } else {
    if (!normalizedCorrectAnswer) {
      errors.push('Non-objective questions must provide a non-empty correctAnswer / model answer summary.');
    }

    // Require structured marking rubric for structured, theory, essay, calculation, practical, diagram, application, short_answer
    if (!Array.isArray(candidate.markingRubric) || candidate.markingRubric.length === 0) {
      errors.push(`Question type "${candidate.questionType}" requires a non-empty step-by-step markingRubric.`);
    } else {
      normalizedRubric = [];
      let rubricSum = 0;
      for (const step of candidate.markingRubric) {
        const desc = String(step?.stepDescription || '').trim();
        const stepMarks = Number(step?.marksAwarded);
        if (desc.length < 4) {
          errors.push('Each marking rubric step must include a meaningful stepDescription.');
        }
        if (!Number.isFinite(stepMarks) || stepMarks <= 0) {
          errors.push(`Each marking rubric step must award positive marks (received ${String(step?.marksAwarded)}).`);
        } else {
          rubricSum += stepMarks;
        }
        normalizedRubric.push({
          stepDescription: desc,
          marksAwarded: stepMarks,
          ...(Array.isArray(step?.keywords) ? { keywords: step.keywords.map(k => String(k).trim()).filter(Boolean) } : {})
        });
      }
      if (Math.abs(rubricSum - marks) > 0.01) {
        errors.push(
          `Marking rubric step marks sum (${rubricSum}) does not equal question total marks (${marks}).`
        );
      }
    }
  }

  // 3. Deterministic math verification when verificationExpression is supplied
  if (candidate.verificationExpression && String(candidate.verificationExpression).trim()) {
    const computed = evaluateSafeArithmeticExpression(String(candidate.verificationExpression));
    if (computed === null) {
      errors.push(
        `Invalid verificationExpression "${candidate.verificationExpression}" for mathematical validation.`
      );
    } else {
      let answerNum: number | null =
        typeof candidate.expectedNumericAnswer === 'number' && Number.isFinite(candidate.expectedNumericAnswer)
          ? candidate.expectedNumericAnswer
          : null;

      if (answerNum === null) {
        if (candidate.questionType === 'objective' && normalizedOptions) {
          const correctOpt = normalizedOptions.find(o => o.key === normalizedCorrectAnswer);
          answerNum = correctOpt ? extractNumericValue(correctOpt.text) : null;
        } else {
          answerNum = extractNumericValue(normalizedCorrectAnswer);
        }
      }

      if (answerNum !== null && Math.abs(computed - answerNum) > 0.02) {
        errors.push(
          `Mathematical consistency check failed: expression "${candidate.verificationExpression}" evaluates to ${computed}, but answer indicates ${answerNum}.`
        );
      }
    }
  }

  if (errors.length > 0 || !chapter || !section) {
    return { valid: false, errors, warnings };
  }

  const groundingRef: TextbookGroundingReference = {
    textbookId: grounding.textbookId,
    textbookTitle: grounding.textbookTitle,
    textbookVersion: grounding.textbookVersion,
    curriculumVersionId: grounding.curriculumVersionId,
    chapterId: chapter.chapterId,
    chapterTitle: chapter.title,
    sectionId: section.sectionId,
    sectionTitle: section.title,
    topicId,
    learningObjectiveIds: validObjectives
  };

  const fingerprint = buildQuestionFingerprint({
    stem,
    options: normalizedOptions,
    topicId,
    externalEmbedding
  });

  return {
    valid: true,
    errors: [],
    warnings,
    validated: {
      ...candidate,
      stem,
      marks,
      topicId,
      chapterId: chapter.chapterId,
      sectionId: section.sectionId,
      learningObjectiveIds: validObjectives,
      cognitiveDemand: normalizedBloom || String(candidate.cognitiveDemand || 'Understanding').trim(),
      explanation,
      groundingRef,
      normalizedOptions,
      normalizedCorrectAnswer,
      normalizedRubric,
      fingerprint,
      requiresHumanAcademicReview: true,
      academicValidationWarnings: warnings
    }
  };
}
