import type { AiTaskType } from '../../packages/shared-types/src/aiGatewayContracts';
import type {
  LanguageCode,
  LanguageMetadataContext,
  MultilingualValidationCheckResult
} from '../../packages/shared-types/src/multilingualCurriculum';
import { centralLanguageRegistry } from '../curriculum/languageCapabilityRegistry';
import { AiGatewayError } from './types';

function parseStrictJson(rawText: string, taskType: AiTaskType): unknown {
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new AiGatewayError(
      'INVALID_AI_RESPONSE',
      `AI provider returned invalid JSON for task '${taskType}'.`,
      502,
      { taskType }
    );
  }
}

function assertObject(val: unknown, taskType: AiTaskType): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new AiGatewayError(
      'INVALID_AI_RESPONSE',
      `Expected JSON object from AI provider for task '${taskType}'.`,
      502,
      { taskType }
    );
  }
  return val as Record<string, unknown>;
}

function assertNonEmptyString(val: unknown, field: string, taskType: AiTaskType): string {
  if (typeof val !== 'string' || !val.trim()) {
    throw new AiGatewayError(
      'INVALID_AI_RESPONSE',
      `AI response for '${taskType}' is missing required text field '${field}'.`,
      502,
      { taskType, field }
    );
  }
  return val.trim();
}

function assertNonEmptyArray(val: unknown, field: string, taskType: AiTaskType): unknown[] {
  if (!Array.isArray(val) || val.length === 0) {
    throw new AiGatewayError(
      'INVALID_AI_RESPONSE',
      `AI response for '${taskType}' must contain a non-empty '${field}' array.`,
      502,
      { taskType, field }
    );
  }
  return val;
}

/**
 * Validates and normalizes Gemini outputs per task type before returning to calling applications.
 * Prevents malformed or incomplete LLM payloads from entering persistence or client state.
 */
