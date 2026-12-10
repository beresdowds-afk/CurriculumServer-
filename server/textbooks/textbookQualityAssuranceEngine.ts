import type {
  GovernedIllustrationMetadata,
  IndependentTextbookQaReport,
  QaCriticalFailure,
  QaDimensionScore,
  ResolvedEffectiveTextbookPolicy,
  TextbookQaDecision,
  TextbookQaDimensionWeights
} from '../../packages/shared-types/src/textbookGovernance';
import type { CurriculumTopicRecord } from '../curriculum/centralCurriculumTypes';
import type {
  CentralTextbookDetail,
  CentralTextbookValidationFinding
} from './centralTextbookTypes';
import { evaluateDeterministicVisualVerbalConsistency } from './textbookIllustrationService';
import { DEFAULT_QA_WEIGHTS } from './textbookPolicyEngine';

function clampScore(value: number): number {
  return Number(Math.max(0, Math.min(100, value)).toFixed(2));
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function averageSentenceLength(text: string): number {
  const cleaned = text.replace(/[#*_`>-]+/g, ' ').trim();
  if (!cleaned) return 0;
  const sentences = cleaned
    .split(/[.!?]+/)
    .map(s => s.trim())
    .filter(s => s.length > 0);
  if (sentences.length === 0) return countWords(cleaned);
  const totalWords = sentences.reduce((acc, s) => acc + countWords(s), 0);
  return totalWords / sentences.length;
}

/**
 * Deterministic safe arithmetic verification for simple explicit equations inside worked examples
 * and answer guides (e.g. "12 + 8 = 21", "9 x 7 = 62", "100 / 4 = 20", "15 - 6 = 8").
 * Never uses eval/Function.
 */
function findArithmeticErrors(text: string): string[] {
  const errors: string[] = [];
  if (!text) return errors;
  const pattern = /(?:^|[^\d.])(\d+(?:\.\d+)?)\s*([+\-×x*/÷])\s*(\d+(?:\.\d+)?)\s*=\s*(\d+(?:\.\d+)?)(?=$|[^\d.]|\.(?!\d))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const a = Number(match[1]);
    const op = match[2];
    const b = Number(match[3]);
    const claimed = Number(match[4]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(claimed)) continue;
    let expected: number;
    if (op === '+') expected = a + b;
    else if (op === '-') expected = a - b;
    else if (op === '×' || op === 'x' || op === '*') expected = a * b;
    else if (op === '/' || op === '÷') {
      if (b === 0) continue;
      expected = a / b;
    } else {
      continue;
    }
    if (Math.abs(expected - claimed) > 0.01) {
      errors.push(`${match[1]} ${op} ${match[3]} = ${match[4]} (expected ${Number(expected.toFixed(4))})`);
    }
  }
  return errors;
}

function normalizeIllustrationFromTextbook(
  book: CentralTextbookDetail,
  sectionId: string,
  chapterId: string,
  raw: Record<string, unknown>,
  fallbackTopicId: string | null,
  fallbackObjectiveIds: string[]
): GovernedIllustrationMetadata {
  const labels = Array.isArray(raw.requiredLabels)
    ? raw.requiredLabels.map(String)
    : Array.isArray(raw.labels)
      ? raw.labels.map(String)
      : [];
  const requiredComponents = Array.isArray(raw.requiredComponents)
    ? raw.requiredComponents.map(String)
    : labels;
  const valuesUnitsSymbols = Array.isArray(raw.valuesUnitsSymbols)
    ? raw.valuesUnitsSymbols.map(String)
    : [];
  const learningObjectiveIds = Array.isArray(raw.learningObjectiveIds)
    ? raw.learningObjectiveIds.map(String)
    : raw.learningObjectiveId
      ? [String(raw.learningObjectiveId)]
      : fallbackObjectiveIds;

  return {
    id: String(raw.id || `${sectionId}-ill`),
    textbookId: book.id,
    chapterId,
    sectionId,
    topicId: (typeof raw.topicId === 'string' && raw.topicId.trim()) ? raw.topicId.trim() : fallbackTopicId,
    learningObjectiveIds,
    illustrationTitle: String(raw.illustrationTitle || raw.caption || 'Untitled Illustration').trim(),
    illustrationType: String(raw.illustrationType || 'diagram').trim(),
    conceptDescription: String(raw.conceptDescription || '').trim(),
    visualGenerationSpec: (raw.visualGenerationSpec && typeof raw.visualGenerationSpec === 'object'
      ? (raw.visualGenerationSpec as Record<string, unknown>)
      : {}),
    requiredComponents,
    requiredLabels: labels,
    caption: String(raw.caption || '').trim(),
    verbalExplanation: String(raw.verbalExplanation || raw.conceptDescription || '').trim(),
    valuesUnitsSymbols,
    accessibilityDescription: String(
      raw.accessibilityDescription || raw.ageAppropriatenessNote || raw.caption || ''
    ).trim(),
    validationStatus: (raw.validationStatus as GovernedIllustrationMetadata['validationStatus']) || 'pending_validation',
    lessonConsistencyVerified: Boolean(raw.lessonConsistencyVerified),
    mediaAssetId: typeof raw.mediaAssetId === 'string' ? raw.mediaAssetId : null,
    imageModel: typeof raw.imageModel === 'string' ? raw.imageModel : null,
    visualVerificationReport:
      (raw.visualVerificationReport as GovernedIllustrationMetadata['visualVerificationReport']) || null
  };
}

export interface TextbookQualityEvaluationInput {
  textbook: CentralTextbookDetail;
  requiredTopics: CurriculumTopicRecord[];
  resolvedPolicy?: ResolvedEffectiveTextbookPolicy | null;
  governedIllustrations?: GovernedIllustrationMetadata[];
  validatedBy?: string;
}

/**
 * Independent 7-dimension weighted Textbook Quality Assurance Engine.
 * Evaluates generated textbooks separately from the generation stage and enforces:
 * - Configurable 7-dimension weighted scorecard
 * - Strict decision bands (<80 reject, 80-89 correction_required, 90-94 academic review, 95-100 review & approval)
 * - Critical failure overrides that force REJECT regardless of numeric score
 * - Mandatory human approval (requiresHumanApproval is always true)
 */
export class TextbookQualityAssuranceEngine {
  evaluate(input: TextbookQualityEvaluationInput): IndependentTextbookQaReport {
    const { textbook, requiredTopics, resolvedPolicy } = input;
    const weights: TextbookQaDimensionWeights = resolvedPolicy?.qaWeights || { ...DEFAULT_QA_WEIGHTS };
    const thresholds = resolvedPolicy?.qaThresholds || {
      rejectBelow: 80,
      correctionBelow: 90,
      reviewEligibleMin: 90,
      approvalRecommendedMin: 95
    };

    const findings: CentralTextbookValidationFinding[] = [];
    const criticalFailures: QaCriticalFailure[] = [];

    const validTopicIds = new Set(requiredTopics.map(t => t.id));
    const validObjectiveIds = new Set(requiredTopics.flatMap(t => t.objectives.map(o => o.id)));
    const allChapters = textbook.chapters || [];
    const allSections = allChapters.flatMap(c => c.sections || []);

    // ---------------------------------------------------------------------
    // 1. NERDC CURRICULUM ALIGNMENT (Default 25%)
    // ---------------------------------------------------------------------
    const alignmentNotes: string[] = [];
    const chapterTopicIds = new Set<string>();
    const chapterObjectiveIds = new Set<string>();
    const mappedObjectiveIds = new Set<string>();
    const associatedChapterIds = new Set<string>();

    for (const ch of allChapters) {
      let chapterHasValidMapping = false;
      for (const tId of ch.topicIds || []) {
        if (validTopicIds.size > 0 && !validTopicIds.has(tId)) {
          criticalFailures.push({
            code: 'FABRICATED_CURRICULUM_REFERENCE',
            message: `Chapter ${ch.chapterNumber} ("${ch.title}") references unrecognized curriculum topicId "${tId}".`,
            chapterId: ch.id,
            remediationTarget: 'chapter'
          });
          findings.push({
            code: 'FABRICATED_TOPIC_ID',
            severity: 'error',
            category: 'missing_curriculum_topics',
            message: `Chapter ${ch.chapterNumber} references unknown topicId "${tId}".`,
            chapterId: ch.id
          });
        } else {
          chapterTopicIds.add(tId);
          chapterHasValidMapping = true;
        }
      }
      for (const objId of ch.learningObjectiveIds || []) {
        if (validObjectiveIds.size > 0 && !validObjectiveIds.has(objId)) {
          criticalFailures.push({
            code: 'FABRICATED_CURRICULUM_REFERENCE',
            message: `Chapter ${ch.chapterNumber} ("${ch.title}") references unrecognized learningObjectiveId "${objId}".`,
            chapterId: ch.id,
            remediationTarget: 'chapter'
          });
          findings.push({
            code: 'FABRICATED_OBJECTIVE_ID',
            severity: 'error',
            category: 'missing_learning_outcomes',
            message: `Chapter ${ch.chapterNumber} references unknown learningObjectiveId "${objId}".`,
            chapterId: ch.id
          });
        } else {
          chapterObjectiveIds.add(objId);
          chapterHasValidMapping = true;
        }
      }
      if (chapterHasValidMapping && (ch.sections || []).length > 0) {
        associatedChapterIds.add(ch.id);
      }
    }

    for (const mapping of textbook.objectiveMappings || []) {
      if (validObjectiveIds.size === 0 || validObjectiveIds.has(mapping.learningObjectiveId)) {
        mappedObjectiveIds.add(mapping.learningObjectiveId);
      } else {
        criticalFailures.push({
          code: 'FABRICATED_CURRICULUM_REFERENCE',
          message: `Objective mapping references invalid learningObjectiveId "${mapping.learningObjectiveId}".`,
          chapterId: mapping.chapterId,
          sectionId: mapping.sectionId || undefined,
          remediationTarget: mapping.sectionId ? 'section' : 'chapter'
        });
      }
    }

    const fullyCoveredObjectives = new Set<string>();
    const partiallyCoveredObjectives = new Set<string>();
    const uncoveredObjectives: string[] = [];

    for (const objId of validObjectiveIds) {
      const inChapter = chapterObjectiveIds.has(objId);
      const inSectionMapping = mappedObjectiveIds.has(objId);
      const hasAuthoredSection = allChapters.some(
        ch => (ch.learningObjectiveIds || []).includes(objId) && (ch.sections || []).length > 0
      );
      if ((inChapter && hasAuthoredSection) || inSectionMapping) {
        fullyCoveredObjectives.add(objId);
      } else if (inChapter) {
        partiallyCoveredObjectives.add(objId);
      } else {
        uncoveredObjectives.push(objId);
      }
    }

    const coveredTopicsCount = Array.from(validTopicIds).filter(id => chapterTopicIds.has(id)).length;
    const topicCoverageRatio = validTopicIds.size > 0 ? coveredTopicsCount / validTopicIds.size : 1;
    const objectiveCoveragePercent =
      validObjectiveIds.size > 0
        ? Number(((fullyCoveredObjectives.size / validObjectiveIds.size) * 100).toFixed(2))
        : 100;

    if (uncoveredObjectives.length > 0) {
      findings.push({
        code: 'MISSING_CURRICULUM_OBJECTIVES',
        severity: 'error',
        category: 'missing_learning_outcomes',
        message: `${uncoveredObjectives.length} mandatory NERDC learning objective(s) are not covered: ${uncoveredObjectives.slice(0, 5).join(', ')}.`
      });
      const requiredMinCoverage = resolvedPolicy?.completenessRules.minObjectiveCoveragePercent ?? 100;
      if (objectiveCoveragePercent < requiredMinCoverage) {
        criticalFailures.push({
          code: 'MISSING_MANDATORY_OBJECTIVES',
          message: `Curriculum objective coverage is ${objectiveCoveragePercent}%, below required ${requiredMinCoverage}% (${uncoveredObjectives.length} missing objective(s)).`,
          remediationTarget: 'textbook'
        });
      }
    }

    let nerdcAlignmentScore =
      validTopicIds.size === 0 && validObjectiveIds.size === 0
        ? 85
        : topicCoverageRatio * 45 + (objectiveCoveragePercent / 100) * 55;
    if (criticalFailures.some(f => f.code === 'FABRICATED_CURRICULUM_REFERENCE')) {
      nerdcAlignmentScore = Math.min(nerdcAlignmentScore, 40);
    }
    alignmentNotes.push(
      `Topics covered: ${coveredTopicsCount}/${validTopicIds.size || 'n/a'}; Objectives covered: ${fullyCoveredObjectives.size}/${validObjectiveIds.size || 'n/a'} (${objectiveCoveragePercent}%).`
    );

    // ---------------------------------------------------------------------
    // 2. ACADEMIC ACCURACY (Default 20%)
    // ---------------------------------------------------------------------
    let accuracyScore = 100;
    const accuracyNotes: string[] = [];
    const forbiddenNerdcApprovalRegex = /\b(?:officially\s+approved\s+by\s+nerdc|nerdc[\s-]+approved\s+textbook|endorsed\s+by\s+nerdc)\b/i;

    const fullNarrativeChunks: Array<{ text: string; chapterId?: string; sectionId?: string }> = [
      { text: `${textbook.title} ${textbook.description}` }
    ];
    for (const ch of allChapters) {
      fullNarrativeChunks.push({ text: `${ch.title} ${ch.summary} ${ch.chapterSummary || ''}`, chapterId: ch.id });
      for (const sec of ch.sections || []) {
        fullNarrativeChunks.push({
          text: `${sec.title} ${sec.contentMarkdown}`,
          chapterId: ch.id,
          sectionId: sec.id
        });
        for (const ex of sec.examples || []) {
          const mathErrors = findArithmeticErrors(`${ex.problem} ${ex.solution}`);
          for (const err of mathErrors) {
            accuracyScore -= 35;
            criticalFailures.push({
              code: 'INCORRECT_MATHEMATICAL_ANSWER',
              message: `Incorrect arithmetic in worked example "${ex.title}": ${err}`,
              chapterId: ch.id,
              sectionId: sec.id,
              remediationTarget: 'section'
            });
            findings.push({
              code: 'INCORRECT_WORKED_EXAMPLE_MATH',
              severity: 'error',
              category: 'contradictory_explanations',
              message: `Worked example "${ex.title}" contains an arithmetic error: ${err}`,
              chapterId: ch.id,
              sectionId: sec.id
            });
          }
        }
      }
      for (const ex of ch.revisionExercises || []) {
        const mathErrors = findArithmeticErrors(`${ex.prompt} ${ex.answerGuide}`);
        for (const err of mathErrors) {
          accuracyScore -= 35;
          criticalFailures.push({
            code: 'INCORRECT_MATHEMATICAL_ANSWER',
            message: `Incorrect arithmetic in revision exercise #${ex.exerciseNumber}: ${err}`,
            chapterId: ch.id,
            remediationTarget: 'chapter'
          });
        }
      }
    }

    for (const chunk of fullNarrativeChunks) {
      if (forbiddenNerdcApprovalRegex.test(chunk.text)) {
        accuracyScore -= 40;
        criticalFailures.push({
          code: 'FABRICATED_NERDC_APPROVAL_CLAIM',
          message: 'Generated content falsely claims official NERDC approval or endorsement.',
          chapterId: chunk.chapterId,
          sectionId: chunk.sectionId,
          remediationTarget: chunk.sectionId ? 'section' : 'textbook'
        });
        findings.push({
          code: 'UNSUPPORTED_OFFICIAL_CLAIM',
          severity: 'error',
          category: 'unsupported_claims',
          message: 'Content falsely claims official NERDC approval.',
          chapterId: chunk.chapterId,
          sectionId: chunk.sectionId
        });
      }
    }

    if (allSections.length === 0) {
      accuracyScore = 0;
      accuracyNotes.push('No authored/generated sections present to verify academic accuracy.');
    } else if (accuracyScore === 100) {
      accuracyNotes.push('No arithmetic contradictions or unsupported official approval claims detected.');
    }

    // ---------------------------------------------------------------------
    // 3. CLASS-LEVEL APPROPRIATENESS (Default 15%)
    // ---------------------------------------------------------------------
    let classAppropriatenessScore = 100;
    const classNotes: string[] = [];
    const maxAvgSentenceWords = resolvedPolicy?.verbalRules.maxAverageSentenceWords ?? 22;
    const isPrimary = /\b(primary|basic\s*[1-6]|nursery|kg|eccde)\b/i.test(textbook.classGradeName);
    const overlyAbstractPrimaryTerms = /\b(eigenvector|stoichiometric\s+equilibrium|quantum\s+superposition|epistemological|differential\s+manifold)\b/i;

    for (const ch of allChapters) {
      for (const sec of ch.sections || []) {
        const avgLen = averageSentenceLength(sec.contentMarkdown || '');
        if (avgLen > maxAvgSentenceWords + 8) {
          classAppropriatenessScore -= 15;
          findings.push({
            code: 'SENTENCE_COMPLEXITY_EXCEEDED',
            severity: 'warning',
            category: 'vocabulary_suitability',
            message: `Section "${sec.title}" average sentence length (${avgLen.toFixed(1)} words) exceeds policy target (${maxAvgSentenceWords} words) for ${textbook.classGradeName}.`,
            chapterId: ch.id,
            sectionId: sec.id
          });
        }
        if (isPrimary && overlyAbstractPrimaryTerms.test(sec.contentMarkdown || '')) {
          classAppropriatenessScore -= 25;
          findings.push({
            code: 'AGE_INAPPROPRIATE_ABSTRACTION',
            severity: 'error',
            category: 'vocabulary_suitability',
            message: `Section "${sec.title}" uses overly abstract advanced terminology inappropriate for ${textbook.classGradeName}.`,
            chapterId: ch.id,
            sectionId: sec.id
          });
        }
      }
    }
    if (allSections.length === 0) classAppropriatenessScore = 0;
    classNotes.push(`Evaluated against ${textbook.classGradeName} target sentence ceiling <= ${maxAvgSentenceWords} words.`);

    // ---------------------------------------------------------------------
    // 4. CONTENT COMPLETENESS (Default 15%)
    // ---------------------------------------------------------------------
    let completenessScore = 100;
    const completenessNotes: string[] = [];
    const minSections = resolvedPolicy?.completenessRules.minSectionsPerChapter ?? 1;
    const minWords = resolvedPolicy?.completenessRules.minWordsPerSection ?? 80;

    if (allChapters.length === 0) {
      completenessScore = 0;
      criticalFailures.push({
        code: 'MISSING_MANDATORY_SECTIONS',
        message: 'Textbook contains zero chapters.',
        remediationTarget: 'textbook'
      });
    } else {
      for (const ch of allChapters) {
        const sections = ch.sections || [];
        if (sections.length === 0) {
          completenessScore -= 30;
          criticalFailures.push({
            code: 'MISSING_MANDATORY_SECTIONS',
            message: `Chapter ${ch.chapterNumber} ("${ch.title}") has zero authored sections.`,
            chapterId: ch.id,
            remediationTarget: 'chapter'
          });
        } else if (sections.length < minSections) {
          completenessScore -= 15;
          findings.push({
            code: 'INSUFFICIENT_CHAPTER_SECTIONS',
            severity: 'warning',
            category: 'incomplete_chapter_structure',
            message: `Chapter ${ch.chapterNumber} has ${sections.length} section(s); policy recommends at least ${minSections}.`,
            chapterId: ch.id
          });
        }

        if ((resolvedPolicy?.pedagogicalRules.requireChapterSummary ?? true) && !ch.chapterSummary?.trim()) {
          completenessScore -= 10;
          findings.push({
            code: 'MISSING_CHAPTER_SUMMARY',
            severity: 'warning',
            category: 'incomplete_chapter_structure',
            message: `Chapter ${ch.chapterNumber} is missing a chapter summary.`,
            chapterId: ch.id
          });
        }

        for (const sec of sections) {
          const words = countWords(sec.contentMarkdown || '');
          if (words < minWords) {
            completenessScore -= 12;
            findings.push({
              code: 'THIN_SECTION_CONTENT',
              severity: 'warning',
              category: 'incomplete_chapter_structure',
              message: `Section "${sec.title}" has ${words} words (minimum policy target: ${minWords}).`,
              chapterId: ch.id,
              sectionId: sec.id
            });
          }
        }
      }
    }
    completenessNotes.push(`Chapters: ${allChapters.length}; Sections: ${allSections.length}.`);

    // ---------------------------------------------------------------------
    // 5. GRAPHICAL & VERBAL CONSISTENCY (Default 10%)
    // ---------------------------------------------------------------------
    let visualScore = 100;
    const visualNotes: string[] = [];
    const associatedIllustrationIds: string[] = [];

    const illustrationsToCheck: Array<{ meta: GovernedIllustrationMetadata; sectionMarkdown: string }> = [];
    if (input.governedIllustrations && input.governedIllustrations.length > 0) {
      const sectionMarkdownMap = new Map(allSections.map(s => [s.id, s.contentMarkdown || '']));
      for (const ill of input.governedIllustrations) {
        illustrationsToCheck.push({
          meta: ill,
          sectionMarkdown: (ill.sectionId ? sectionMarkdownMap.get(ill.sectionId) : '') || ''
        });
      }
    } else {
      for (const ch of allChapters) {
        for (const sec of ch.sections || []) {
          for (const rawSpec of sec.illustrationSpecs || []) {
            illustrationsToCheck.push({
              meta: normalizeIllustrationFromTextbook(
                textbook,
                sec.id,
                ch.id,
                rawSpec as unknown as Record<string, unknown>,
                ch.topicIds[0] || null,
                ch.learningObjectiveIds || []
              ),
              sectionMarkdown: sec.contentMarkdown || ''
            });
          }
        }
      }
    }

    const requireIllustrations = resolvedPolicy?.illustrationRules.enabled ?? true;
    const minIllustrations = resolvedPolicy?.illustrationRules.minIllustrationsPerChapter ?? 1;

    if (requireIllustrations && illustrationsToCheck.length < Math.max(1, allChapters.length * minIllustrations)) {
      visualScore -= 25;
      findings.push({
        code: 'INSUFFICIENT_ILLUSTRATIONS',
        severity: 'warning',
        category: 'illustration_inconsistency',
        message: `Found ${illustrationsToCheck.length} illustration(s), fewer than required ${allChapters.length * minIllustrations}.`
      });
    }

    for (const item of illustrationsToCheck) {
      associatedIllustrationIds.push(item.meta.id);
      const check = evaluateDeterministicVisualVerbalConsistency(item.meta, item.sectionMarkdown);
      if (!check.passed || item.meta.validationStatus === 'contradiction_detected' || item.meta.validationStatus === 'rejected') {
        visualScore -= 45;
        const detailMsg = check.contradictions[0]
          || (check.missingLabels.length > 0 ? `Unreferenced diagram labels: ${check.missingLabels.join(', ')}` : '')
          || (check.unmatchedComponents.length > 0 ? `Unexplained diagram components: ${check.unmatchedComponents.join(', ')}` : '')
          || 'Illustration failed visual-verbal consistency verification.';

        criticalFailures.push({
          code: 'MISLEADING_OR_CONTRADICTORY_ILLUSTRATION',
          message: `Illustration "${item.meta.illustrationTitle}": ${detailMsg}`,
          chapterId: item.meta.chapterId || undefined,
          sectionId: item.meta.sectionId || undefined,
          illustrationId: item.meta.id,
          remediationTarget: 'illustration'
        });
        findings.push({
          code: 'ILLUSTRATION_VERBAL_CONTRADICTION',
          severity: 'error',
          category: 'illustration_inconsistency',
          message: `Illustration "${item.meta.illustrationTitle}": ${detailMsg}`,
          chapterId: item.meta.chapterId || undefined,
          sectionId: item.meta.sectionId || undefined
        });
      }
    }
    visualNotes.push(`Evaluated ${illustrationsToCheck.length} illustration(s) for label/caption/unit/prose consistency.`);

    // ---------------------------------------------------------------------
    // 6. PEDAGOGICAL QUALITY (Default 10%)
    // ---------------------------------------------------------------------
    let pedagogyScore = 100;
    const pedagogyNotes: string[] = [];
    const minExamples = resolvedPolicy?.pedagogicalRules.minWorkedExamplesPerSection ?? 1;
    const minPracticals = resolvedPolicy?.pedagogicalRules.minPracticalActivitiesPerChapter ?? 1;

    for (const ch of allChapters) {
      let chapterPracticals = 0;
      for (const sec of ch.sections || []) {
        if ((sec.examples || []).length < minExamples) {
          pedagogyScore -= 12;
          findings.push({
            code: 'INSUFFICIENT_WORKED_EXAMPLES',
            severity: 'warning',
            category: 'incomplete_chapter_structure',
            message: `Section "${sec.title}" has ${(sec.examples || []).length} worked example(s); policy requires ${minExamples}.`,
            chapterId: ch.id,
            sectionId: sec.id
          });
        }
        if ((resolvedPolicy?.pedagogicalRules.requireKeyVocabularyGlossary ?? true) && (sec.keyVocabulary || []).length === 0) {
          pedagogyScore -= 8;
        }
        if ((resolvedPolicy?.pedagogicalRules.requireCommonMisconceptions ?? false) && (sec.commonMisconceptions || []).length === 0) {
          pedagogyScore -= 5;
        }
        chapterPracticals += (sec.practicalActivities || []).length;
      }
      if (chapterPracticals < minPracticals) {
        pedagogyScore -= 12;
        findings.push({
          code: 'INSUFFICIENT_PRACTICAL_ACTIVITIES',
          severity: 'warning',
          category: 'incomplete_chapter_structure',
          message: `Chapter ${ch.chapterNumber} has ${chapterPracticals} practical activity(ies); policy requires ${minPracticals}.`,
          chapterId: ch.id
        });
      }
    }
    if (allSections.length === 0) pedagogyScore = 0;
    pedagogyNotes.push('Evaluated worked examples, practical activities, key vocabulary, and misconception coverage.');

    // ---------------------------------------------------------------------
    // 7. ASSESSMENT ALIGNMENT (Default 5%)
    // ---------------------------------------------------------------------
    let assessmentScore = 100;
    const assessmentNotes: string[] = [];
    const minQuestions = resolvedPolicy?.assessmentRules.minQuestionsPerChapter ?? 2;
    let totalAssessments = 0;

    for (const ch of allChapters) {
      const exercises = ch.revisionExercises || [];
      totalAssessments += exercises.length;
      if (exercises.length < minQuestions) {
        assessmentScore -= 20;
        findings.push({
          code: 'INSUFFICIENT_CHAPTER_EXERCISES',
          severity: 'warning',
          category: 'incomplete_chapter_structure',
          message: `Chapter ${ch.chapterNumber} has ${exercises.length} revision exercise(s); policy requires ${minQuestions}.`,
          chapterId: ch.id
        });
      }
      for (const ex of exercises) {
        if (!ex.answerGuide || ex.answerGuide.trim().length < 2) {
          assessmentScore -= 30;
          criticalFailures.push({
            code: 'INVALID_ANSWER_KEY',
            message: `Chapter ${ch.chapterNumber} exercise #${ex.exerciseNumber} is missing a valid answer guide/key.`,
            chapterId: ch.id,
            remediationTarget: 'chapter'
          });
          findings.push({
            code: 'MISSING_ANSWER_KEY',
            severity: 'error',
            category: 'incomplete_chapter_structure',
            message: `Chapter ${ch.chapterNumber} exercise #${ex.exerciseNumber} lacks an answer guide.`,
            chapterId: ch.id
          });
        }
      }
    }
    assessmentNotes.push(`Total chapter revision exercises evaluated: ${totalAssessments}.`);

    // ---------------------------------------------------------------------
    // AGGREGATE WEIGHTED SCORE & DECISION BAND
    // ---------------------------------------------------------------------
    const dimensionScores: QaDimensionScore[] = [
      {
        dimension: 'nerdc_curriculum_alignment',
        label: 'NERDC Curriculum Alignment',
        weightPercent: weights.nerdcCurriculumAlignment,
        scorePercent: clampScore(nerdcAlignmentScore),
        weightedContribution: Number(((clampScore(nerdcAlignmentScore) * weights.nerdcCurriculumAlignment) / 100).toFixed(2)),
        notes: alignmentNotes
      },
      {
        dimension: 'academic_accuracy',
        label: 'Academic Accuracy',
        weightPercent: weights.academicAccuracy,
        scorePercent: clampScore(accuracyScore),
        weightedContribution: Number(((clampScore(accuracyScore) * weights.academicAccuracy) / 100).toFixed(2)),
        notes: accuracyNotes
      },
      {
        dimension: 'class_level_appropriateness',
        label: 'Class-Level Appropriateness',
        weightPercent: weights.classLevelAppropriateness,
        scorePercent: clampScore(classAppropriatenessScore),
        weightedContribution: Number(((clampScore(classAppropriatenessScore) * weights.classLevelAppropriateness) / 100).toFixed(2)),
        notes: classNotes
      },
      {
        dimension: 'content_completeness',
        label: 'Content Completeness',
        weightPercent: weights.contentCompleteness,
        scorePercent: clampScore(completenessScore),
        weightedContribution: Number(((clampScore(completenessScore) * weights.contentCompleteness) / 100).toFixed(2)),
        notes: completenessNotes
      },
      {
        dimension: 'graphical_verbal_consistency',
        label: 'Graphical & Verbal Consistency',
        weightPercent: weights.graphicalVerbalConsistency,
        scorePercent: clampScore(visualScore),
        weightedContribution: Number(((clampScore(visualScore) * weights.graphicalVerbalConsistency) / 100).toFixed(2)),
        notes: visualNotes
      },
      {
        dimension: 'pedagogical_quality',
        label: 'Pedagogical Quality',
        weightPercent: weights.pedagogicalQuality,
        scorePercent: clampScore(pedagogyScore),
        weightedContribution: Number(((clampScore(pedagogyScore) * weights.pedagogicalQuality) / 100).toFixed(2)),
        notes: pedagogyNotes
      },
      {
        dimension: 'assessment_alignment',
        label: 'Assessment Alignment',
        weightPercent: weights.assessmentAlignment,
        scorePercent: clampScore(assessmentScore),
        weightedContribution: Number(((clampScore(assessmentScore) * weights.assessmentAlignment) / 100).toFixed(2)),
        notes: assessmentNotes
      }
    ];

    const weightedScore = clampScore(
      dimensionScores.reduce((acc, d) => acc + d.weightedContribution, 0)
    );

    // Critical failures ALWAYS force reject regardless of numeric score
    let qaDecision: TextbookQaDecision;
    if (criticalFailures.length > 0 || weightedScore < thresholds.rejectBelow) {
      qaDecision = 'reject';
    } else if (weightedScore < thresholds.reviewEligibleMin) {
      qaDecision = 'correction_required';
    } else if (weightedScore < thresholds.approvalRecommendedMin) {
      qaDecision = 'eligible_for_academic_review';
    } else {
      qaDecision = 'eligible_for_review_and_approval';
    }

    const overallPassed =
      criticalFailures.length === 0 &&
      (qaDecision === 'eligible_for_academic_review' || qaDecision === 'eligible_for_review_and_approval');

    return {
      textbookId: textbook.id,
      curriculumVersionId: textbook.curriculumVersionId,
      policyResolutionChecksum: resolvedPolicy?.resolutionChecksum || 'legacy-unpinned',
      weightedScore,
      qaDecision,
      overallPassed,
      requiresHumanApproval: true,
      dimensionScores,
      criticalFailures,
      findings,
      curriculumCoverage: {
        totalApplicableObjectives: validObjectiveIds.size,
        objectivesCovered: fullyCoveredObjectives.size,
        objectivesPartiallyCovered: partiallyCoveredObjectives.size,
        objectivesNotCovered: uncoveredObjectives.length,
        coveragePercentage: objectiveCoveragePercent,
        associatedChapterIds: Array.from(associatedChapterIds),
        associatedIllustrationIds,
        associatedAssessmentCount: totalAssessments
      },
      validatedBy: input.validatedBy || 'independent_textbook_qa_engine',
      validatedAt: new Date().toISOString()
    };
  }
}
