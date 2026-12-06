/**
 * Shared TypeScript contracts for the optional, provisionable school-instance feature:
 * "Question Bank & Content Provisioning" (`school_question_bank_content_provisioning`).
 *
 * Supports two mutually exclusive primary content-source modes that both populate the
 * same school-owned, PostgreSQL-backed question bank (`production.instance_question_bank_items`)
 * and feed the unified review, blueprint, examination publication, student-safe delivery,
 * and confidential marking-scheme workflows:
 *  - Mode A (`school_owned_textbooks`): School supplies and manages its own textbooks & materials,
 *    using starter questions, bulk imports, assessment blueprints, and review/approval workflows.
 *  - Mode B (`central_ai_textbook_bank`): Uses Curriculum Server's approved central textbooks and
 *    Gemini AI generation engine to populate the school's own question bank under AI entitlement caps.
 */

export const QUESTION_BANK_PROVISIONING_FEATURE_ID =
  'school_question_bank_content_provisioning' as const;

export const QUESTION_BANK_PROVISIONING_DISPLAY_NAME =
  'Question Bank & Content Provisioning' as const;

export type QuestionBankContentSourceMode =
  | 'school_owned_textbooks'
  | 'central_ai_textbook_bank';

export type TextbookStorageArrangement =
  | 'none'
  | 'additional_managed_storage'
  | 'school_owned_external_backup';

export type ExternalBackupDestinationType =
  | 'google_drive'
  | 'google_cloud_storage'
  | 's3_compatible'
  | 'other_authorized';

export type SchoolTextbookApprovalStatus =
  | 'draft'
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'archived';

export type QuestionBankInitializationJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'completed_with_warnings'
  | 'failed'
  | 'cancelled';

export interface StarterPackageConfig {
  enabled: boolean;
  datasetIds: string[];
  autoInstallOnInitialize: boolean;
  requireReviewBeforeExamUse: boolean;
}

export interface BulkImportPermissionsConfig {
  enabled: boolean;
  allowedFormats: Array<'csv' | 'xlsx' | 'json'>;
  allowedRoles: string[];
  defaultImportMode: 'atomic' | 'partial_verified';
}

export interface AssessmentBlueprintPolicyConfig {
  enabled: boolean;
  requireApprovedQuestionsOnly: boolean;
  allowAiPracticeQuestions: boolean;
  allowVerifiedPastQuestions: boolean;
}

export interface ReviewApprovalPolicyConfig {
  requireFormalApprovalForExams: boolean;
  allowChangesRequestedLoop: boolean;
  reviewerRoles: string[];
  requireReviewNotesOnRejection: boolean;
}

export interface ManagedStorageEntitlementConfig {
  enabled: boolean;
  provider: 'google_cloud_storage' | 'google_drive' | 'hybrid';
  quotaBytes: number;
  maxSingleFileBytes: number;
  retentionDays: number;
  costPlanTier: string;
  costApprovedBy?: string | null;
  costApprovedAt?: string | null;
  costAcknowledged: boolean;
}

export interface ExternalBackupDestinationPublicConfig {
  enabled: boolean;
  destinationType: ExternalBackupDestinationType | null;
  destinationRef: string | null;
  /** True only when an encrypted vault envelope is persisted server-side. Raw secrets are NEVER returned. */
  hasEncryptedCredentials: boolean;
  authoritativeNote: 'postgresql_remains_authoritative_primary_store';
}

export interface ExternalBackupDestinationInput {
  enabled: boolean;
  destinationType?: ExternalBackupDestinationType | null;
  destinationRef?: string | null;
  /** Optional raw credential supplied over HTTPS on write; encrypted immediately via ServerSecretVault and never persisted in plaintext. */
  credentialPayload?: string | null;
}

export interface AiGenerationEntitlementConfig {
  enabled: boolean;
  entitlementPlanCode: string;
  maxInitialQuestionsPerSubjectClass: number;
  maxTotalInitialQuestions: number;
  maxMonthlyQuestions: number;
  maxMonthlyTokens: number;
  requireApprovedCentralTextbooksOnly: boolean;
  autoMarkPendingReview: boolean;
  costApprovedBy?: string | null;
  costApprovedAt?: string | null;
  costAcknowledged: boolean;
}