export function validateAiResponse(taskType: AiTaskType, rawText: string): unknown {
  if (taskType === 'curriculum_tutor') {
    const answer = rawText.trim();
    if (!answer) {
      throw new AiGatewayError('INVALID_AI_RESPONSE', 'Curriculum advisor returned an empty response.', 502);
    }
    return { answer, response: answer };
  }

  const parsed = parseStrictJson(rawText, taskType);

  switch (taskType) {
    case 'lesson_note': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.subject, 'subject', taskType);
      assertNonEmptyString(obj.topic, 'topic', taskType);
      assertNonEmptyArray(obj.behavioralObjectives, 'behavioralObjectives', taskType);
      assertNonEmptyArray(obj.presentationSteps, 'presentationSteps', taskType);
      return obj;
    }

    case 'scheme_of_work': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.subject, 'subject', taskType);
      assertNonEmptyArray(obj.weeks, 'weeks', taskType);
      return obj;
    }

    case 'adaptive_remedial': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.topicTitle, 'topicTitle', taskType);
      assertNonEmptyString(obj.weaknessIdentified, 'weaknessIdentified', taskType);
      assertNonEmptyArray(obj.remedialObjectives, 'remedialObjectives', taskType);
      assertNonEmptyArray(obj.scaffoldedPracticeExercises, 'scaffoldedPracticeExercises', taskType);
      return obj;
    }

    case 'textbook_outline': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.title, 'title', taskType);
      const chapters = assertNonEmptyArray(obj.chapters, 'chapters', taskType);
      for (let i = 0; i < chapters.length; i += 1) {
        const ch = assertObject(chapters[i], taskType);
        assertNonEmptyString(ch.title, `chapters[${i}].title`, taskType);
        if (ch.topicIds !== undefined && !Array.isArray(ch.topicIds)) {
          throw new AiGatewayError('INVALID_AI_RESPONSE', `chapters[${i}].topicIds must be an array for textbook_outline.`, 502);
        }
        if (ch.learningObjectiveIds !== undefined && !Array.isArray(ch.learningObjectiveIds)) {
          throw new AiGatewayError('INVALID_AI_RESPONSE', `chapters[${i}].learningObjectiveIds must be an array for textbook_outline.`, 502);
        }
      }
      return obj;
    }

    case 'textbook_chapter': {
      const obj = assertObject(parsed, taskType);
      const sections = assertNonEmptyArray(obj.sections, 'sections', taskType);
      for (let i = 0; i < sections.length; i += 1) {
        const sec = assertObject(sections[i], taskType);
        assertNonEmptyString(sec.title, `sections[${i}].title`, taskType);
        assertNonEmptyString(sec.contentMarkdown, `sections[${i}].contentMarkdown`, taskType);
        if (sec.topicIds !== undefined && !Array.isArray(sec.topicIds)) {
          throw new AiGatewayError('INVALID_AI_RESPONSE', `sections[${i}].topicIds must be an array for textbook_chapter.`, 502);
        }
        if (sec.learningObjectiveIds !== undefined && !Array.isArray(sec.learningObjectiveIds)) {
          throw new AiGatewayError('INVALID_AI_RESPONSE', `sections[${i}].learningObjectiveIds must be an array for textbook_chapter.`, 502);
        }
      }
      return obj;
    }

    case 'secure_exam': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.title, 'title', taskType);
      const sections = assertNonEmptyArray(obj.sections, 'sections', taskType);
      for (const s of sections) {
        const sec = assertObject(s, taskType);
        assertNonEmptyString(sec.sectionName, 'sections[].sectionName', taskType);
        assertNonEmptyArray(sec.questions, 'sections[].questions', taskType);
      }
      return obj;
    }

    case 'marking_scheme': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.title, 'title', taskType);
      assertNonEmptyArray(obj.items, 'items', taskType);
      return obj;
    }

    case 'taught_assessment': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.title, 'title', taskType);
      assertNonEmptyArray(obj.coveredTopicsList, 'coveredTopicsList', taskType);
      assertNonEmptyArray(obj.questions, 'questions', taskType);
      assertNonEmptyArray(obj.markingGuide, 'markingGuide', taskType);
      return obj;
    }

    case 'variable_questions': {
      const list = Array.isArray(parsed)
        ? parsed
        : (assertObject(parsed, taskType).variants || assertObject(parsed, taskType).variations);
      const arr = assertNonEmptyArray(list, 'variants', taskType);
      for (const item of arr) {
        const variant = assertObject(item, taskType);
        assertNonEmptyString(variant.questionText, 'variants[].questionText', taskType);
        assertNonEmptyString(variant.correctAnswer, 'variants[].correctAnswer', taskType);
      }
      return arr;
    }

    case 'exam_builder': {
      const obj = assertObject(parsed, taskType);
      const questions = assertNonEmptyArray(obj.questions, 'questions', taskType);
      for (const q of questions) {
        const item = assertObject(q, taskType);
        assertNonEmptyString(item.questionText, 'questions[].questionText', taskType);
        assertNonEmptyString(item.correctAnswer, 'questions[].correctAnswer', taskType);
      }
      return obj;
    }

    case 'cbt_paper': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.title, 'title', taskType);
      const questions = assertNonEmptyArray(obj.questions, 'questions', taskType);
      for (const q of questions) {
        const item = assertObject(q, taskType);
        assertNonEmptyString(item.stem, 'questions[].stem', taskType);
        assertNonEmptyArray(item.options, 'questions[].options', taskType);
        assertNonEmptyString(item.correctAnswer, 'questions[].correctAnswer', taskType);
      }
      return obj;
    }

    case 'question_bank_items': {
      const obj = assertObject(parsed, taskType);
      const questions = assertNonEmptyArray(obj.questions, 'questions', taskType);
      for (const q of questions) {
        const item = assertObject(q, taskType);
        assertNonEmptyString(item.stem, 'questions[].stem', taskType);
        assertNonEmptyString(item.correctAnswer, 'questions[].correctAnswer', taskType);
      }
      return obj;
    }

    case 'provisioning_recommend': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.recommendedTopology, 'recommendedTopology', taskType);
      assertNonEmptyString(obj.rationale, 'rationale', taskType);
      assertObject(obj.extractedRequirements, taskType);
      assertObject(obj.resourceSizing, taskType);
      assertObject(obj.workloadAnalysis, taskType);
      // Force read-only advisory invariant regardless of LLM fields
      return {
        ...obj,
        readOnlyAdvisory: true as const,
        directInfrastructureMutationAllowed: false as const
      };
    }

    case 'f16_lecture_notes': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.overview, 'overview', taskType);
      assertNonEmptyArray(obj.learningObjectives, 'learningObjectives', taskType);
      assertNonEmptyArray(obj.keyConceptsAndExplanations, 'keyConceptsAndExplanations', taskType);
      assertNonEmptyArray(obj.assessmentQuestions, 'assessmentQuestions', taskType);
      return obj;
    }

    case 'f17_teaching_guide': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.lessonIntroduction, 'lessonIntroduction', taskType);
      assertNonEmptyArray(obj.learningObjectives, 'learningObjectives', taskType);
      assertNonEmptyArray(obj.teachingSequence, 'teachingSequence', taskType);
      assertNonEmptyArray(obj.commonMisconceptionsAndCorrections, 'commonMisconceptionsAndCorrections', taskType);
      assertNonEmptyString(obj.lessonConclusion, 'lessonConclusion', taskType);
      return obj;
    }

    case 'f19_assignment_generation': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.title, 'title', taskType);
      assertNonEmptyString(obj.instructions, 'instructions', taskType);
      assertNonEmptyArray(obj.learningObjectives, 'learningObjectives', taskType);
      const questions = assertNonEmptyArray(obj.questions, 'questions', taskType);
      for (const q of questions) {
        const item = assertObject(q, taskType);
        assertNonEmptyString(item.prompt, 'questions[].prompt', taskType);
        assertNonEmptyString(item.suggestedAnswer, 'questions[].suggestedAnswer', taskType);
      }
      assertObject(obj.markingScheme, taskType);
      return obj;
    }

    case 'f19_subjective_grading_assist': {
      const obj = assertObject(parsed, taskType);
      if (typeof obj.suggestedScore !== 'number' || !Number.isFinite(obj.suggestedScore) || obj.suggestedScore < 0) {
        throw new AiGatewayError('INVALID_AI_RESPONSE', 'AI marking draft missing numeric suggestedScore.', 502);
      }
      assertNonEmptyString(obj.feedback, 'feedback', taskType);
      // Force non-negotiable invariant: AI subjective marks NEVER bypass teacher approval
      return {
        ...obj,
        requiresTeacherApproval: true as const
      };
    }

    case 'educational_translation': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.sourceLanguage, 'sourceLanguage', taskType);
      assertNonEmptyString(obj.outputLanguage, 'outputLanguage', taskType);
      assertNonEmptyString(obj.originalText, 'originalText', taskType);
      assertNonEmptyString(obj.translatedText, 'translatedText', taskType);
      const outLang = centralLanguageRegistry.normalizeLanguageCode(String(obj.outputLanguage)) || 'en';
      const langRec = centralLanguageRegistry.getLanguage(outLang);
      return {
        ...obj,
        operation: 'translation' as const,
        outputLanguage: outLang,
        writingDirection: langRec?.writingDirection || (outLang === 'ar' ? 'rtl' : 'ltr'),
        preservedTerminology: Array.isArray(obj.preservedTerminology) ? obj.preservedTerminology : [],
        preservedCurriculumReferences: Array.isArray(obj.preservedCurriculumReferences)
          ? obj.preservedCurriculumReferences.map(String)
          : [],
        validationTier: 'machine_generated' as const
      };
    }

    case 'educational_transliteration': {
      const obj = assertObject(parsed, taskType);
      assertNonEmptyString(obj.sourceScript, 'sourceScript', taskType);
      assertNonEmptyString(obj.targetScript, 'targetScript', taskType);
      assertNonEmptyString(obj.originalText, 'originalText', taskType);
      assertNonEmptyString(obj.transliteratedText, 'transliteratedText', taskType);
      const targetScriptLower = String(obj.targetScript).toLowerCase();
      return {
        ...obj,
        operation: 'transliteration' as const,
        writingDirection: /arabic|ajami/i.test(targetScriptLower) ? ('rtl' as const) : ('ltr' as const),
        orthographyNotes: Array.isArray(obj.orthographyNotes) ? obj.orthographyNotes.map(String) : [],
        validationTier: 'machine_generated' as const
      };
    }

    default:
      return parsed;
  }
}

