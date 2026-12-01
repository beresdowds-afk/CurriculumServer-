import crypto from 'node:crypto';
import type {
  AssessmentUniquenessTier,
  QuestionOptionItem
} from '../../packages/shared-types/src/assessmentGeneration';
import type {
  AssessmentCompositionEvaluationResult,
  QuestionFingerprint,
  StoredAnonymizedAssessmentFingerprint,
  StoredAnonymizedQuestionFingerprint,
  UniquenessEvaluationResult,
  UniquenessThresholds
} from './assessmentTypes';

const VECTOR_DIMENSIONS = 256;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with',
  'from', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'that',
  'this', 'these', 'those', 'as', 'if', 'into', 'which', 'what', 'who', 'whom',
  'whose', 'when', 'where', 'why', 'how', 'following', 'below', 'above', 'given'
]);

// Common personal names frequently swapped in cloned word problems
const COMMON_ENTITY_NAMES = new Set([
  'ade', 'bola', 'chidi', 'emeka', 'fatima', 'grace', 'hassan', 'ibrahim', 'john',
  'kemi', 'luka', 'mary', 'musa', 'ngozi', 'obi', 'olu', 'peter', 'sadiq', 'tunde',
  'uche', 'yusuf', 'zainab', 'amina', 'blessing', 'chioma', 'david', 'esther',
  'samuel', 'sarah', 'michael', 'daniel', 'ruth', 'joy', 'paul', 'james', 'ahmed',
  'aisha', 'chinedu', 'funke', 'ifeanyi', 'jide', 'kunle', 'nkechi', 'segun', 'sola'
]);

export const UNIQUENESS_THRESHOLDS_BY_TIER: Record<AssessmentUniquenessTier, UniquenessThresholds> = {
  high_stakes_exam: {
    maxCrossSchoolShingleJaccard: 0.45,
    maxWithinSchoolShingleJaccard: 0.50,
    maxCrossSchoolSemanticCosine: 0.78,
    maxWithinSchoolSemanticCosine: 0.80,
    rejectCrossSchoolSkeletonMatch: true,
    rejectWithinSchoolSkeletonMatch: true,
    maxAssessmentQuestionOverlap: 0.15,
    maxAssessmentSkeletonOverlap: 0.25,
    maxAssessmentCentroidCosine: 0.80
  },
  continuous_assessment: {
    maxCrossSchoolShingleJaccard: 0.52,
    maxWithinSchoolShingleJaccard: 0.58,
    maxCrossSchoolSemanticCosine: 0.82,
    maxWithinSchoolSemanticCosine: 0.84,
    rejectCrossSchoolSkeletonMatch: true,
    rejectWithinSchoolSkeletonMatch: true,
    maxAssessmentQuestionOverlap: 0.20,
    maxAssessmentSkeletonOverlap: 0.30,
    maxAssessmentCentroidCosine: 0.83
  },
  classroom_test: {
    maxCrossSchoolShingleJaccard: 0.55,
    maxWithinSchoolShingleJaccard: 0.62,
    maxCrossSchoolSemanticCosine: 0.84,
    maxWithinSchoolSemanticCosine: 0.86,
    rejectCrossSchoolSkeletonMatch: true,
    rejectWithinSchoolSkeletonMatch: true,
    maxAssessmentQuestionOverlap: 0.25,
    maxAssessmentSkeletonOverlap: 0.35,
    maxAssessmentCentroidCosine: 0.85
  },
  question_bank_practice: {
    maxCrossSchoolShingleJaccard: 0.62,
    maxWithinSchoolShingleJaccard: 0.68,
    maxCrossSchoolSemanticCosine: 0.86,
    maxWithinSchoolSemanticCosine: 0.88,
    rejectCrossSchoolSkeletonMatch: true,
    rejectWithinSchoolSkeletonMatch: true,
    maxAssessmentQuestionOverlap: 0.30,
    maxAssessmentSkeletonOverlap: 0.40,
    maxAssessmentCentroidCosine: 0.88
  }
};

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Canonical stem + option normalization for exact and formatting-insensitive duplicate detection.
 */
