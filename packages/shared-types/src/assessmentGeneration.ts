// Canonical shared DTOs for School-Specific Gemini AI Question, Test, and Examination Generation Engine.

export type SchoolAssessmentQuestionType =
  | 'objective'
  | 'short_answer'
  | 'theory'
  | 'essay'
  | 'calculation'
  | 'practical'
  | 'diagram'
  | 'application';

export type SchoolAssessmentCategory =
  | 'classroom_test'
  | 'continuous_assessment'
  | 'mid_term_exam'
  | 'end_of_term_exam'
  | 'mock_exam'
  | 'theory_paper'
  | 'objective_paper'
  | 'practical_assessment';

export type AssessmentExamBodyStandard = 'NERDC' | 'WAEC' | 'NECO' | 'BECE' | 'JAMB' | 'SCHOOL_STANDARD';

export type AssessmentGenerationJobStatus =
  | 'queued'
  | 'running'
  | 'validating'
  | 'deduplicating'
  | 'awaiting_review'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type AssessmentPublicationStatus =
  | 'draft'
  | 'pending_review'
  | 'approved'
  | 'published'
  | 'archived';

export type AssessmentUniquenessTier =
  | 'high_stakes_exam'
  | 'continuous_assessment'
  | 'classroom_test'
  | 'question_bank_practice';

export interface QuestionOptionItem {
  key: 'A' | 'B' | 'C' | 'D' | 'E' | string;
  text: string;
}

export interface MarkingRubricStep {
  stepDescription: string;
  marksAwarded: number;
  keywords?: string[];
}

export interface TextbookGroundingReference {
  textbookId: string;
  textbookTitle: string;
  textbookVersion: string;
  curriculumVersionId: string;
  chapterId: string;
  chapterTitle: string;
  sectionId: string;
  sectionTitle: string;
  topicId: string;
  learningObjectiveIds: string[];
}