const ARABIC_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g;
const YORUBA_ORTHOGRAPHY_RE = /[ẹọṣẸỌṢáàéèíìóòúùńǹ]|(?:\b(?:àwọn|ìdánwò|ẹ̀kọ́|akẹ́kọ̀ọ́|olùkọ́|nínú|láti|gbogbo|pẹ̀lú|ìbéèrè|àṣà|èdè|yorùbá|ìsọ̀rí|àpẹẹrẹ)\b)/giu;
const IGBO_ORTHOGRAPHY_RE = /[ịọụṅỊỌỤṄ]|(?:\b(?:nkụzi|ụmụ|akwụkwọ|ndị|onye|nke|site|maka|asụsụ|igbo|ajụjụ|ọmụmaatụ|ihe|ọmụmụ|kpọmkwem)\b)/giu;
const HAUSA_ORTHOGRAPHY_RE = /[ɓɗƙƴƁƊƘƳ]|(?:\b(?:darasi|ɗalibai|malami|harshen|hausa|koyo|tambayoyi|misali|cikin|domin|kuma|tare|bayanin|makaranta|ƙa'ida)\b)/giu;
const FRENCH_ORTHOGRAPHY_RE = /[éèêëàâçîïôùûüœæÉÈÊËÀÂÇÎÏÔÙÛÜŒÆ]|(?:\b(?:leçon|élèves|objectif|objectifs|activités|évaluation|exercice|exercices|français|présentation|bonjour|conjugaison|chapitre|exemple)\b)/giu;
const ENGLISH_ONLY_STOPWORDS_RE = /\b(the|and|students|will|should|lesson|objectives|teacher|explain|understand|definition|example|classroom|homework|summary)\b/gi;
const OFFICIAL_APPROVAL_CLAIM_RE = /\b(officially\s+approved\s+by\s+nerdc|nerdc\s+official\s+endorsement|gazetted\s+as\s+official\s+curriculum)\b/i;

function extractTextForValidation(value: unknown, depth = 0): string {
  if (depth > 8 || value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(v => extractTextForValidation(v, depth + 1)).filter(Boolean).join(' ');
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const skipKeys = new Set([
      'originalText',
      'sourceLanguage',
      'outputLanguage',
      'sourceScript',
      'targetScript',
      'writingDirection',
      'validationTier',
      'topicIds',
      'learningObjectiveIds',
      'examId',
      'generationHash'
    ]);
    return Object.entries(rec)
      .filter(([k]) => !skipKeys.has(k))
      .map(([, v]) => extractTextForValidation(v, depth + 1))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function collectDeclaredIds(value: unknown, keyName: 'topicIds' | 'learningObjectiveIds'): string[] {
  const found: string[] = [];
  const walk = (node: unknown, depth = 0): void => {
    if (depth > 8 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (Array.isArray(rec[keyName])) {
      for (const id of rec[keyName] as unknown[]) {
        if (typeof id === 'string' && id.trim()) found.push(id.trim());
      }
    }
    for (const v of Object.values(rec)) walk(v, depth + 1);
  };
  walk(value);
  return Array.from(new Set(found));
}

/**
 * Deterministic multilingual output validator (Phase 5).
 * Does NOT trust an AI self-declaration of language; inspects actual Unicode script,
 * language-specific orthography markers, RTL direction metadata, curriculum reference
 * preservation, and anti-fabrication safeguards.
 *
 * Never auto-promotes output beyond 'machine_validated'; linguistic review and
 * curriculum approval remain explicit human governance states.
 */
export function validateMultilingualAiOutput(
  taskType: AiTaskType,
  validatedData: unknown,
  languageContext?: LanguageMetadataContext | null,
  options?: {
    allowedTopicIds?: readonly string[];
    allowedObjectiveIds?: readonly string[];
    strictLanguageMismatch?: boolean;
  }
): MultilingualValidationCheckResult {
  const resolved = centralLanguageRegistry.resolveLanguageContext(languageContext || { outputLanguage: 'en', operation: 'native_generation' });
  const targetLang: LanguageCode = resolved.outputLanguage;
  const langRecord = centralLanguageRegistry.getLanguage(targetLang);
  const expectedScript =
    resolved.operation === 'transliteration' && resolved.targetScript
      ? resolved.targetScript
      : langRecord?.nativeScript || 'Latin';
  const expectedDirection =
    resolved.operation === 'transliteration' && resolved.targetScript
      ? /arabic|ajami/i.test(resolved.targetScript)
        ? 'rtl'
        : 'ltr'
      : resolved.writingDirection || langRecord?.writingDirection || (targetLang === 'ar' ? 'rtl' : 'ltr');

  const rawText = extractTextForValidation(validatedData).normalize('NFC');
  const detectedIndicators: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  const officialCurriculumClaimDetected = OFFICIAL_APPROVAL_CLAIM_RE.test(rawText);
  if (officialCurriculumClaimDetected) {
    errors.push('Output contains an unauthorized official NERDC curriculum approval/endorsement claim.');
  }

  // Validate preserved topicIds / learningObjectiveIds when curriculum IDs were supplied
  if (options?.allowedTopicIds && options.allowedTopicIds.length > 0) {
    const allowedSet = new Set(options.allowedTopicIds);
    const producedTopicIds = collectDeclaredIds(validatedData, 'topicIds');
    const fabricatedTopicIds = producedTopicIds.filter(id => !allowedSet.has(id));
    if (fabricatedTopicIds.length > 0) {
      errors.push(`Fabricated topicIds detected: ${fabricatedTopicIds.join(', ')}.`);
    }
  }
  if (options?.allowedObjectiveIds && options.allowedObjectiveIds.length > 0) {
    const allowedObjSet = new Set(options.allowedObjectiveIds);
    const producedObjIds = collectDeclaredIds(validatedData, 'learningObjectiveIds');
    const fabricatedObjIds = producedObjIds.filter(id => !allowedObjSet.has(id));
    if (fabricatedObjIds.length > 0) {
      errors.push(`Fabricated learningObjectiveIds detected: ${fabricatedObjIds.join(', ')}.`);
    }
  }

  const arabicMatches = rawText.match(ARABIC_SCRIPT_RE) || [];
  const englishStopwordMatches = rawText.match(ENGLISH_ONLY_STOPWORDS_RE) || [];

  // Transliteration script verification (distinct from semantic translation!)
  if (taskType === 'educational_transliteration' || resolved.operation === 'transliteration') {
    const targetScriptLower = expectedScript.toLowerCase();
    if (/arabic|ajami/.test(targetScriptLower)) {
      if (arabicMatches.length < 2) {
        errors.push('Transliteration target script is Arabic/Ajami but output lacks Arabic Unicode characters.');
      } else {
        detectedIndicators.push(`arabic_script_chars:${arabicMatches.length}`);
      }
    } else if (/latin|roman/.test(targetScriptLower)) {
      const latinMatches = rawText.match(/[A-Za-zÀ-ÿāēīōūḥṣṭḍẓʿʾ']/g) || [];
      if (latinMatches.length < 2) {
        errors.push('Transliteration target script is Latin/Romanized but output lacks Latin characters.');
      } else {
        detectedIndicators.push(`latin_script_chars:${latinMatches.length}`);
      }
    }
  } else if (targetLang === 'ar') {
    if (arabicMatches.length < 4) {
      errors.push(
        `Expected Arabic (ar, RTL) output containing Arabic Unicode script, but detected only ${arabicMatches.length} Arabic characters.`
      );
    } else {
      detectedIndicators.push(`arabic_script_chars:${arabicMatches.length}`, 'direction:rtl');
    }
  } else if (targetLang === 'yo') {
    const yoMatches = rawText.match(YORUBA_ORTHOGRAPHY_RE) || [];
    if (yoMatches.length > 0) {
      detectedIndicators.push(`yoruba_orthography_and_lexicon_markers:${yoMatches.length}`);
    } else if (englishStopwordMatches.length >= 4 && rawText.length > 40) {
      errors.push(
        'Expected Yoruba (yo) educational output with Yoruba lexicon/diacritics, but output appears to be English-only.'
      );
    } else {
      warnings.push('Yoruba tone marks/subdots (ẹ, ọ, ṣ, acute/grave accents) were sparse; human linguistic review required.');
    }
  } else if (targetLang === 'ig') {
    const igMatches = rawText.match(IGBO_ORTHOGRAPHY_RE) || [];
    if (igMatches.length > 0) {
      detectedIndicators.push(`igbo_orthography_and_lexicon_markers:${igMatches.length}`);
    } else if (englishStopwordMatches.length >= 4 && rawText.length > 40) {
      errors.push(
        'Expected Igbo (ig) educational output with Igbo lexicon/orthography (ị, ọ, ụ, ṅ), but output appears to be English-only.'
      );
    } else {
      warnings.push('Igbo diacritics/subdots (ị, ọ, ụ, ṅ) were sparse; human linguistic review required.');
    }
  } else if (targetLang === 'ha') {
    const haMatches = rawText.match(HAUSA_ORTHOGRAPHY_RE) || [];
    if (haMatches.length > 0) {
      detectedIndicators.push(`hausa_orthography_and_lexicon_markers:${haMatches.length}`);
    } else if (englishStopwordMatches.length >= 4 && rawText.length > 40) {
      errors.push(
        'Expected Hausa (ha) educational output with Hausa lexicon/Boko orthography, but output appears to be English-only.'
      );
    } else {
      warnings.push('Hausa hooked consonants (ɓ, ɗ, ƙ, ƴ) or lexical markers were sparse; human linguistic review required.');
    }
  } else if (targetLang === 'fr') {
    const frMatches = rawText.match(FRENCH_ORTHOGRAPHY_RE) || [];
    if (frMatches.length > 0) {
      detectedIndicators.push(`french_accents_and_lexicon_markers:${frMatches.length}`);
    } else if (englishStopwordMatches.length >= 4 && rawText.length > 40) {
      errors.push(
        'Expected French (fr) educational output with French lexicon/accents, but output appears to be English-only.'
      );
    } else {
      warnings.push('French accents/lexical indicators were sparse; human linguistic review required.');
    }
  } else if (targetLang === 'en') {
    if (arabicMatches.length > 15 && englishStopwordMatches.length === 0) {
      errors.push('Expected English (en) output, but response appears to be primarily in Arabic script.');
    } else {
      detectedIndicators.push('english_latin_script_verified');
    }
  } else {
    // Dynamically discovered language: verify non-empty Unicode content
    if (!rawText.trim()) {
      errors.push(`Output for language '${targetLang}' is empty.`);
    } else {
      detectedIndicators.push(`unicode_nfc_text_length:${rawText.length}`);
      warnings.push(`Language '${targetLang}' requires native educator linguistic review before official classroom adoption.`);
    }
  }

  const passed = errors.length === 0;
  if (!passed && options?.strictLanguageMismatch) {
    throw new AiGatewayError(
      'INVALID_AI_RESPONSE',
      `Multilingual validation failed for target language '${targetLang}': ${errors.join(' ')}`,
      502,
      { expectedLanguage: targetLang, errors }
    );
  }

  return {
    passed,
    expectedLanguage: targetLang,
    expectedScript,
    expectedDirection,
    detectedIndicators,
    warnings,
    errors,
    // Strictly never auto-promoted to 'linguistically_reviewed' or 'curriculum_approved'
    validationTier: passed && warnings.length === 0 ? 'machine_validated' : 'machine_generated',
    requiresHumanLinguisticReview: targetLang !== 'en' || warnings.length > 0 || !passed,
    officialCurriculumClaimDetected
  };
}