export function normalizeCanonicalQuestionText(
  stem: string,
  options?: QuestionOptionItem[] | null
): string {
  const cleanedStem = stem
    .toLowerCase()
    .replace(/\$+/g, '')
    .replace(/[“”‘’'"`]/g, '')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/[–—]/g, '-')
    .replace(/[^a-z0-9+\-*/=^().% ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!options || options.length === 0) {
    return cleanedStem;
  }

  const normalizedOpts = options
    .map(o =>
      String(o.text || '')
        .toLowerCase()
        .replace(/[^a-z0-9+\-*/=^().% ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean)
    .sort()
    .join('|');

  return `${cleanedStem}::opts:${normalizedOpts}`;
}

/**
 * Structural skeleton normalizer:
 * Strips numbers, currency figures, single-letter algebraic variables, and common names
 * so two schools do not receive templated clones (e.g., "Solve 2x + 4 = 10" vs "Solve 3y + 6 = 15"
 * or "Ada bought 5 pens for ₦200" vs "Musa bought 7 pens for ₦350").
 */
export function buildStructuralSkeleton(stem: string): string {
  const lowered = stem
    .toLowerCase()
    .replace(/[₦$£€]/g, ' <cur> ')
    .replace(/\b\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?\b/g, ' <num> ')
    .replace(/([+\-*/=^()])/g, ' $1 ')
    .replace(/[^a-z0-9<>+\-*/=^() ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = lowered.split(' ').filter(Boolean).map(tok => {
    if (tok === '<num>' || tok === '<cur>') return tok;
    if (/^[a-z]$/.test(tok) && tok !== 'a') return '<var>';
    if (COMMON_ENTITY_NAMES.has(tok)) return '<person>';
    if (STOP_WORDS.has(tok)) return '';
    // Light stemmer for plurals / tense variations
    if (tok.length > 5 && tok.endsWith('ing')) return tok.slice(0, -3);
    if (tok.length > 4 && tok.endsWith('ed')) return tok.slice(0, -2);
    if (tok.length > 4 && tok.endsWith('es')) return tok.slice(0, -2);
    if (tok.length > 3 && tok.endsWith('s') && !tok.endsWith('ss')) return tok.slice(0, -1);
    return tok;
  }).filter(Boolean);

  return tokens.join(' ');
}

/**
 * Builds privacy-preserving hashed word 3-grams and character 5-grams (no raw text persisted).
 */
export function buildHashedShingles(stem: string): string[] {
  const normalized = stem
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const shingles = new Set<string>();
  const words = normalized.split(' ').filter(w => w.length > 1 && !STOP_WORDS.has(w));

  // Word bigrams & trigrams
  for (let i = 0; i < words.length; i += 1) {
    if (i + 1 < words.length) {
      shingles.add(sha256Hex(`w2:${words[i]}_${words[i + 1]}`).slice(0, 16));
    }
    if (i + 2 < words.length) {
      shingles.add(sha256Hex(`w3:${words[i]}_${words[i + 1]}_${words[i + 2]}`).slice(0, 16));
    }
  }

  // Character 5-grams on compact text (catches paraphrase & punctuation tweaks)
  const compact = words.join('_');
  const step = compact.length > 120 ? 3 : 2;
  for (let i = 0; i + 5 <= compact.length && shingles.size < 96; i += step) {
    shingles.add(sha256Hex(`c5:${compact.slice(i, i + 5)}`).slice(0, 16));
  }

  return Array.from(shingles);
}

/**
 * Deterministic 256-dim signed feature-hashing lexical-semantic unit vector.
 * Works reliably in PostgreSQL without requiring pgvector and is combined with
 * Gemini embedding vectors when live embedding API is available.
 */
export function buildDeterministicSemanticVector(stem: string, topicId = ''): number[] {
  const vec = new Float64Array(VECTOR_DIMENSIONS);
  const normalized = stem
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = normalized
    .split(' ')
    .filter(w => w.length > 1 && !STOP_WORDS.has(w))
    .map(w => {
      if (/^\d+$/.test(w)) return '<num>';
      if (COMMON_ENTITY_NAMES.has(w)) return '<person>';
      if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
      return w;
    });

  const addFeature = (feat: string, weight: number) => {
    const digest = crypto.createHash('sha256').update(feat).digest();
    const bucket = digest.readUInt16BE(0) % VECTOR_DIMENSIONS;
    const sign = (digest[2] & 1) === 0 ? 1 : -1;
    vec[bucket] += sign * weight;
  };

  for (let i = 0; i < words.length; i += 1) {
    addFeature(`t1:${words[i]}`, 1.0);
    if (i + 1 < words.length) {
      addFeature(`t2:${words[i]}_${words[i + 1]}`, 1.5);
    }
    if (words[i].length >= 4) {
      for (let c = 0; c + 4 <= words[i].length; c += 1) {
        addFeature(`sub:${words[i].slice(c, c + 4)}`, 0.35);
      }
    }
  }
  if (topicId) {
    addFeature(`topic:${topicId.toLowerCase()}`, 0.25);
  }

  let normSq = 0;
  for (let i = 0; i < VECTOR_DIMENSIONS; i += 1) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  const result: number[] = new Array(VECTOR_DIMENSIONS);
  for (let i = 0; i < VECTOR_DIMENSIONS; i += 1) {
    result[i] = norm > 0 ? Number((vec[i] / norm).toFixed(5)) : 0;
  }
  return result;
}

export function computeJaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function computeCosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

export function computeCentroidVector(vectors: readonly number[][]): number[] {
  if (vectors.length === 0) return [];
  const dim = vectors[0].length;
  if (dim === 0) return [];
  const sum = new Float64Array(dim);
  let validCount = 0;
  for (const v of vectors) {
    if (v.length !== dim) continue;
    validCount += 1;
    for (let i = 0; i < dim; i += 1) {
      sum[i] += v[i];
    }
  }
  if (validCount === 0) return [];
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    sum[i] /= validCount;
    normSq += sum[i] * sum[i];
  }
  const norm = Math.sqrt(normSq);
  const out: number[] = new Array(dim);
  for (let i = 0; i < dim; i += 1) {
    out[i] = norm > 0 ? Number((sum[i] / norm).toFixed(5)) : 0;
  }
  return out;
}

export function buildQuestionFingerprint(params: {
  stem: string;
  options?: QuestionOptionItem[] | null;
  topicId?: string;
  externalEmbedding?: { vector: number[]; model: string } | null;
}): QuestionFingerprint {
  const canonicalText = normalizeCanonicalQuestionText(params.stem, params.options);
  const skeletonText = buildStructuralSkeleton(params.stem);
  const shingleHashes = buildHashedShingles(params.stem);
  const semanticVector =
    params.externalEmbedding && params.externalEmbedding.vector.length > 0
      ? params.externalEmbedding.vector
      : buildDeterministicSemanticVector(params.stem, params.topicId);

  return {
    canonicalHash: sha256Hex(canonicalText),
    skeletonHash: sha256Hex(skeletonText),
    shingleHashes,
    semanticVector,
    embeddingModel:
      params.externalEmbedding && params.externalEmbedding.vector.length > 0
        ? params.externalEmbedding.model
        : 'lexical_hash_v1'
  };
}

/**
 * Evaluates whether a candidate question is genuinely unique against:
 *   1. Other questions accepted in the same generation batch
 *   2. Within-school historical question bank & assessments
 *   3. Cross-school anonymized fingerprints (NEVER exposes another school's text or identity)
 */
export function evaluateQuestionUniqueness(params: {
  candidate: QuestionFingerprint;
  existingFingerprints: readonly StoredAnonymizedQuestionFingerprint[];
  batchFingerprints: readonly QuestionFingerprint[];
  tier: AssessmentUniquenessTier;
  allowAuthorizedReuseCanonicalHashes?: ReadonlySet<string>;
}): UniquenessEvaluationResult {
  const thresholds = UNIQUENESS_THRESHOLDS_BY_TIER[params.tier];

  // 1. Check within current generation batch first
  for (const peer of params.batchFingerprints) {
    if (peer.canonicalHash === params.candidate.canonicalHash) {
      return {
        unique: false,
        scope: 'within_batch',
        reason: 'exact_canonical_duplicate',
        similarityScore: 1
      };
    }
    if (peer.skeletonHash === params.candidate.skeletonHash) {
      return {
        unique: false,
        scope: 'within_batch',
        reason: 'structural_skeleton_duplicate',
        similarityScore: 0.96
      };
    }
    const jaccard = computeJaccardSimilarity(params.candidate.shingleHashes, peer.shingleHashes);
    if (jaccard >= thresholds.maxWithinSchoolShingleJaccard) {
      return {
        unique: false,
        scope: 'within_batch',
        reason: 'near_duplicate_shingle_overlap',
        similarityScore: Number(jaccard.toFixed(4))
      };
    }
    if (peer.embeddingModel === params.candidate.embeddingModel) {
      const cosine = computeCosineSimilarity(params.candidate.semanticVector, peer.semanticVector);
      if (cosine >= thresholds.maxWithinSchoolSemanticCosine) {
        return {
          unique: false,
          scope: 'within_batch',
          reason: 'semantic_similarity_exceeded',
          similarityScore: Number(cosine.toFixed(4))
        };
      }
    }
  }

  let maxSimilaritySeen = 0;

  // 2. Check against stored cross-school and within-school anonymized fingerprints
  for (const stored of params.existingFingerprints) {
    const scope = stored.isSameTenant ? 'within_school' : 'cross_school';

    // Explicit authorized reuse only applies within the same school — NEVER cross-school
    if (
      stored.isSameTenant &&
      params.allowAuthorizedReuseCanonicalHashes?.has(params.candidate.canonicalHash)
    ) {
      continue;
    }

    if (stored.canonicalHash === params.candidate.canonicalHash) {
      return {
        unique: false,
        scope,
        reason: 'exact_canonical_duplicate',
        similarityScore: 1
      };
    }

    const rejectSkeleton = stored.isSameTenant
      ? thresholds.rejectWithinSchoolSkeletonMatch
      : thresholds.rejectCrossSchoolSkeletonMatch;
    if (rejectSkeleton && stored.skeletonHash === params.candidate.skeletonHash) {
      return {
        unique: false,
        scope,
        reason: 'structural_skeleton_duplicate',
        similarityScore: 0.95
      };
    }

    const jaccard = computeJaccardSimilarity(params.candidate.shingleHashes, stored.shingleHashes);
    if (jaccard > maxSimilaritySeen) maxSimilaritySeen = jaccard;
    const maxJaccard = stored.isSameTenant
      ? thresholds.maxWithinSchoolShingleJaccard
      : thresholds.maxCrossSchoolShingleJaccard;
    if (jaccard >= maxJaccard) {
      return {
        unique: false,
        scope,
        reason: 'near_duplicate_shingle_overlap',
        similarityScore: Number(jaccard.toFixed(4))
      };
    }

    if (
      stored.embeddingModel === params.candidate.embeddingModel &&
      stored.semanticVector.length === params.candidate.semanticVector.length
    ) {
      const cosine = computeCosineSimilarity(params.candidate.semanticVector, stored.semanticVector);
      if (cosine > maxSimilaritySeen) maxSimilaritySeen = cosine;
      const maxCosine = stored.isSameTenant
        ? thresholds.maxWithinSchoolSemanticCosine
        : thresholds.maxCrossSchoolSemanticCosine;
      if (cosine >= maxCosine) {
        return {
          unique: false,
          scope,
          reason: 'semantic_similarity_exceeded',
          similarityScore: Number(cosine.toFixed(4))
        };
      }
    }
  }

  return {
    unique: true,
    similarityScore: Number(maxSimilaritySeen.toFixed(4))
  };
}

/**
 * Evaluates whole-assessment composition similarity across schools and within the same school
 * so two schools studying the same subject/class/topic do not receive overlapping exam papers.
 */
export function evaluateAssessmentCompositionUniqueness(params: {
  questionFingerprints: readonly QuestionFingerprint[];
  existingAssessments: readonly StoredAnonymizedAssessmentFingerprint[];
  tier: AssessmentUniquenessTier;
}): AssessmentCompositionEvaluationResult {
  const thresholds = UNIQUENESS_THRESHOLDS_BY_TIER[params.tier];
  const candidateHashes = params.questionFingerprints.map(f => f.canonicalHash).sort();
  const candidateSkeletons = params.questionFingerprints.map(f => f.skeletonHash).sort();
  const candidateCompositionSha = sha256Hex(candidateHashes.join('|'));
  const candidateCentroid = computeCentroidVector(
    params.questionFingerprints.map(f => f.semanticVector)
  );

  let worstQOverlap = 0;
  let worstSkelOverlap = 0;
  let worstCentroid = 0;

  for (const existing of params.existingAssessments) {
    const scope = existing.isSameTenant ? 'within_school' : 'cross_school';
    if (existing.compositionSha256 === candidateCompositionSha) {
      return {
        unique: false,
        scope,
        reason: 'exact_composition_duplicate',
        questionOverlapRatio: 1,
        skeletonOverlapRatio: 1,
        centroidCosine: 1
      };
    }

    const qOverlap = computeJaccardSimilarity(candidateHashes, existing.questionHashes);
    const skelOverlap = computeJaccardSimilarity(candidateSkeletons, existing.skeletonHashes);
    const centroidCos =
      candidateCentroid.length > 0 && candidateCentroid.length === existing.centroidVector.length
        ? computeCosineSimilarity(candidateCentroid, existing.centroidVector)
        : 0;

    if (qOverlap > worstQOverlap) worstQOverlap = qOverlap;
    if (skelOverlap > worstSkelOverlap) worstSkelOverlap = skelOverlap;
    if (centroidCos > worstCentroid) worstCentroid = centroidCos;

    if (qOverlap >= thresholds.maxAssessmentQuestionOverlap) {
      return {
        unique: false,
        scope,
        reason: 'question_overlap_exceeded',
        questionOverlapRatio: Number(qOverlap.toFixed(4)),
        skeletonOverlapRatio: Number(skelOverlap.toFixed(4)),
        centroidCosine: Number(centroidCos.toFixed(4))
      };
    }
    if (skelOverlap >= thresholds.maxAssessmentSkeletonOverlap) {
      return {
        unique: false,
        scope,
        reason: 'skeleton_overlap_exceeded',
        questionOverlapRatio: Number(qOverlap.toFixed(4)),
        skeletonOverlapRatio: Number(skelOverlap.toFixed(4)),
        centroidCosine: Number(centroidCos.toFixed(4))
      };
    }
    if (!existing.isSameTenant && centroidCos >= thresholds.maxAssessmentCentroidCosine) {
      return {
        unique: false,
        scope,
        reason: 'semantic_centroid_overlap_exceeded',
        questionOverlapRatio: Number(qOverlap.toFixed(4)),
        skeletonOverlapRatio: Number(skelOverlap.toFixed(4)),
        centroidCosine: Number(centroidCos.toFixed(4))
      };
    }
  }

  return {
    unique: true,
    questionOverlapRatio: Number(worstQOverlap.toFixed(4)),
    skeletonOverlapRatio: Number(worstSkelOverlap.toFixed(4)),
    centroidCosine: Number(worstCentroid.toFixed(4))
  };
}
