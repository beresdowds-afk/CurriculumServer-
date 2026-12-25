import type {
  AssessmentExamBodyStandard,
  AssessmentUniquenessTier,
  MarkingRubricStep,
  QuestionOptionItem,
  SchoolAssessmentCategory,
  SchoolAssessmentQuestionType,
  TextbookGroundingReference
} from '../../packages/shared-types/src/assessmentGeneration';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
export type TenantPrincipal = VerifiedTenantPrincipal;

export type SchoolAssessmentErrorCode =
  | 'ASSESSMENT_PERSISTENCE_UNAVAILABLE'
  | 'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT'
  | 'GEMINI_UNAVAILABLE'
  | 'GEMINI_GENERATION_FAILED'
  | 'UNIQUENESS_EXHAUSTED'
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'IMMUTABLE_SNAPSHOT_VIOLATION'
  | 'CONFLICT'
  | 'JOB_CANCELLED'
  | 'SCOPE_AUTHORIZATION_REQUIRED'
  | 'UNAPPROVED_QUESTIONS_BLOCKED'
  | 'INELIGIBLE_QUESTIONS_BLOCKED'
  | 'AI_QUOTA_EXCEEDED'
  | 'SEPARATION_OF_DUTIES_VIOLATION';

export class SchoolAssessmentError extends Error {
  constructor(
    public readonly code: SchoolAssessmentErrorCode,
    message: string,
    public readonly statusCode: number,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'SchoolAssessmentError';
  }
}

export interface VerifiedAssessmentActor {
  tenant: TenantPrincipal;
  schoolId: string;
  applicationInstanceId: string;
  userId: string;
  role: string;
  permissions: Set<string>;
}

export interface RetrievedTextbookSection {
  sectionId: string;
  sectionNumber: number;
  title: string;
  contentMarkdown: string;
  examples: unknown[];
  workedSolutions: unknown[];
  practicalActivities: unknown[];
  keyVocabulary: string[];
  commonMisconceptions: string[];
}

export interface RetrievedTextbookChapter {
  chapterId: string;
  chapterNumber: number;
  title: string;
  summary: string;
  topicIds: string[];
  learningObjectiveIds: string[];
  sections: RetrievedTextbookSection[];
}

export interface RetrievedLearningObjective {
  id: string;
  topicId: string;
  description: string;
  bloomLevel: string;
}

export interface RetrievedCurriculumTopic {
  id: string;
  title: string;
  themeTitle?: string;
  term?: string;
}

export interface TextbookGroundingPackage {
  curriculumVersionId: string;
  educationLevel: string;
  subjectId: string;
  subjectName: string;
  classGradeName: string;
  textbookId: string;
  textbookTitle: string;
  textbookVersion: string;
  publicationStatus: 'published';
  editorialApprovalStatus: 'approved';
  chapters: RetrievedTextbookChapter[];
  topics: RetrievedCurriculumTopic[];
  learningObjectives: RetrievedLearningObjective[];
  assessmentStandards: string[];
  retrievedAt: string;
}

export interface QuestionFingerprint {
  canonicalHash: string;
  skeletonHash: string;
  shingleHashes: string[];
  semanticVector: number[];
  embeddingModel: string;
}

export interface StoredAnonymizedQuestionFingerprint {
  isSameTenant: boolean;
  assessmentTier: AssessmentUniquenessTier;
  canonicalHash: string;
  skeletonHash: string;
  shingleHashes: string[];
  semanticVector: number[];
  embeddingModel: string;
}

export interface StoredAnonymizedAssessmentFingerprint {
  isSameTenant: boolean;
  assessmentCategory: SchoolAssessmentCategory;
  questionHashes: string[];
  skeletonHashes: string[];
  topicDistribution: Record<string, number>;
  centroidVector: number[];
  compositionSha256: string;
}

export interface UniquenessThresholds {
  maxCrossSchoolShingleJaccard: number;
  maxWithinSchoolShingleJaccard: number;
  maxCrossSchoolSemanticCosine: number;
  maxWithinSchoolSemanticCosine: number;
  rejectCrossSchoolSkeletonMatch: boolean;
  rejectWithinSchoolSkeletonMatch: boolean;
  maxAssessmentQuestionOverlap: number;
  maxAssessmentSkeletonOverlap: number;
  maxAssessmentCentroidCosine: number;
}

export interface UniquenessEvaluationResult {
  unique: boolean;
  scope?: 'cross_school' | 'within_school' | 'within_batch';
  reason?:
    | 'exact_canonical_duplicate'
    | 'structural_skeleton_duplicate'
    | 'near_duplicate_shingle_overlap'
    | 'semantic_similarity_exceeded';
  similarityScore: number;
}

export interface AssessmentCompositionEvaluationResult {
  unique: boolean;
  scope?: 'cross_school' | 'within_school';
  reason?:
    | 'exact_composition_duplicate'
    | 'question_overlap_exceeded'
    | 'skeleton_overlap_exceeded'
    | 'semantic_centroid_overlap_exceeded';
  questionOverlapRatio: number;
  skeletonOverlapRatio: number;
  centroidCosine: number;
}

export interface CandidateGeneratedQuestion {
  stem: string;
  questionType: SchoolAssessmentQuestionType;
  topicId: string;
  chapterId: string;
  sectionId: string;
  learningObjectiveIds: string[];
  options?: QuestionOptionItem[] | null;
  correctAnswer: string;
  explanation: string;
  markingRubric?: MarkingRubricStep[] | null;
  marks: number;
  difficulty: 'Easy' | 'Medium' | 'Hard';
  cognitiveDemand: string;
  diagramDescription?: string | null;
  verificationExpression?: string | null;
  expectedNumericAnswer?: number | null;
}

export interface ValidatedQuestionCandidate extends CandidateGeneratedQuestion {
  groundingRef: TextbookGroundingReference;
  normalizedOptions: QuestionOptionItem[] | null;
  normalizedCorrectAnswer: string;
  normalizedRubric: MarkingRubricStep[] | null;
  fingerprint: QuestionFingerprint;
  requiresHumanAcademicReview: boolean;
  academicValidationWarnings: string[];
}

export interface GeminiGenerationCallMetadata {
  modelId: string;
  authMode: 'vertex_ai_impersonated' | 'vertex_ai_adc' | 'api_key' | 'unconfigured';
  promptTokens: number;
  candidatesTokens: number;
  totalTokens: number;
  latencyMs: number;
  promptNonce: string;
  attemptNumber: number;
  examBodyStandard?: AssessmentExamBodyStandard;
}
