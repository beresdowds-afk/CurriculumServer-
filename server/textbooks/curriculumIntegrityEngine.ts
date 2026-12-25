import type { CurriculumTopicRecord } from '../curriculum/centralCurriculumTypes';
import type {
  CentralTextbookChapterRecord,
  CentralTextbookCoverageBreakdown,
  CentralTextbookDetail,
  CentralTextbookObjectiveMapping,
  CentralTextbookSectionRecord
} from './centralTextbookTypes';

export interface AuthoritativeObjectiveRef {
  objectiveId: string;
  topicId: string;
  topicTitle: string;
  description: string;
  keywords: string[];
}

export interface CurriculumRelationshipIndex {
  validTopicIds: Set<string>;
  validObjectiveIds: Set<string>;
  topicById: Map<string, CurriculumTopicRecord>;
  objectiveById: Map<string, AuthoritativeObjectiveRef>;
  objectiveRefsById: Map<string, AuthoritativeObjectiveRef[]>;
  topicsByObjectiveId: Map<string, Set<string>>;
  objectivesByTopicId: Map<string, AuthoritativeObjectiveRef[]>;
  unresolvedRepositoryRelationships: Array<{ objectiveId: string; reason: string }>;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'onto', 'over', 'under',
  'able', 'should', 'must', 'will', 'students', 'student', 'learners', 'learner', 'pupils',
  'pupil', 'state', 'explain', 'describe', 'define', 'identify', 'solve', 'apply', 'calculate',
  'demonstrate', 'understand', 'using', 'used', 'about', 'their', 'they', 'have', 'been',
  'when', 'where', 'what', 'which', 'how', 'each', 'given', 'simple', 'basic', 'problems'
]);

export function extractSignificantTerms(text: string): string[] {
  const tokens = (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => t.length >= 4 && !STOP_WORDS.has(t));
  return Array.from(new Set(tokens));
}

