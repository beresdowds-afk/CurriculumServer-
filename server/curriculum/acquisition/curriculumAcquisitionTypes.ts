export type NigerianEducationLevelCode = 'primary' | 'jss' | 'sss' | 'all';

export type PrimaryClassGrade =
  | 'Primary 1'
  | 'Primary 2'
  | 'Primary 3'
  | 'Primary 4'
  | 'Primary 5'
  | 'Primary 6';

export type JssClassGrade = 'JSS 1' | 'JSS 2' | 'JSS 3';
export type SssClassGrade = 'SSS 1' | 'SSS 2' | 'SSS 3';

export type CanonicalNigerianClassGrade =
  | PrimaryClassGrade
  | JssClassGrade
  | SssClassGrade;

export const PRIMARY_CLASS_LEVELS: readonly PrimaryClassGrade[] = [
  'Primary 1',
  'Primary 2',
  'Primary 3',
  'Primary 4',
  'Primary 5',
  'Primary 6',
] as const;

export const JSS_CLASS_LEVELS: readonly JssClassGrade[] = [
  'JSS 1',
  'JSS 2',
  'JSS 3',
] as const;

export const SSS_CLASS_LEVELS: readonly SssClassGrade[] = [
  'SSS 1',
  'SSS 2',
  'SSS 3',
] as const;

export const ALL_NIGERIAN_CLASS_LEVELS: readonly CanonicalNigerianClassGrade[] = [
  ...PRIMARY_CLASS_LEVELS,
  ...JSS_CLASS_LEVELS,
  ...SSS_CLASS_LEVELS,
] as const;

export function normalizeClassGrade(
  input: string | null | undefined,
): CanonicalNigerianClassGrade | null {
  if (!input) return null;
  const cleaned = input
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();

  const primaryMatch = cleaned.match(/^(?:primary|pry|basic|p)\s*([1-6])$/);
  if (primaryMatch) {
    return `Primary ${primaryMatch[1]}` as PrimaryClassGrade;
  }

  const jssFromBasic = cleaned.match(/^basic\s*([7-9])$/);
  if (jssFromBasic) {
    const jssNum = Number(jssFromBasic[1]) - 6;
    return `JSS ${jssNum}` as JssClassGrade;
  }

  const jssMatch = cleaned.match(/^(?:jss|js|junior\s+secondary(?:\s+school)?)\s*([1-3])$/);
  if (jssMatch) {
    return `JSS ${jssMatch[1]}` as JssClassGrade;
  }

  const sssMatch = cleaned.match(/^(?:sss|ss|senior\s+secondary(?:\s+school)?)\s*([1-3])$/);
  if (sssMatch) {
    return `SSS ${sssMatch[1]}` as SssClassGrade;
  }

  return null;
}

export function educationLevelForClass(
  classGrade: CanonicalNigerianClassGrade,
): Exclude<NigerianEducationLevelCode, 'all'> {
  if (classGrade.startsWith('Primary ')) return 'primary';
  if (classGrade.startsWith('JSS ')) return 'jss';
  return 'sss';
}

export function toCompatibleClassGradeAliases(
  classGrade: CanonicalNigerianClassGrade,
): string[] {
  if (classGrade === 'SSS 1') return ['SSS 1', 'SS 1'];
  if (classGrade === 'SSS 2') return ['SSS 2', 'SS 2'];
  if (classGrade === 'SSS 3') return ['SSS 3', 'SS 3'];
  return [classGrade];
}

export function normalizeEducationLevelCode(
  input: string | null | undefined,
): NigerianEducationLevelCode | null {
  if (!input) return null;
  const cleaned = input.trim().toLowerCase();
  if (cleaned === 'primary' || cleaned === 'primary_1_6' || cleaned === 'basic_primary' || cleaned === 'lower_basic' || cleaned === 'middle_basic') {
    return 'primary';
  }
  if (cleaned === 'jss' || cleaned === 'junior_secondary' || cleaned === 'upper_basic') {
    return 'jss';
  }
  if (cleaned === 'sss' || cleaned === 'ss' || cleaned === 'senior_secondary') {
    return 'sss';
  }
  if (cleaned === 'all') return 'all';
  return null;
}

export type CurriculumAcquisitionLifecycleStatus =
  | 'DISCOVERED'
  | 'RETRIEVED'
  | 'DOWNLOADED'
  | 'STORED'
  | 'EXTRACTED'
  | 'VALIDATED'
  | 'AWAITING_EDITORIAL_REVIEW'
  | 'APPROVED'
  | 'PUBLISHED'
  | 'SUPERSEDED'
  | 'REJECTED'
  | 'FAILED'
  | 'REQUIRES_REPROCESSING';