export interface GeneratedAssessmentQuestionDto {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId: string;
  topicReferenceId: string;
  learningObjectiveIds: string[];
  questionType: SchoolAssessmentQuestionType;
  stem: string;
  options: QuestionOptionItem[] | null;
  correctAnswer: string;
  explanation: string;
  markingRubric: MarkingRubricStep[] | null;
  marks: number;
  difficulty: 'Easy' | 'Medium' | 'Hard';
  cognitiveDemand: string;
  sourceType: 'ai_practice' | 'teacher_authored' | 'official_sample' | 'verified_past_question' | 'imported_unverified';
  sourceReference: string | null;
  provenanceOrigin: 'school_authored' | 'gemini_textbook_grounded' | 'imported' | 'official_sample';
  textbookId: string | null;
  textbookTitle: string | null;
  textbookVersion: string | null;
  chapterId: string | null;
  chapterTitle: string | null;
  sectionId: string | null;
  sectionTitle: string | null;
  canonicalStemHash: string | null;
  skeletonHash: string | null;
  geminiModel: string | null;
  generationJobId: string | null;
  version: number;
  reviewStatus: 'draft' | 'pending_review' | 'approved' | 'rejected' | 'withdrawn';
  reviewerId: string | null;
  approvalTimestamp: string | null;
  exposureCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface StudentSafeSnapshotQuestionDto {
  questionNumber: number;
  section: string;
  questionId: string;
  questionVersion: number;
  questionType: SchoolAssessmentQuestionType;
  stem: string;
  options: QuestionOptionItem[] | null;
  marks: number;
  difficulty: 'Easy' | 'Medium' | 'Hard';
  topicReferenceId: string;
  diagramDescription?: string | null;
}

export interface ConfidentialAnswerKeyDto {
  questionNumber: number;
  questionId: string;
  questionVersion: number;
  correctAnswer: string;
  explanation: string;
  marks: number;
}

export interface ConfidentialMarkingSchemeEntryDto {
  questionNumber: number;
  questionId: string;
  section: string;
  totalMarks: number;
  modelAnswer: string;
  stepBreakdown: MarkingRubricStep[];
  partialCreditRules: string;
}

export interface SchoolExamConfigurationDto {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  blueprintId: string | null;
  examCode: string;
  title: string;
  assessmentCategory: SchoolAssessmentCategory;
  examBodyStandard: AssessmentExamBodyStandard | null;
  subjectReferenceId: string;
  classGradeName: string;
  term: string;
  academicSession: string;
  curriculumVersionId: string;
  durationMinutes: number;
  totalMarks: number;
  instructions: string[];
  selectedQuestionIds: string[];
  generationHash: string;
  isLocked: boolean;
  authorizedByPrincipal: boolean;
  authorizedBy: string | null;
  authorizedAt: string | null;
  markingSchemeUnlocked: boolean;
  publicationStatus: AssessmentPublicationStatus;
  activeSnapshotId: string | null;
  generationJobId: string | null;
  revisionNumber: number;
  parentExamId: string | null;
  textbookReferences: TextbookGroundingReference[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublishedExamSnapshotDto {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  examConfigurationId: string;
  snapshotVersion: number;
  publicationStatus: 'published' | 'superseded';
  examCode: string;
  title: string;
  assessmentCategory: SchoolAssessmentCategory;
  examBodyStandard: AssessmentExamBodyStandard | null;
  subjectReferenceId: string;
  classGradeName: string;
  term: string;
  academicSession: string;
  curriculumVersionId: string;
  durationMinutes: number;
  totalMarks: number;
  instructions: string[];
  studentQuestions: StudentSafeSnapshotQuestionDto[];
  textbookReferences: TextbookGroundingReference[];
  modelProvenance: Record<string, unknown>;
  approvalHistory: Array<{
    decision: string;
    reviewerId: string;
    reviewerRole: string;
    notes: string;
    timestamp: string;
  }>;
  snapshotSha256: string;
  publishedBy: string;
  publishedByRole: string;
  publishedAt: string;
  // Present ONLY on staff-authorized marking-scheme endpoint; ALWAYS omitted on student-view endpoint.
  answerKeys?: ConfidentialAnswerKeyDto[];
  markingSchemes?: ConfidentialMarkingSchemeEntryDto[];
}

export interface PrintableExamSectionDto {
  sectionCode: string;
  sectionTitle: string;
  questionCount: number;
  sectionMarks: number;
  questions: StudentSafeSnapshotQuestionDto[];
}

export interface PrintableExamDocumentDto {
  documentKind: 'official_student_examination_paper';
  printAuditId: string | null;
  generatedAt: string;
  printedBy: string;
  printedByRole: string;
  schoolIdentity: {
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    schoolName: string;
    schoolAddress?: string;
    schoolMotto?: string;
    centerCode?: string;
    principalName?: string;
    subjectTeacherName?: string;
  };
  examinationIdentity: {
    examConfigurationId: string;
    snapshotId: string;
    snapshotVersion: number;
    snapshotSha256: string;
    verificationReference: string;
    examCode: string;
    title: string;
    subjectReferenceId: string;
    classGradeName: string;
    assessmentCategory: SchoolAssessmentCategory;
    examBodyStandard: AssessmentExamBodyStandard | null;
    academicSession: string;
    term: string;
    curriculumVersionId: string;
    durationMinutes: number;
    totalMarks: number;
    paperVariant: 'A' | 'B' | 'C' | 'D';
    includeOmrSheet: boolean;
    publishedAt: string;
    publishedBy: string;
  };
  instructions: string[];
  sections: PrintableExamSectionDto[];
  totalQuestions: number;
  containsConfidentialAnswerKeys: false;
}

export interface AssessmentGenerationJobDto {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  idempotencyKey: string | null;
  correlationId: string;
  jobKind: string;
  status: AssessmentGenerationJobStatus;
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId: string;
  topicReferenceIds: string[];
  textbookSourceIds: string[];
  geminiModel: string | null;
  attemptCount: number;
  maxAttempts: number;
  duplicateRejectionsCount: number;
  validationRejectionsCount: number;
  promptTokens: number;
  candidatesTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  resultSummary: Record<string, unknown>;
  requestedBy: string;
  requestedByRole: string;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GenerateSchoolQuestionsRequest {
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId?: string;
  topicReferenceId?: string;
  topicReferenceIds?: string[];
  chapterId?: string;
  sectionId?: string;
  questionType: SchoolAssessmentQuestionType;
  count: number;
  difficulty?: 'Easy' | 'Medium' | 'Hard' | 'Balanced';
  cognitiveDemand?: string;
  marksPerQuestion?: number;
  assessmentTier?: AssessmentUniquenessTier;
  idempotencyKey?: string;
  additionalTeacherGuidance?: string;
}

export interface GenerateSchoolAssessmentRequest {
  title?: string;
  assessmentCategory: SchoolAssessmentCategory;
  examBodyStandard?: AssessmentExamBodyStandard;
  subjectReferenceId: string;
  classGradeName: string;
  term: string;
  academicSession?: string;
  curriculumVersionId?: string;
  topicReferenceIds?: string[];
  chapterIds?: string[];
  taughtOnly?: boolean;
  scopeAuthorizationId?: string;
  objectiveCount?: number;
  shortAnswerCount?: number;
  theoryCount?: number;
  essayCount?: number;
  calculationCount?: number;
  practicalCount?: number;
  diagramCount?: number;
  applicationCount?: number;
  durationMinutes?: number;
  totalMarks?: number;
  difficultyMix?: { easy?: number; medium?: number; hard?: number };
  authorizedReuseQuestionIds?: string[];
  authorizedReuseReason?: string;
  idempotencyKey?: string;
  instructions?: string[];
}

export interface GenerateVariableQuestionsRequest {
  subjectReferenceId: string;
  classGradeName: string;
  topicReferenceId: string;
  curriculumVersionId?: string;
  questionType?: SchoolAssessmentQuestionType;
  variantCount: number;
  difficulty?: 'Easy' | 'Medium' | 'Hard';
  marksPerQuestion?: number;
  idempotencyKey?: string;
}

export interface SchoolAiUsageSummaryDto {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  totalPromptTokens: number;
  totalCandidatesTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  totalDuplicateRejections: number;
  byModel: Array<{
    geminiModel: string;
    totalTokens: number;
    requestCount: number;
  }>;
}