export function countWords(text: string): number {
  const cleaned = (text || '').trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

export function buildCurriculumRelationshipIndex(
  topics: CurriculumTopicRecord[]
): CurriculumRelationshipIndex {
  const validTopicIds = new Set<string>();
  const validObjectiveIds = new Set<string>();
  const topicById = new Map<string, CurriculumTopicRecord>();
  const objectiveById = new Map<string, AuthoritativeObjectiveRef>();
  const objectiveRefsById = new Map<string, AuthoritativeObjectiveRef[]>();
  const topicsByObjectiveId = new Map<string, Set<string>>();
  const objectivesByTopicId = new Map<string, AuthoritativeObjectiveRef[]>();
  const unresolvedRepositoryRelationships: Array<{ objectiveId: string; reason: string }> = [];

  for (const topic of topics) {
    if (!topic?.id || !topic.id.trim()) {
      for (const obj of topic?.objectives || []) {
        if (obj?.id) {
          unresolvedRepositoryRelationships.push({
            objectiveId: obj.id,
            reason: 'Objective lacks a valid parent topicId in the curriculum repository.'
          });
        }
      }
      continue;
    }
    validTopicIds.add(topic.id);
    topicById.set(topic.id, topic);
    const topicObjs: AuthoritativeObjectiveRef[] = [];

    for (const obj of topic.objectives || []) {
      if (!obj?.id) continue;
      validObjectiveIds.add(obj.id);
      const ref: AuthoritativeObjectiveRef = {
        objectiveId: obj.id,
        topicId: topic.id,
        topicTitle: topic.title,
        description: obj.description || '',
        keywords: extractSignificantTerms(`${topic.title} ${obj.description || ''}`)
      };
      if (!objectiveById.has(obj.id)) {
        objectiveById.set(obj.id, ref);
      }
      const existingRefs = objectiveRefsById.get(obj.id) || [];
      if (!existingRefs.some(r => r.topicId === topic.id)) {
        existingRefs.push(ref);
        objectiveRefsById.set(obj.id, existingRefs);
      }
      const topicSet = topicsByObjectiveId.get(obj.id) || new Set<string>();
      topicSet.add(topic.id);
      topicsByObjectiveId.set(obj.id, topicSet);
      topicObjs.push(ref);
    }

    objectivesByTopicId.set(topic.id, topicObjs);
  }

  return {
    validTopicIds,
    validObjectiveIds,
    topicById,
    objectiveById,
    objectiveRefsById,
    topicsByObjectiveId,
    objectivesByTopicId,
    unresolvedRepositoryRelationships
  };
}

/**
 * Resolves the authoritative objective reference matching a chapter's assigned topics.
 * Correctly handles objectives shared across multiple topics without overwriting earlier topic links.
 */
function resolveObjectiveRefForChapter(
  index: CurriculumRelationshipIndex,
  objectiveId: string,
  chapterTopicSet: Set<string>,
  preferredTopicId?: string | null
): AuthoritativeObjectiveRef | null {
  const refs = index.objectiveRefsById.get(objectiveId);
  if (!refs || refs.length === 0) return null;
  if (preferredTopicId && chapterTopicSet.has(preferredTopicId)) {
    const exact = refs.find(r => r.topicId === preferredTopicId);
    if (exact) return exact;
  }
  const inChapter = refs.find(r => chapterTopicSet.has(r.topicId));
  return inChapter || null;
}

export interface OutlineValidationChapterInput {
  chapterNumber: number;
  title: string;
  summary: string;
  introductoryExplanation?: string;
  topicIds: string[];
  learningObjectiveIds: string[];
  learningObjectives: string[];
}

export interface OutlineIntegrityValidationResult {
  normalizedChapters: OutlineValidationChapterInput[];
  fabricatedTopicIds: string[];
  fabricatedObjectiveIds: string[];
  wrongChapterObjectiveIds: Array<{
    chapterNumber: number;
    objectiveId: string;
    expectedTopicId: string;
    chapterTopicIds: string[];
  }>;
  uncoveredTopicIds: string[];
  uncoveredObjectiveIds: string[];
}

/**
 * Validates AI-generated outline chapters strictly against the authoritative curriculum graph.
 * - Rejects/flags fabricated topic IDs and objective IDs.
 * - Supports objectives legitimately shared across multiple topics while rejecting cross-topic mismatches.
 * - Never invents IDs or assigns cross-topic objectives silently.
 */
export function validateAndGroundOutlineChapters(
  rawChapters: OutlineValidationChapterInput[],
  index: CurriculumRelationshipIndex
): OutlineIntegrityValidationResult {
  const fabricatedTopicIds = new Set<string>();
  const fabricatedObjectiveIds = new Set<string>();
  const wrongChapterObjectiveIds: OutlineIntegrityValidationResult['wrongChapterObjectiveIds'] = [];
  const coveredTopicIds = new Set<string>();
  const coveredObjectiveIds = new Set<string>();

  const normalizedChapters: OutlineValidationChapterInput[] = [];

  for (let idx = 0; idx < rawChapters.length; idx += 1) {
    const ch = rawChapters[idx];
    const chapterNumber = Number(ch.chapterNumber || idx + 1);
    const rawTopicIds = Array.isArray(ch.topicIds) ? ch.topicIds.map(String).filter(Boolean) : [];
    const validChapterTopicIds: string[] = [];

    for (const tid of rawTopicIds) {
      if (index.validTopicIds.has(tid)) {
        if (!validChapterTopicIds.includes(tid)) {
          validChapterTopicIds.push(tid);
        }
        coveredTopicIds.add(tid);
      } else {
        fabricatedTopicIds.add(tid);
      }
    }

    const chapterTopicSet = new Set(validChapterTopicIds);
    const rawObjIds = Array.isArray(ch.learningObjectiveIds)
      ? ch.learningObjectiveIds.map(String).filter(Boolean)
      : [];
    const verifiedObjIds: string[] = [];

    for (const oid of rawObjIds) {
      const refs = index.objectiveRefsById.get(oid);
      if (!refs || refs.length === 0) {
        fabricatedObjectiveIds.add(oid);
        continue;
      }
      const matchedRef = resolveObjectiveRefForChapter(index, oid, chapterTopicSet);
      if (!matchedRef) {
        wrongChapterObjectiveIds.push({
          chapterNumber,
          objectiveId: oid,
          expectedTopicId: refs.map(r => r.topicId).join(', '),
          chapterTopicIds: validChapterTopicIds
        });
        continue;
      }
      if (!verifiedObjIds.includes(oid)) {
        verifiedObjIds.push(oid);
        coveredObjectiveIds.add(oid);
      }
    }

    // Include authoritative objectives for the chapter's assigned topics if the model omitted some
    for (const tid of validChapterTopicIds) {
      for (const ref of index.objectivesByTopicId.get(tid) || []) {
        if (!verifiedObjIds.includes(ref.objectiveId)) {
          verifiedObjIds.push(ref.objectiveId);
          coveredObjectiveIds.add(ref.objectiveId);
        }
      }
    }

    const authoritativeDescriptions = verifiedObjIds
      .map(oid => resolveObjectiveRefForChapter(index, oid, chapterTopicSet)?.description || index.objectiveById.get(oid)?.description)
      .filter((d): d is string => Boolean(d));

    normalizedChapters.push({
      chapterNumber,
      title: String(ch.title || `Chapter ${chapterNumber}`).trim(),
      summary: String(ch.summary || '').trim(),
      introductoryExplanation: ch.introductoryExplanation ? String(ch.introductoryExplanation).trim() : '',
      topicIds: validChapterTopicIds,
      learningObjectiveIds: verifiedObjIds,
      learningObjectives:
        authoritativeDescriptions.length > 0
          ? authoritativeDescriptions
          : Array.isArray(ch.learningObjectives)
            ? ch.learningObjectives.map(String).filter(Boolean)
            : []
    });
  }

  const uncoveredTopicIds = Array.from(index.validTopicIds).filter(id => !coveredTopicIds.has(id));
  const uncoveredObjectiveIds = Array.from(index.validObjectiveIds).filter(id => !coveredObjectiveIds.has(id));

  return {
    normalizedChapters,
    fabricatedTopicIds: Array.from(fabricatedTopicIds),
    fabricatedObjectiveIds: Array.from(fabricatedObjectiveIds),
    wrongChapterObjectiveIds,
    uncoveredTopicIds,
    uncoveredObjectiveIds
  };
}

export interface GeneratedSectionAttributionInput {
  id: string;
  sectionNumber: number;
  title: string;
  contentMarkdown: string;
  examples?: Array<{ title: string; problem: string; solution: string }>;
  keyVocabulary?: Array<{ term: string; definition: string }>;
  topicIds?: string[];
  learningObjectiveIds?: string[];
}

export interface ResolvedSectionMapping {
  sectionId: string;
  topicId: string;
  learningObjectiveId: string;
  mappingStrength: 'primary' | 'supporting';
  attributionSource: 'explicit_model' | 'content_verified';
}

export interface SectionMappingResolutionResult {
  mappings: ResolvedSectionMapping[];
  fabricatedObjectiveIds: string[];
  fabricatedTopicIds: string[];
  wrongChapterObjectiveIds: string[];
  unattributedChapterObjectiveIds: string[];
}

function buildSectionCorpus(section: {
  title: string;
  contentMarkdown: string;
  examples?: Array<{ title: string; problem: string; solution: string }>;
  keyVocabulary?: Array<{ term: string; definition: string }>;
}): string {
  const parts = [
    section.title || '',
    section.contentMarkdown || '',
    ...(section.examples || []).map(e => `${e.title || ''} ${e.problem || ''} ${e.solution || ''}`),
    ...(section.keyVocabulary || []).map(v => `${v.term || ''} ${v.definition || ''}`)
  ];
  return parts.join(' ').toLowerCase();
}

function computeKeywordMatchRatio(corpusLower: string, keywords: string[]): number {
  if (keywords.length === 0) return 0;
  let hits = 0;
  for (const kw of keywords) {
    if (corpusLower.includes(kw)) hits += 1;
  }
  return hits / keywords.length;
}

/**
 * Resolves authoritative (sectionId, topicId, learningObjectiveId) mappings for a chapter's sections.
 * Eliminates the broken `topicId: chapter.topicIds[0] || null` pattern by looking up each objective's
 * true authoritative topicId(s) in the curriculum graph (including shared multi-topic objectives)
 * and matching sections substantively.
 */
export function resolveVerifiedSectionObjectiveMappings(
  chapter: Pick<CentralTextbookChapterRecord, 'id' | 'topicIds' | 'learningObjectiveIds'>,
  sections: GeneratedSectionAttributionInput[],
  index: CurriculumRelationshipIndex
): SectionMappingResolutionResult {
  const chapterTopicSet = new Set((chapter.topicIds || []).filter(tid => index.validTopicIds.has(tid)));
  const chapterObjectiveRefs: AuthoritativeObjectiveRef[] = [];
  const seenObjTopic = new Set<string>();

  for (const oid of chapter.learningObjectiveIds || []) {
    const refs = (index.objectiveRefsById.get(oid) || []).filter(r => chapterTopicSet.has(r.topicId));
    for (const ref of refs) {
      const key = `${ref.topicId}::${ref.objectiveId}`;
      if (!seenObjTopic.has(key)) {
        seenObjTopic.add(key);
        chapterObjectiveRefs.push(ref);
      }
    }
  }
  for (const tid of chapterTopicSet) {
    for (const ref of index.objectivesByTopicId.get(tid) || []) {
      const key = `${ref.topicId}::${ref.objectiveId}`;
      if (!seenObjTopic.has(key)) {
        seenObjTopic.add(key);
        chapterObjectiveRefs.push(ref);
      }
    }
  }

  const mappings: ResolvedSectionMapping[] = [];
  const mappingDedup = new Set<string>();
  const fabricatedObjectiveIds = new Set<string>();
  const fabricatedTopicIds = new Set<string>();
  const wrongChapterObjectiveIds = new Set<string>();
  const attributedObjectiveTopics = new Set<string>();
  const attributedObjectiveIds = new Set<string>();

  const addMapping = (m: ResolvedSectionMapping) => {
    const key = `${m.sectionId}::${m.topicId}::${m.learningObjectiveId}`;
    if (mappingDedup.has(key)) return;
    mappingDedup.add(key);
    mappings.push(m);
    attributedObjectiveTopics.add(`${m.topicId}::${m.learningObjectiveId}`);
    attributedObjectiveIds.add(m.learningObjectiveId);
  };

  const sectionCorpora = sections.map(sec => ({
    section: sec,
    corpus: buildSectionCorpus(sec),
    wordCount: countWords(sec.contentMarkdown)
  }));

  // 1. Validate explicit section-level topic/objective attributions from the AI output
  for (const { section, wordCount } of sectionCorpora) {
    const sectionValidTopics = new Set<string>();
    for (const tid of section.topicIds || []) {
      if (!index.validTopicIds.has(tid)) {
        fabricatedTopicIds.add(tid);
      } else if (chapterTopicSet.has(tid)) {
        sectionValidTopics.add(tid);
      }
    }
    for (const oid of section.learningObjectiveIds || []) {
      const refs = index.objectiveRefsById.get(oid);
      if (!refs || refs.length === 0) {
        fabricatedObjectiveIds.add(oid);
        continue;
      }
      const preferredTopicId = refs.find(r => sectionValidTopics.has(r.topicId))?.topicId ?? null;
      const matchedRef = resolveObjectiveRefForChapter(index, oid, chapterTopicSet, preferredTopicId);
      if (!matchedRef) {
        wrongChapterObjectiveIds.add(oid);
        continue;
      }
      if (wordCount >= 15) {
        addMapping({
          sectionId: section.id,
          topicId: matchedRef.topicId,
          learningObjectiveId: matchedRef.objectiveId,
          mappingStrength: wordCount >= 40 ? 'primary' : 'supporting',
          attributionSource: 'explicit_model'
        });
      }
    }
  }

  // 2. For any chapter objective-topic pair not yet explicitly attributed, match strictly to sections with real textual evidence
  for (const ref of chapterObjectiveRefs) {
    const pairKey = `${ref.topicId}::${ref.objectiveId}`;
    if (attributedObjectiveTopics.has(pairKey)) continue;

    let bestMatch: { sectionId: string; ratio: number; wordCount: number } | null = null;
    for (const { section, corpus, wordCount } of sectionCorpora) {
      if (wordCount < 15) continue;
      const ratio = computeKeywordMatchRatio(corpus, ref.keywords);
      if (ratio >= 0.25 && (!bestMatch || ratio > bestMatch.ratio)) {
        bestMatch = { sectionId: section.id, ratio, wordCount };
      }
    }

    if (bestMatch) {
      addMapping({
        sectionId: bestMatch.sectionId,
        topicId: ref.topicId,
        learningObjectiveId: ref.objectiveId,
        mappingStrength: bestMatch.ratio >= 0.45 && bestMatch.wordCount >= 40 ? 'primary' : 'supporting',
        attributionSource: 'content_verified'
      });
    } else if (sectionCorpora.length === 1 && sectionCorpora[0].wordCount >= 40 && chapterTopicSet.size === 1) {
      // Single-topic, single-substantive-section chapter fallback using authoritative topicId
      addMapping({
        sectionId: sectionCorpora[0].section.id,
        topicId: ref.topicId,
        learningObjectiveId: ref.objectiveId,
        mappingStrength: 'supporting',
        attributionSource: 'content_verified'
      });
    }
  }

  const unattributedChapterObjectiveIds = Array.from(
    new Set(
      chapterObjectiveRefs
        .map(r => r.objectiveId)
        .filter(oid => !attributedObjectiveIds.has(oid))
    )
  );

  return {
    mappings,
    fabricatedObjectiveIds: Array.from(fabricatedObjectiveIds),
    fabricatedTopicIds: Array.from(fabricatedTopicIds),
    wrongChapterObjectiveIds: Array.from(wrongChapterObjectiveIds),
    unattributedChapterObjectiveIds
  };
}

export interface SubstantiveCoverageEvaluation {
  totalRequiredTopics: number;
  topicsIncludedInOutline: number;
  topicsCoveredBySections: number;
  totalLearningObjectives: number;
  objectivesAssignedToChapters: number;
  objectivesAddressedBySections: number;
  objectivesVerified: number;
  objectivesPartiallyAddressed: number;
  objectivesMissing: number;
  coveragePercentage: number;
  missingRequirements: string[];
  breakdown: CentralTextbookCoverageBreakdown;
}

/**
 * Evaluates true curriculum coverage distinguishing outline-only presence from substantive
 * section-level content coverage and independently verified objective alignment.
 */
export function evaluateSubstantiveCurriculumCoverage(
  textbook: Pick<CentralTextbookDetail, 'chapters' | 'objectiveMappings'>,
  requiredTopics: CurriculumTopicRecord[],
  options: { targetChapterId?: string } = {}
): SubstantiveCoverageEvaluation {
  const index = buildCurriculumRelationshipIndex(requiredTopics);
  const chapters = options.targetChapterId
    ? textbook.chapters.filter(c => c.id === options.targetChapterId)
    : textbook.chapters;

  const sectionById = new Map<string, { section: CentralTextbookSectionRecord; chapter: CentralTextbookChapterRecord; corpus: string; wordCount: number }>();
  const chapterById = new Map<string, CentralTextbookChapterRecord>();

  const outlineTopicIds = new Set<string>();
  const assignedObjectiveIds = new Set<string>();
  const fabricatedTopicIds = new Set<string>();
  const fabricatedObjectiveIds = new Set<string>();
  const wrongChapterObjectiveMappings: CentralTextbookCoverageBreakdown['wrongChapterObjectiveMappings'] = [];

  for (const ch of chapters) {
    chapterById.set(ch.id, ch);
    const chTopicSet = new Set<string>();
    for (const tid of ch.topicIds || []) {
      if (index.validTopicIds.has(tid)) {
        outlineTopicIds.add(tid);
        chTopicSet.add(tid);
      } else {
        fabricatedTopicIds.add(tid);
      }
    }
    for (const oid of ch.learningObjectiveIds || []) {
      const refs = index.objectiveRefsById.get(oid);
      if (!refs || refs.length === 0) {
        fabricatedObjectiveIds.add(oid);
      } else {
        assignedObjectiveIds.add(oid);
        if (chTopicSet.size > 0 && !resolveObjectiveRefForChapter(index, oid, chTopicSet)) {
          wrongChapterObjectiveMappings.push({
            chapterId: ch.id,
            objectiveId: oid,
            expectedTopicId: refs.map(r => r.topicId).join(', '),
            chapterTopicIds: Array.from(chTopicSet)
          });
        }
      }
    }
    for (const sec of ch.sections || []) {
      sectionById.set(sec.id, {
        section: sec,
        chapter: ch,
        corpus: buildSectionCorpus(sec),
        wordCount: countWords(sec.contentMarkdown)
      });
    }
  }

  const scopedMappings: CentralTextbookObjectiveMapping[] = options.targetChapterId
    ? (textbook.objectiveMappings || []).filter(m => m.chapterId === options.targetChapterId)
    : (textbook.objectiveMappings || []);

  const sectionAddressedObjectiveIds = new Set<string>();
  const verifiedObjectiveIds = new Set<string>();
  const partiallyAddressedObjectiveIds = new Set<string>();
  const contentCoveredTopicIds = new Set<string>();

  for (const mapping of scopedMappings) {
    const refs = index.objectiveRefsById.get(mapping.learningObjectiveId);
    if (!refs || refs.length === 0) {
      fabricatedObjectiveIds.add(mapping.learningObjectiveId);
      continue;
    }

    const chapter = chapterById.get(mapping.chapterId);
    const chTopicSet = new Set(chapter?.topicIds || []);
    const validTopicIdsForObj = index.topicsByObjectiveId.get(mapping.learningObjectiveId) || new Set<string>();

    if (chapter && chTopicSet.size > 0 && !resolveObjectiveRefForChapter(index, mapping.learningObjectiveId, chTopicSet, mapping.topicId)) {
      wrongChapterObjectiveMappings.push({
        chapterId: mapping.chapterId,
        objectiveId: mapping.learningObjectiveId,
        expectedTopicId: refs.map(r => r.topicId).join(', '),
        chapterTopicIds: chapter.topicIds
      });
      continue;
    }

    const secEntry = mapping.sectionId ? sectionById.get(mapping.sectionId) : undefined;
    if (!secEntry || secEntry.wordCount < 15) {
      // A mapping pointing to an empty or non-existent section does NOT count as covered content
      continue;
    }

    const resolvedRef =
      (chapter && chTopicSet.size > 0
        ? resolveObjectiveRefForChapter(index, mapping.learningObjectiveId, chTopicSet, mapping.topicId)
        : null) ||
      (mapping.topicId ? refs.find(r => r.topicId === mapping.topicId) : null) ||
      refs[0];

    sectionAddressedObjectiveIds.add(resolvedRef.objectiveId);
    const ratio = computeKeywordMatchRatio(secEntry.corpus, resolvedRef.keywords);
    const hasSubstantiveBody = secEntry.wordCount >= 40;
    const topicIdMatches = !mapping.topicId || validTopicIdsForObj.has(mapping.topicId);

    if (hasSubstantiveBody && topicIdMatches && (ratio >= 0.25 || resolvedRef.keywords.length === 0)) {
      verifiedObjectiveIds.add(resolvedRef.objectiveId);
      contentCoveredTopicIds.add(resolvedRef.topicId);
    } else {
      partiallyAddressedObjectiveIds.add(resolvedRef.objectiveId);
    }
  }

  // Also check if a topic's objectives were verified purely via chapter sections + exercises when mappings are absent
  for (const ch of chapters) {
    if ((ch.sections || []).length === 0) continue;
    const substantiveSections = ch.sections.filter(s => countWords(s.contentMarkdown) >= 40);
    if (substantiveSections.length === 0) continue;
    const chapterCorpus = substantiveSections.map(s => buildSectionCorpus(s)).join(' ');
    const chTopicSet = new Set(ch.topicIds || []);
    for (const oid of ch.learningObjectiveIds || []) {
      const ref =
        chTopicSet.size > 0
          ? resolveObjectiveRefForChapter(index, oid, chTopicSet)
          : index.objectiveById.get(oid) || null;
      if (!ref) continue;
      if (verifiedObjectiveIds.has(oid) || sectionAddressedObjectiveIds.has(oid)) continue;
      const ratio = computeKeywordMatchRatio(chapterCorpus, ref.keywords);
      if (ratio >= 0.4) {
        sectionAddressedObjectiveIds.add(oid);
        partiallyAddressedObjectiveIds.add(oid);
      }
    }
  }

  // Ensure verified objectives are excluded from partiallyAddressed
  for (const vid of verifiedObjectiveIds) {
    partiallyAddressedObjectiveIds.delete(vid);
  }

  const allRequiredTopicIds = Array.from(index.validTopicIds);
  const allRequiredObjectiveIds = Array.from(index.validObjectiveIds);
  const missingTopicIds = allRequiredTopicIds.filter(tid => !contentCoveredTopicIds.has(tid));
  const missingObjectiveIds = allRequiredObjectiveIds.filter(
    oid => !verifiedObjectiveIds.has(oid) && !partiallyAddressedObjectiveIds.has(oid)
  );

  const missingRequirements: string[] = [];
  for (const unresolved of index.unresolvedRepositoryRelationships) {
    missingRequirements.push(`Unresolved curriculum repository relationship (${unresolved.objectiveId}): ${unresolved.reason}`);
  }
  for (const tid of missingTopicIds) {
    const t = index.topicById.get(tid);
    missingRequirements.push(`Uncovered curriculum topic: ${t?.title || tid} (${tid})`);
  }
  for (const oid of missingObjectiveIds) {
    const o = index.objectiveById.get(oid);
    missingRequirements.push(`Uncovered learning objective: ${o?.description || oid} (${oid})`);
  }
  for (const oid of partiallyAddressedObjectiveIds) {
    const o = index.objectiveById.get(oid);
    missingRequirements.push(`Partially addressed learning objective (needs deeper content or verification): ${o?.description || oid} (${oid})`);
  }
  for (const mismatch of wrongChapterObjectiveMappings) {
    missingRequirements.push(
      `Wrong-chapter objective mapping: objective ${mismatch.objectiveId} belongs to topic ${mismatch.expectedTopicId}, not chapter ${mismatch.chapterId}`
    );
  }

  const totalRequiredTopics = allRequiredTopicIds.length;
  const totalLearningObjectives = allRequiredObjectiveIds.length;
  const coveragePercentage =
    totalLearningObjectives > 0
      ? Number(((verifiedObjectiveIds.size / totalLearningObjectives) * 100).toFixed(2))
      : totalRequiredTopics > 0
        ? Number(((contentCoveredTopicIds.size / totalRequiredTopics) * 100).toFixed(2))
        : 0;

  return {
    totalRequiredTopics,
    topicsIncludedInOutline: outlineTopicIds.size,
    topicsCoveredBySections: contentCoveredTopicIds.size,
    totalLearningObjectives,
    objectivesAssignedToChapters: assignedObjectiveIds.size,
    objectivesAddressedBySections: sectionAddressedObjectiveIds.size,
    objectivesVerified: verifiedObjectiveIds.size,
    objectivesPartiallyAddressed: partiallyAddressedObjectiveIds.size,
    objectivesMissing: missingObjectiveIds.length,
    coveragePercentage,
    missingRequirements,
    breakdown: {
      outlineTopicIds: Array.from(outlineTopicIds),
      contentCoveredTopicIds: Array.from(contentCoveredTopicIds),
      missingTopicIds,
      assignedObjectiveIds: Array.from(assignedObjectiveIds),
      sectionAddressedObjectiveIds: Array.from(sectionAddressedObjectiveIds),
      verifiedObjectiveIds: Array.from(verifiedObjectiveIds),
      partiallyAddressedObjectiveIds: Array.from(partiallyAddressedObjectiveIds),
      missingObjectiveIds,
      fabricatedObjectiveIds: Array.from(fabricatedObjectiveIds),
      fabricatedTopicIds: Array.from(fabricatedTopicIds),
      wrongChapterObjectiveMappings
    }
  };
}