export type CurriculumSourceDocumentType =
  | 'html_portal'
  | 'html_curriculum_viewer'
  | 'html_structure_table'
  | 'pdf_document'
  | 'docx_document'
  | 'structured_json'
  | 'structured_xml'
  | 'manual_upload';

export type CurriculumSourceRetrievalMethod =
  | 'http_html_get'
  | 'http_webforms_postback'
  | 'http_document_download'
  | 'http_structured_api'
  | 'manual_upload';

export type CurriculumSourceAvailability =
  | 'AVAILABLE'
  | 'UNREACHABLE'
  | 'AUTH_REQUIRED'
  | 'RATE_LIMITED'
  | 'DEPRECATED'
  | 'UNKNOWN';

export type CurriculumSourceVerificationStatus =
  | 'UNVERIFIED'
  | 'DOMAIN_VERIFIED'
  | 'EXTRACTED'
  | 'VALIDATED'
  | 'AWAITING_EDITORIAL_REVIEW'
  | 'OFFICIAL_VERIFIED'
  | 'REJECTED';

export interface CurriculumSourceRegistryRecord {
  sourceId: string;
  authorityId: string;
  officialDomain: string;
  sourcePageUrl: string;
  discoveredDocumentUrl: string | null;
  educationLevelCode: NigerianEducationLevelCode;
  classGradeName: CanonicalNigerianClassGrade | null;
  subjectName: string | null;
  subjectGroup: string | null;
  documentType: CurriculumSourceDocumentType;
  publicationInfo: Record<string, unknown>;
  retrievalMethod: CurriculumSourceRetrievalMethod;
  lastDiscoveryAt: string | null;
  lastSuccessfulRetrievalAt: string | null;
  lastAttemptAt: string | null;
  sourceAvailability: CurriculumSourceAvailability;
  retrievalStatus: CurriculumAcquisitionLifecycleStatus;
  verificationStatus: CurriculumSourceVerificationStatus;
  sourceNotes: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AcquiredDocumentFormat = 'html' | 'pdf' | 'docx' | 'json' | 'xml' | 'txt' | 'other';
export type AcquiredDocumentStorageProvider =
  | 'supabase_storage'
  | 'supabase_postgres'
  | 'local_dev_test';

export interface AcquiredSourceDocumentRecord {
  id: string;
  sourceId: string | null;
  acquisitionJobId: string | null;
  authorityId: string;
  frameworkId: string | null;
  curriculumVersionId: string | null;
  originalFilename: string;
  originalUrl: string;
  finalResolvedUrl: string;
  sourcePageUrl: string;
  retrievedAt: string;
  publicationDate: string | null;
  httpStatus: number;
  contentType: string;
  contentLength: number;
  sha256Checksum: string;
  documentFormat: AcquiredDocumentFormat;
  educationLevelCode: NigerianEducationLevelCode;
  classGradeName: CanonicalNigerianClassGrade | null;
  subjectName: string | null;
  storageProvider: AcquiredDocumentStorageProvider;
  storageBucket: string | null;
  storageObjectKey: string;
  processingStatus: CurriculumAcquisitionLifecycleStatus;
  extractedTextStorageKey: string | null;
  extractionMethod: string | null;
  extractionConfidence: number | null;
  validationErrors: string[];
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ExtractedTopicNode {
  topicCode?: string;
  title: string;
  classGradeName: CanonicalNigerianClassGrade | null;
  term?: string | null;
  week?: number | null;
  subtopics: string[];
  performanceObjectives: string[];
  learningObjectives: string[];
  competencies: string[];
  contentDetails: string[];
  teacherActivities: string[];
  studentActivities: string[];
  teachingMaterials: string[];
  assessmentGuidance: string[];
  sourceLocation: string;
}

export interface ExtractedThemeNode {
  themeNumber: number;
  title: string;
  description: string;
  topics: ExtractedTopicNode[];
  sourceLocation: string;
}

export interface ExtractedSubjectNode {
  subjectCode: string;
  subjectName: string;
  subjectGroup: string | null;
  educationLevelCode: NigerianEducationLevelCode;
  classGrades: CanonicalNigerianClassGrade[];
  isCompulsory: boolean | null;
  generalObjectives: string[];
  themes: ExtractedThemeNode[];
  sourceLocation: string;
}

export interface ExtractedNormalizedCurriculumStructure {
  authorityCode: string;
  frameworkCode: string;
  discoveredClasses: CanonicalNigerianClassGrade[];
  discoveredSubjects: string[];
  subjectGroups: Array<{
    levelBand: string;
    groupName: string;
    subjects: string[];
  }>;
  subjects: ExtractedSubjectNode[];
  authGatedLinks: Array<{
    url: string;
    label: string;
    reason: string;
  }>;
  discoveredDocumentLinks: Array<{
    url: string;
    label: string;
    documentType: CurriculumSourceDocumentType;
    educationLevelCode: NigerianEducationLevelCode;
    classGradeName: CanonicalNigerianClassGrade | null;
  }>;
  documentNotes: string[];
}

export type ExtractedArtifactValidationStatus =
  | 'EXTRACTED'
  | 'VALIDATED'
  | 'AWAITING_EDITORIAL_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'FAILED'
  | 'REQUIRES_REPROCESSING';

export interface ExtractedCurriculumArtifact {
  id: string;
  acquiredDocumentId: string;
  acquisitionJobId: string | null;
  authorityCode: string;
  frameworkCode: string;
  educationLevelCode: NigerianEducationLevelCode;
  classGradeName: CanonicalNigerianClassGrade | null;
  subjectName: string | null;
  subjectGroup: string | null;
  extractionMethod: string;
  extractionConfidence: number;
  rawTextSha256: string;
  rawTextExcerpt: string;
  normalizedStructure: ExtractedNormalizedCurriculumStructure;
  validationStatus: ExtractedArtifactValidationStatus;
  validationAnomalies: string[];
  requiresHumanReview: boolean;
  extractedAt: string;
  updatedAt: string;
}

export type CurriculumChangeClassification =
  | 'ADDED_EDUCATION_LEVEL'
  | 'ADDED_CLASS'
  | 'ADDED_SUBJECT'
  | 'REMOVED_SUBJECT'
  | 'RENAMED_SUBJECT'
  | 'ADDED_THEME'
  | 'REMOVED_THEME'
  | 'ADDED_TOPIC'
  | 'REMOVED_TOPIC'
  | 'MODIFIED_TOPIC'
  | 'ADDED_OBJECTIVE'
  | 'REMOVED_OBJECTIVE'
  | 'MODIFIED_OBJECTIVE'
  | 'CHANGED_COMPETENCY'
  | 'CHANGED_ASSESSMENT'
  | 'CHANGED_SUBJECT_STRUCTURE'
  | 'CONFLICTING_SOURCE_VERSION';

export type ChangeEditorialReviewStatus =
  | 'AWAITING_EDITORIAL_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'REQUIRES_REPROCESSING';

export interface CurriculumChangeRecord {
  id: string;
  acquisitionJobId: string | null;
  previousVersionId: string | null;
  proposedVersionId: string | null;
  educationLevelCode: NigerianEducationLevelCode;
  classGradeName: string;
  subjectId: string;
  subjectName: string;
  changeClassification: CurriculumChangeClassification;
  entityPath: string;
  previousContent: Record<string, unknown> | null;
  newContent: Record<string, unknown> | null;
  sourceDocumentId: string;
  sourceLocation: string;
  evidenceChecksum: string;
  detectedAt: string;
  validationStatus: 'EXTRACTED' | 'VALIDATED' | 'CONFLICT' | 'REJECTED';
  editorialReviewStatus: ChangeEditorialReviewStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNotes: string | null;
}

export type CurriculumAcquisitionJobType =
  | 'ANNUAL_FULL_ACQUISITION'
  | 'CONTINUOUS_SOURCE_MONITOR'
  | 'PER_SOURCE_RETRIEVAL'
  | 'PER_CLASS_ACQUISITION'
  | 'PER_SUBJECT_ACQUISITION'
  | 'DOCUMENT_PROCESSING'
  | 'REPROCESSING'
  | 'CURRICULUM_COMPARISON'
  | 'PUBLICATION'
  | 'DOWNSTREAM_IMPACT_ANALYSIS';

export type CurriculumAcquisitionJobStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'CHECKPOINTED'
  | 'COMPLETED'
  | 'PARTIAL_SUCCESS'
  | 'RETRY_SCHEDULED'
  | 'DEAD_LETTERED'
  | 'FAILED'
  | 'CANCELLED';

export type CurriculumAcquisitionTriggerMode =
  | 'ANNUAL_SCHEDULE'
  | 'CONTINUOUS_MONITOR'
  | 'MANUAL_ADMIN'
  | 'RECOVERY_RETRY';

export interface AcquisitionPartialFailure {
  sourceId: string;
  sourceUrl: string;
  stage: 'DISCOVERY' | 'DOWNLOAD' | 'STORAGE' | 'EXTRACTION' | 'VALIDATION' | 'COMPARISON';
  errorCode: string;
  message: string;
  occurredAt: string;
}

export interface ClassCoverageStatus {
  classGradeName: CanonicalNigerianClassGrade;
  educationLevelCode: Exclude<NigerianEducationLevelCode, 'all'>;
  discoveredSourceCount: number;
  downloadedDocumentCount: number;
  extractedSubjectCount: number;
  validatedTopicCount: number;
  publishedSubjectCount: number;
  publishedTopicCount: number;
  status:
    | 'PUBLISHED_VERIFIED'
    | 'EXTRACTED_AWAITING_REVIEW'
    | 'DISCOVERED_METADATA_ONLY'
    | 'PARTIAL_COVERAGE'
    | 'MISSING_OFFICIAL_CONTENT';
  gaps: string[];
}

export interface ClassCoverageMatrixReport {
  generatedAt: string;
  totalRequiredClasses: 12;
  classesWithPublishedContent: number;
  classesWithExtractedAwaitingReview: number;
  classesWithDiscoveredMetadataOnly: number;
  classesMissingOfficialContent: number;
  isCompleteAcrossAll12Classes: boolean;
  perClass: ClassCoverageStatus[];
  summaryWarnings: string[];
}

export interface CurriculumAcquisitionJobRecord {
  jobId: string;
  jobType: CurriculumAcquisitionJobType;
  idempotencyKey: string | null;
  status: CurriculumAcquisitionJobStatus;
  triggerMode: CurriculumAcquisitionTriggerMode;
  sourceId: string | null;
  educationLevelCode: NigerianEducationLevelCode | null;
  classGradeName: CanonicalNigerianClassGrade | null;
  subjectName: string | null;
  lockOwner: string | null;
  lockExpiresAt: string | null;
  checkpointState: {
    processedSourceIds: string[];
    pendingSourceIds: string[];
    acquiredDocumentIds: string[];
    extractedArtifactIds: string[];
    changeRecordIds: string[];
    lastCompletedStage?: string;
    lastCheckpointAt?: string;
  };
  attemptCount: number;
  maxRetries: number;
  nextRetryAt: string | null;
  deadLetteredAt: string | null;
  coverageSummary: ClassCoverageMatrixReport | Record<string, unknown>;
  partialFailures: AcquisitionPartialFailure[];
  discoveredCount: number;
  downloadedCount: number;
  extractedCount: number;
  changesDetectedCount: number;
  errorMessage: string | null;
  actor: string;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CurriculumEditorialReviewRecord {
  id: string;
  targetType: 'ACQUIRED_DOCUMENT' | 'EXTRACTED_ARTIFACT' | 'CHANGE_RECORD' | 'CURRICULUM_VERSION';
  targetId: string;
  fromStatus: string | null;
  toStatus: string;
  decision: 'APPROVED' | 'REJECTED' | 'REQUEST_REPROCESSING' | 'PUBLISHED' | 'SUPERSEDED';
  reviewerId: string;
  reviewerEmail: string;
  reviewerRole: string;
  editorialNotes: string;
  recordedAt: string;
}

export type SchoolCurriculumAdoptionStatus =
  | 'active'
  | 'pending_review'
  | 'scheduled_transition'
  | 'superseded'
  | 'deferred';

export interface SchoolCurriculumAdoptionRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  schoolId: string | null;
  frameworkId: string;
  educationLevelCode: NigerianEducationLevelCode;
  classGradeName: CanonicalNigerianClassGrade | string;
  subjectId: string | null;
  adoptedCurriculumVersionId: string;
  pendingCurriculumVersionId: string | null;
  adoptionStatus: SchoolCurriculumAdoptionStatus;
  effectiveDate: string;
  adoptedBy: string;
  adoptedAt: string;
  previousAdoptionId: string | null;
  impactSummary: Record<string, unknown>;
  materialsRequiringRevision: Array<{
    consumerType: CurriculumConsumerType;
    consumerArtifactId: string;
    reason: string;
  }>;
  notificationSentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CurriculumConsumerType =
  | 'central_textbook'
  | 'school_textbook'
  | 'assessment'
  | 'examination'
  | 'question_bank_item'
  | 'scheme_of_work'
  | 'lesson_note'
  | 'lecture_note'
  | 'teaching_plan'
  | 'academic_plan'
  | 'remedial_unit'
  | 'ai_curriculum_assist';

export interface CurriculumConsumerReferenceRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  consumerType: CurriculumConsumerType;
  consumerArtifactId: string;
  curriculumVersionId: string;
  educationLevelCode: NigerianEducationLevelCode;
  classGradeName: string;
  subjectId: string;
  topicIds: string[];
  objectiveIds: string[];
  revisionRequired: boolean;
  revisionReason: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthoritativeCurriculumQuery {
  educationLevel?: NigerianEducationLevelCode;
  classGrade?: string;
  subjectId?: string;
  subjectName?: string;
  frameworkId?: string;
  versionId?: string;
  academicSession?: string;
  topicId?: string;
  objectiveId?: string;
  competencyId?: string;
  allowHistoricalVersion?: boolean;
}