export interface ModeSwitchAuditEntry {
  switchedAt: string;
  switchedBy: string;
  switchedByRole: string;
  fromMode: QuestionBankContentSourceMode | null;
  toMode: QuestionBankContentSourceMode;
  reason: string;
  preservedExistingQuestionCount: number;
}

export interface QuestionBankProvisioningConfigDto {
  tenantId: string;
  applicationInstanceId: string;
  featureId: typeof QUESTION_BANK_PROVISIONING_FEATURE_ID;
  enabled: boolean;
  sourceMode: QuestionBankContentSourceMode;
  enabledSubjects: string[];
  enabledClassLevels: string[];
  curriculumVersionId: string;
  starterPackageConfig: StarterPackageConfig;
  bulkImportPermissions: BulkImportPermissionsConfig;
  blueprintConfig: AssessmentBlueprintPolicyConfig;
  reviewApprovalPolicy: ReviewApprovalPolicyConfig;
  storageArrangement: TextbookStorageArrangement;
  managedStorageEntitlement: ManagedStorageEntitlementConfig;
  externalBackupConfig: ExternalBackupDestinationPublicConfig;
  aiEntitlement: AiGenerationEntitlementConfig;
  initializationStatus: 'not_started' | 'in_progress' | 'completed' | 'completed_with_warnings' | 'failed' | 'disabled';
  modeSwitchHistory: ModeSwitchAuditEntry[];
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConfigureQuestionBankProvisioningRequest {
  enabled: boolean;
  sourceMode: QuestionBankContentSourceMode;
  enabledSubjects?: string[];
  enabledClassLevels?: string[];
  curriculumVersionId?: string;
  starterPackageConfig?: Partial<StarterPackageConfig>;
  bulkImportPermissions?: Partial<BulkImportPermissionsConfig>;
  blueprintConfig?: Partial<AssessmentBlueprintPolicyConfig>;
  reviewApprovalPolicy?: Partial<ReviewApprovalPolicyConfig>;
  storageArrangement?: TextbookStorageArrangement;
  managedStorageEntitlement?: Partial<ManagedStorageEntitlementConfig>;
  externalBackupConfig?: ExternalBackupDestinationInput;
  aiEntitlement?: Partial<AiGenerationEntitlementConfig>;
  changeReason?: string;
}

export interface SwitchQuestionBankSourceModeRequest {
  targetMode: QuestionBankContentSourceMode;
  reason: string;
  storageArrangement?: TextbookStorageArrangement;
  managedStorageEntitlement?: Partial<ManagedStorageEntitlementConfig>;
  externalBackupConfig?: ExternalBackupDestinationInput;
  aiEntitlement?: Partial<AiGenerationEntitlementConfig>;
}

export interface SchoolOwnedTextbookChapterDto {
  chapterNumber: number;
  title: string;
  topics?: string[];
  pageStart?: number;
  pageEnd?: number;
}

export interface SchoolOwnedTextbookDto {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  title: string;
  authorOrPublisher: string;
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId: string;
  edition?: string | null;
  publicationYear?: number | null;
  materialKind: 'textbook' | 'teaching_notes' | 'subject_material' | 'workbook' | 'past_paper_pack';
  chapterStructure: SchoolOwnedTextbookChapterDto[];
  storageObjectId?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  fileSizeBytes?: number | null;
  fileSha256?: string | null;
  uploadedBy: string;
  approvalStatus: SchoolTextbookApprovalStatus;
  approvedBy?: string | null;
  approvedAt?: string | null;
  approvalNotes?: string | null;
  currentVersion: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SchoolOwnedTextbookVersionDto {
  id: string;
  textbookId: string;
  versionNumber: number;
  title: string;
  edition?: string | null;
  chapterStructure: SchoolOwnedTextbookChapterDto[];
  storageObjectId?: string | null;
  fileName?: string | null;
  fileSizeBytes?: number | null;
  fileSha256?: string | null;
  changeSummary: string;
  updatedBy: string;
  createdAt: string;
}

export interface CreateSchoolOwnedTextbookRequest {
  title: string;
  authorOrPublisher: string;
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId?: string;
  edition?: string;
  publicationYear?: number;
  materialKind?: 'textbook' | 'teaching_notes' | 'subject_material' | 'workbook' | 'past_paper_pack';
  chapterStructure?: SchoolOwnedTextbookChapterDto[];
  fileName?: string;
  mimeType?: string;
  fileSizeBytes?: number;
  fileSha256?: string;
  storageObjectId?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateSchoolOwnedTextbookRequest {
  title?: string;
  authorOrPublisher?: string;
  edition?: string;
  publicationYear?: number;
  chapterStructure?: SchoolOwnedTextbookChapterDto[];
  fileName?: string;
  mimeType?: string;
  fileSizeBytes?: number;
  fileSha256?: string;
  storageObjectId?: string;
  changeSummary: string;
}

export interface QuestionBankInitializationJobCheckpoint {
  completedPairs: Array<{ subjectReferenceId: string; classGradeName: string; createdCount: number }>;
  nextPairIndex: number;
  starterDatasetInstalled: boolean;
  lastError?: string | null;
}

export interface QuestionBankInitializationJobDto {
  id: string;
  tenantId: string;
  schoolId: string | null;
  applicationInstanceId: string;
  idempotencyKey: string;
  sourceMode: QuestionBankContentSourceMode;
  status: QuestionBankInitializationJobStatus;
  scopeConfig: {
    subjects: string[];
    classLevels: string[];
    curriculumVersionId: string;
    starterDatasetIds?: string[];
    questionsPerSubjectClass?: number;
    questionTypes?: Array<'objective' | 'theory' | 'practical' | 'calculation'>;
  };
  maxQuestionsCap: number;
  targetItemsCount: number;
  processedItemsCount: number;
  createdQuestionsCount: number;
  skippedDuplicatesCount: number;
  failedItemsCount: number;
  checkpoint: QuestionBankInitializationJobCheckpoint;
  retryCount: number;
  maxRetries: number;
  errorCode?: string | null;
  errorMessage?: string | null;
  requestedBy: string;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StartQuestionBankInitializationRequest {
  idempotencyKey?: string;
  subjects?: string[];
  classLevels?: string[];
  starterDatasetIds?: string[];
  questionsPerSubjectClass?: number;
  maxQuestionsCap?: number;
  questionTypes?: Array<'objective' | 'theory' | 'practical' | 'calculation'>;
  executeImmediately?: boolean;
}

export interface BlueprintExamConstructionRequest {
  examCode?: string;
  title?: string;
  academicSession?: string;
  durationMinutes?: number;
  instructions?: string[];
}

export interface QuestionBankProvisioningOverviewDto {
  config: QuestionBankProvisioningConfigDto;
  counts: {
    totalQuestions: number;
    byReviewStatus: Record<string, number>;
    bySourceType: Record<string, number>;
    byContentSourceMode: Record<string, number>;
    reviewQueuePendingCount: number;
    changesRequestedCount: number;
    approvedReadyForExamCount: number;
    blueprintsCount: number;
    examsCount: number;
    schoolOwnedTextbooksCount: number;
    approvedSchoolTextbooksCount: number;
  };
  storage: {
    arrangement: TextbookStorageArrangement;
    managedStorageActive: boolean;
    quotaBytes: number;
    usedBytes: number;
    remainingBytes: number;
    utilizationPercent: number;
    costApproved: boolean;
    externalBackupConfigured: boolean;
    externalBackupDestinationType: ExternalBackupDestinationType | null;
  };
  aiUsage: {
    entitled: boolean;
    costApproved: boolean;
    monthlyQuestionsUsed: number;
    monthlyQuestionsLimit: number;
    monthlyTokensUsed: number;
    monthlyTokensLimit: number;
    totalJobs: number;
    completedJobs: number;
    failedJobs: number;
  };
  recentInitializationJobs: QuestionBankInitializationJobDto[];
  recentImportBatchesCount: number;
  recentSeedInstallationsCount: number;
  centralTextbookSourceInfo: {
    activeInCurrentMode: boolean;
    approvedPublishedOnlyEnforced: boolean;
    availableApprovedTextbooksCount: number | null;
  };
  honestDisclosures: string[];
}
