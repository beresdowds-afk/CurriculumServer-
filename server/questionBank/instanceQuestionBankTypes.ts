export type QuestionType =
  | 'objective'
  | 'true_false'
  | 'fill_in_the_gap'
  | 'short_answer'
  | 'structured'
  | 'theory'
  | 'essay'
  | 'calculation'
  | 'practical'
  | 'diagram'
  | 'application';
export type QuestionDifficulty = 'Easy' | 'Medium' | 'Hard';
export type QuestionReviewStatus =
  | 'draft'
  | 'pending_review'
  | 'changes_requested'
  | 'approved'
  | 'rejected'
  | 'withdrawn';
export type QuestionSourceType =
  | 'verified_past_question'
  | 'official_sample'
  | 'teacher_authored'
  | 'ai_practice'
  | 'imported_unverified';

export interface InstanceQuestionCategory {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  name: string;
  description: string;
  subjectReferenceId?: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt?: string;
}

export interface InstanceQuestionItem {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  categoryId?: string | null;
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId: string;
  topicReferenceId: string;
  learningObjectiveIds: string[];
  questionType: QuestionType;
  stem: string;
  options?: Array<{ key: string; text: string }> | null;
  correctAnswer: string;
  explanation: string;
  markingRubric?: Array<{ stepDescription: string; marksAwarded: number; keywords?: string[] }> | null;
  marks: number;
  difficulty: QuestionDifficulty;
  cognitiveDemand: string;
  sourceType: QuestionSourceType;
  sourceReference?: string | null;
  version: number;
  creationMethod: 'ai_assisted' | 'manual' | 'imported';
  reviewStatus: QuestionReviewStatus;
  reviewerId?: string | null;
  reviewerRole?: string | null;
  reviewNotes?: string | null;
  approvalTimestamp?: string | null;
  exposureCount: number;
  archivedAt?: string | null;
  archivedBy?: string | null;
  archiveReason?: string | null;
  seedDatasetId?: string | null;
  seedDatasetVersion?: string | null;
  seedItemKey?: string | null;
  importBatchId?: string | null;
  provenanceCategory?: string | null;
  copyrightStatus?: string | null;
  verificationMetadata?: Record<string, unknown>;
  schoolEditedAt?: string | null;
  schoolTextbookId?: string | null;
  contentSourceMode?: 'school_owned_textbooks' | 'central_ai_textbook_bank' | null;
  metadata: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateQuestionInput {
  id?: string;
  categoryId?: string | null;
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId?: string;
  topicReferenceId?: string;
  learningObjectiveIds?: string[];
  questionType: QuestionType;
  stem: string;
  options?: Array<{ key: string; text: string }> | null;
  correctAnswer: string;
  explanation?: string;
  markingRubric?: Array<{ stepDescription: string; marksAwarded: number; keywords?: string[] }> | null;
  marks?: number;
  difficulty?: QuestionDifficulty;
  cognitiveDemand?: string;
  sourceType?: QuestionSourceType;
  sourceReference?: string | null;
  creationMethod?: 'ai_assisted' | 'manual' | 'imported';
  reviewStatus?: QuestionReviewStatus;
  schoolTextbookId?: string | null;
  contentSourceMode?: 'school_owned_textbooks' | 'central_ai_textbook_bank' | null;
  metadata?: Record<string, unknown>;
}

export interface SeedDatasetInstallOptions {
  datasetId: string;
  dryRun?: boolean;
  subjects?: string[];
  classGrades?: string[];
  questionTypes?: QuestionType[];
  itemKeys?: string[];
  idempotencyKey?: string;
  allowUpgradeUnmodified?: boolean;
}

export interface SeedDatasetItemOutcome {
  itemKey: string;
  subjectReferenceId: string;
  classGradeName: string;
  questionType: QuestionType;
  action: 'inserted' | 'skipped_duplicate' | 'skipped_protected_school_edit' | 'updated' | 'rejected';
  questionId?: string;
  reason?: string;
}

export interface SeedDatasetInstallResult {
  installationId: string;
  datasetId: string;
  datasetVersion: string;
  datasetSha256: string;
  dryRun: boolean;
  idempotentReplay: boolean;
  insertedCount: number;
  skippedCount: number;
  updatedCount: number;
  rejectedCount: number;
  items: SeedDatasetItemOutcome[];
  installedQuestions: InstanceQuestionItem[];
  installedBy: string;
  installedAt: string;
}

export interface BulkImportCommitOptions {
  format: string;
  fileName?: string;
  content?: string | Buffer;
  contentBase64?: string;
  items?: Array<Record<string, unknown>>;
  fieldMapping?: Record<string, string>;
  defaultSubjectReferenceId?: string;
  defaultClassGradeName?: string;
  defaultCurriculumVersionId?: string;
  mode?: 'atomic' | 'partial_verified';
  idempotencyKey?: string;
}

export interface BulkImportCommitResult {
  batchId: string;
  idempotencyKey: string | null;
  idempotentReplay: boolean;
  format: 'csv' | 'xlsx' | 'json';
  fileName: string;
  fileSha256: string;
  fileSizeBytes: number;
  mode: 'atomic' | 'partial_verified';
  status: 'committed' | 'rolled_back';
  totalRows: number;
  validRows: number;
  insertedRows: number;
  skippedDuplicateRows: number;
  rejectedRows: number;
  formulaSanitizationsCount: number;
  insertedQuestions: InstanceQuestionItem[];
  rowReport: Array<{
    rowNumber: number;
    status: 'inserted' | 'duplicate' | 'rejected';
    questionId?: string;
    errors: Array<{ code: string; field: string; message: string }>;
    warnings: Array<{ code: string; field: string; message: string }>;
  }>;
  committedBy: string;
  committedAt: string;
}

export interface QuestionDeleteOrArchiveResult {
  found: boolean;
  deleted: boolean;
  archived: boolean;
  question?: InstanceQuestionItem;
}

export interface InstanceAssessmentBlueprint {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  title: string;
  subjectReferenceId: string;
  classGradeName: string;
  term: string;
  curriculumVersionId: string;
  assessmentType: 'quiz' | 'test' | 'exam' | 'continuous_assessment';
  questionFormatsCount: Record<string, number>;
  totalMarks: number;
  difficultyMix: Record<string, number>;
  timeAllowanceMinutes: number;
  allowVerifiedPastQuestions: boolean;
  allowAiPracticeQuestions: boolean;
  completedTopicsOnly: boolean;
  selectedTopicIds: string[];
  scopeAuthorizationId?: string | null;
  selectedObjectiveIds?: string[];
  sourceDeliveryIds?: string[];
  authorizedTeacherUserId?: string | null;
  academicSession?: string | null;
  section?: string;
  status: 'draft' | 'approved' | 'active' | 'archived';
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface InstanceExamConfiguration {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  blueprintId?: string | null;
  examCode: string;
  title: string;
  subjectReferenceId: string;
  classGradeName: string;
  term: string;
  academicSession: string;
  durationMinutes: number;
  totalMarks: number;
  instructions: string[];
  selectedQuestionIds: string[];
  generationHash: string;
  isLocked: boolean;
  authorizedByPrincipal: boolean;
  authorizedBy?: string | null;
  authorizedAt?: string | null;
  markingSchemeUnlocked: boolean;
  metadata: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface InstanceAssessmentRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  examConfigurationId: string;
  studentId?: string | null;
  studentIdentifier: string;
  scoreObtained: number;
  maxScore: number;
  responses: Record<string, unknown>;
  gradedBy?: string | null;
  gradedAt?: string | null;
  status: 'in_progress' | 'submitted' | 'graded' | 'verified';
  createdAt: string;
}
