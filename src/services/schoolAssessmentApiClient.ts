import type {
  AssessmentGenerationJobDto,
  ConfidentialAnswerKeyDto,
  ConfidentialMarkingSchemeEntryDto,
  ExamCompositionValidationResult,
  GeneratedAssessmentQuestionDto,
  GenerateSchoolAssessmentRequest,
  GenerateSchoolQuestionsRequest,
  GenerateVariableQuestionsRequest,
  PrintableExamDocumentDto,
  PublishedExamSnapshotDto,
  SchoolAiUsageSummaryDto,
  SchoolAssessmentCategory,
  SchoolExamConfigurationDto,
  TextbookGroundingReference
} from '../../packages/shared-types/src/assessmentGeneration';
import type {
  BlueprintExamConstructionRequest,
  ConfigureQuestionBankProvisioningRequest,
  CreateSchoolOwnedTextbookRequest,
  QuestionBankInitializationJobDto,
  QuestionBankProvisioningConfigDto,
  QuestionBankProvisioningOverviewDto,
  SchoolOwnedTextbookDto,
  SchoolOwnedTextbookVersionDto,
  SchoolTextbookApprovalStatus,
  StartQuestionBankInitializationRequest,
  SwitchQuestionBankSourceModeRequest,
  UpdateSchoolOwnedTextbookRequest
} from '../../packages/shared-types/src/questionBankProvisioning';
import { unifiedApiClient } from './unifiedApiClient';

export interface QuestionGenerationApiResponse {
  success: boolean;
  job: AssessmentGenerationJobDto;
  questions: GeneratedAssessmentQuestionDto[];
  textbookGrounding: {
    textbookId: string;
    textbookTitle: string;
    textbookVersion: string;
    curriculumVersionId: string;
    chaptersUsed: Array<{ chapterId: string; title: string }>;
  };
  uniquenessReport: {
    tier: string;
    duplicateRejections: number;
    validationRejections: number;
    attemptsUsed: number;
  };
}

export interface SchoolAssessmentApiResponse {
  success: boolean;
  job: AssessmentGenerationJobDto;
  exam: SchoolExamConfigurationDto;
  questions: GeneratedAssessmentQuestionDto[];
  markingScheme: ConfidentialMarkingSchemeEntryDto[];
  textbookGrounding: {
    textbookId: string;
    textbookTitle: string;
    textbookVersion: string;
    curriculumVersionId: string;
    chaptersUsed: Array<{ chapterId: string; title: string }>;
  };
  uniquenessReport: {
    tier: string;
    duplicateRejections: number;
    validationRejections: number;
    attemptsUsed: number;
    compositionQuestionOverlap: number;
    compositionSkeletonOverlap: number;
    compositionCentroidCosine: number;
  };
}

export interface ConfidentialMarkingSchemeResponse {
  success: boolean;
  examId: string;
  snapshotId: string;
  snapshotSha256: string;
  answerKeys: ConfidentialAnswerKeyDto[];
  markingSchemes: ConfidentialMarkingSchemeEntryDto[];
  textbookReferences: TextbookGroundingReference[];
  approvalHistory: PublishedExamSnapshotDto['approvalHistory'];
}

export interface CuratedSeedDatasetSummary {
  datasetId: string;
  datasetVersion: string;
  title: string;
  description: string;
  provenanceCategory: string;
  provenanceDisclosure: string;
  itemCount: number;
  subjects: string[];
  classGrades: string[];
}

export interface SeedDatasetInstallResponse {
  success: boolean;
  installationId: string | null;
  datasetId: string;
  datasetVersion: string;
  dryRun: boolean;
  status: string;
  totalCandidateItems: number;
  insertedCount: number;
  skippedCount: number;
  updatedCount: number;
  rejectedCount: number;
  results: Array<{
    seedItemKey: string;
    action: string;
    questionId?: string;
    reason: string;
  }>;
}

export interface BulkImportPreviewResponse {
  success: boolean;
  preview: {
    format: 'csv' | 'xlsx' | 'json';
    sourceFilename: string;
    totalRows: number;
    validCount: number;
    duplicateCount: number;
    rejectedCount: number;
    formulaSanitizedCells: number;
    rows: Array<{
      rowNumber: number;
      status: 'valid' | 'duplicate' | 'rejected';
      errors: string[];
      warnings: string[];
      duplicateReason?: string;
      formulaSanitizedFields: string[];
      normalizedItem?: {
        subjectReferenceId: string;
        classGradeName: string;
        questionType: string;
        stem: string;
        marks: number;
        reviewStatus: 'pending_review';
      };
    }>;
  };
}

export interface BulkImportCommitResponse {
  success: boolean;
  batchId: string;
  idempotentReplay: boolean;
  commitMode: 'atomic' | 'partial_verified';
  status: string;
  totalRows: number;
  insertedCount: number;
  duplicateCount: number;
  rejectedCount: number;
  formulaSanitizedCells: number;
  createdQuestionIds: string[];
  rowResults: BulkImportPreviewResponse['preview']['rows'];
}

export interface CbtExamSummaryDto {
  id: string;
  title: string;
  subject_id: string;
  subject_name: string;
  academic_session: string;
  term: string;
  duration_minutes: number;
  total_marks: number;
  pass_mark: number;
  scheduled_start_at: string;
  scheduled_end_at: string;
  status: string;
  exam_configuration_id?: string | null;
  exam_snapshot_id?: string | null;
  snapshot_sha256?: string | null;
  source_mode?: string | null;
}

export interface CbtSessionStartResponse {
  success: boolean;
  sessionId: string;
  sessionToken: string;
  resumed: boolean;
  reconnectCount: number;
  serverNow: string;
  serverDeadlineAt: string;
  examSnapshotId?: string | null;
  snapshotSha256?: string | null;
  questions: Array<{
    id: string;
    prompt: string;
    questionType: 'objective' | 'subjective';
    options: string[];
    marks: number;
    questionVersion?: number;
    section?: string;
    questionNumber?: number;
  }>;
  savedAnswers?: Array<{
    questionId: string;
    selectedOption?: string;
    writtenResponse?: string;
    flaggedByStudent?: boolean;
    savedAt?: string;
  }>;
  lockdownPolicy?: Record<string, unknown>;
  honestKioskDisclosure?: string;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      qs.set(k, String(v).trim());
    }
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : '';
}

export const schoolAssessmentApiClient = {
  async listSchoolQuestionBank(
    filters?: {
      subjectReferenceId?: string;
      classGradeName?: string;
      questionType?: string;
      reviewStatus?: string;
      search?: string;
    },
    applicationInstanceId?: string
  ): Promise<GeneratedAssessmentQuestionDto[]> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      questions?: GeneratedAssessmentQuestionDto[];
      items?: GeneratedAssessmentQuestionDto[];
    }>(
      `/api/v1/question-bank${buildQuery(filters || {})}`,
      { method: 'GET' },
      applicationInstanceId
    );
    return res.questions || res.items || [];
  },

  async createQuestionBankItem(
    payload: {
      subjectReferenceId: string;
      classGradeName: string;
      topicReferenceId: string;
      questionType: string;
      stem: string;
      options?: Array<{ key: string; text: string }>;
      correctAnswer: string;
      explanation?: string;
      marks?: number;
      difficulty?: 'Easy' | 'Medium' | 'Hard';
      cognitiveDemand?: string;
      sourceType?: string;
      sourceReference?: string;
      provenanceCategory?: string;
      copyrightStatus?: string;
    },
    applicationInstanceId?: string
  ): Promise<GeneratedAssessmentQuestionDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      question?: GeneratedAssessmentQuestionDto;
      item?: GeneratedAssessmentQuestionDto;
    }>(
      '/api/v1/question-bank',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
    return (res.question || res.item)!;
  },

  async listSeedDatasets(applicationInstanceId?: string): Promise<CuratedSeedDatasetSummary[]> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      datasets: CuratedSeedDatasetSummary[];
    }>('/api/v1/question-bank/seed-datasets', { method: 'GET' }, applicationInstanceId);
    return res.datasets || [];
  },

  async installSeedDataset(
    datasetId: string,
    options: {
      dryRun?: boolean;
      subjects?: string[];
      classGrades?: string[];
      questionTypes?: string[];
      itemKeys?: string[];
    },
    applicationInstanceId?: string
  ): Promise<SeedDatasetInstallResponse> {
    return unifiedApiClient.requestSchoolFlow<SeedDatasetInstallResponse>(
      `/api/v1/question-bank/seed-datasets/${encodeURIComponent(datasetId)}/install`,
      { method: 'POST', body: JSON.stringify(options) },
      applicationInstanceId
    );
  },

  async previewBulkImport(
    payload: {
      format?: 'csv' | 'xlsx' | 'json';
      filename?: string;
      content?: string;
      contentBase64?: string;
      items?: unknown[];
      fieldMapping?: Record<string, string>;
    },
    applicationInstanceId?: string
  ): Promise<BulkImportPreviewResponse> {
    return unifiedApiClient.requestSchoolFlow<BulkImportPreviewResponse>(
      '/api/v1/question-bank/bulk-import/preview',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async commitBulkImport(
    payload: {
      format?: 'csv' | 'xlsx' | 'json';
      filename?: string;
      content?: string;
      contentBase64?: string;
      items?: unknown[];
      fieldMapping?: Record<string, string>;
      commitMode?: 'atomic' | 'partial_verified';
      idempotencyKey?: string;
    },
    applicationInstanceId?: string
  ): Promise<BulkImportCommitResponse> {
    return unifiedApiClient.requestSchoolFlow<BulkImportCommitResponse>(
      '/api/v1/question-bank/bulk-import',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async generateQuestions(
    payload: GenerateSchoolQuestionsRequest,
    applicationInstanceId?: string
  ): Promise<QuestionGenerationApiResponse> {
    return unifiedApiClient.requestSchoolFlow<QuestionGenerationApiResponse>(
      '/api/v1/question-bank/generate',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async generateVariableQuestions(
    payload: GenerateVariableQuestionsRequest,
    applicationInstanceId?: string
  ): Promise<QuestionGenerationApiResponse> {
    return unifiedApiClient.requestSchoolFlow<QuestionGenerationApiResponse>(
      '/api/v1/question-bank/variable-questions',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async reviewQuestionBankItem(
    questionId: string,
    decision: 'approved' | 'changes_requested' | 'rejected' | 'withdrawn',
    notes?: string,
    applicationInstanceId?: string
  ): Promise<GeneratedAssessmentQuestionDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      question?: GeneratedAssessmentQuestionDto;
      item?: GeneratedAssessmentQuestionDto;
    }>(
      `/api/v1/question-bank/items/${encodeURIComponent(questionId)}/review`,
      {
        method: 'POST',
        body: JSON.stringify({
          reviewStatus: decision,
          decision,
          reason: notes || '',
          notes: notes || ''
        })
      },
      applicationInstanceId
    );
    return (res.question || res.item)!;
  },

  async editQuestionBankItem(
    questionId: string,
    patch: {
      stem?: string;
      correctAnswer?: string;
      explanation?: string;
      marks?: number;
      changeReason?: string;
    },
    applicationInstanceId?: string
  ): Promise<GeneratedAssessmentQuestionDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      question?: GeneratedAssessmentQuestionDto;
      item?: GeneratedAssessmentQuestionDto;
    }>(
      `/api/v1/question-bank/items/${encodeURIComponent(questionId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      applicationInstanceId
    );
    return (res.question || res.item)!;
  },

  async generateAssessmentPaper(
    payload: GenerateSchoolAssessmentRequest,
    applicationInstanceId?: string
  ): Promise<SchoolAssessmentApiResponse> {
    return unifiedApiClient.requestSchoolFlow<SchoolAssessmentApiResponse>(
      '/api/v1/assessments/generate',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async createApprovedExamConfiguration(
    payload: {
      title: string;
      subjectReferenceId: string;
      classGradeName: string;
      term: string;
      academicSession?: string;
      durationMinutes?: number;
      totalMarks?: number;
      instructions?: string[];
      selectedQuestionIds: string[];
    },
    applicationInstanceId?: string
  ): Promise<SchoolExamConfigurationDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      exam: SchoolExamConfigurationDto;
    }>(
      '/api/v1/assessments/exams',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
    return res.exam;
  },

  async listAssessmentPapers(
    filters?: {
      subjectReferenceId?: string;
      classGradeName?: string;
      assessmentCategory?: SchoolAssessmentCategory;
    },
    applicationInstanceId?: string
  ): Promise<SchoolExamConfigurationDto[]> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      exams: SchoolExamConfigurationDto[];
    }>(
      `/api/v1/assessments/papers${buildQuery(filters || {})}`,
      { method: 'GET' },
      applicationInstanceId
    );
    return res.exams || [];
  },

  async reviewAssessmentPaper(
    examId: string,
    decision: 'submitted' | 'approved' | 'rejected' | 'changes_requested',
    notes: string,
    applicationInstanceId?: string
  ): Promise<SchoolExamConfigurationDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      exam: SchoolExamConfigurationDto;
    }>(
      `/api/v1/assessments/exams/${encodeURIComponent(examId)}/review`,
      { method: 'POST', body: JSON.stringify({ decision, notes }) },
      applicationInstanceId
    );
    return res.exam;
  },

  async publishAssessmentSnapshot(
    examId: string,
    notes?: string,
    applicationInstanceId?: string
  ): Promise<PublishedExamSnapshotDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      snapshot: PublishedExamSnapshotDto;
    }>(
      `/api/v1/assessments/exams/${encodeURIComponent(examId)}/publish`,
      { method: 'POST', body: JSON.stringify({ notes: notes || '' }) },
      applicationInstanceId
    );
    return res.snapshot;
  },

  async getStudentSafeSnapshot(
    examId: string,
    applicationInstanceId?: string
  ): Promise<PublishedExamSnapshotDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      snapshot: PublishedExamSnapshotDto;
    }>(
      `/api/v1/assessments/exams/${encodeURIComponent(examId)}/student-view`,
      { method: 'GET' },
      applicationInstanceId
    );
    return res.snapshot;
  },

  async getPrintableExamPaper(
    examId: string,
    options?: {
      paperVariant?: 'A' | 'B' | 'C' | 'D';
      includeOmrSheet?: boolean;
      schoolName?: string;
      schoolAddress?: string;
      schoolMotto?: string;
      centerCode?: string;
      principalName?: string;
      subjectTeacherName?: string;
    },
    applicationInstanceId?: string
  ): Promise<PrintableExamDocumentDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      printableDocument: PrintableExamDocumentDto;
    }>(
      `/api/v1/assessments/exams/${encodeURIComponent(examId)}/printable`,
      { method: 'POST', body: JSON.stringify(options || {}) },
      applicationInstanceId
    );
    return res.printableDocument;
  },

  async getConfidentialMarkingScheme(
    examId: string,
    applicationInstanceId?: string
  ): Promise<ConfidentialMarkingSchemeResponse> {
    return unifiedApiClient.requestSchoolFlow<ConfidentialMarkingSchemeResponse>(
      `/api/v1/assessments/exams/${encodeURIComponent(examId)}/marking-scheme`,
      { method: 'GET' },
      applicationInstanceId
    );
  },

  async listCbtExams(applicationInstanceId?: string): Promise<CbtExamSummaryDto[]> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      exams: CbtExamSummaryDto[];
    }>('/api/v1/cbt/exams', { method: 'GET' }, applicationInstanceId);
    return res.exams || [];
  },

  async createCbtExamFromSnapshot(
    payload: {
      schoolId: string;
      examSnapshotId?: string;
      examConfigurationId?: string;
      title?: string;
      subjectName?: string;
      passMark?: number;
      scheduledStartAt: string;
      scheduledEndAt: string;
      eligibleStudentIds: string[];
      requiresDualApproval?: boolean;
    },
    applicationInstanceId?: string
  ): Promise<{ success: boolean; exam: Record<string, unknown> }> {
    return unifiedApiClient.requestSchoolFlow<{ success: boolean; exam: Record<string, unknown> }>(
      '/api/v1/cbt/exams/from-snapshot',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async approveCbtExam(
    examId: string,
    decision: 'approved' | 'rejected',
    notes?: string,
    applicationInstanceId?: string
  ): Promise<{ success: boolean; status: string; approvalCount: number }> {
    return unifiedApiClient.requestSchoolFlow<{ success: boolean; status: string; approvalCount: number }>(
      `/api/v1/cbt/exams/${encodeURIComponent(examId)}/approve`,
      { method: 'POST', body: JSON.stringify({ decision, notes }) },
      applicationInstanceId
    );
  },

  async startOrResumeCbtSession(
    payload: {
      examId: string;
      studentId: string;
      deviceFingerprint: string;
      kioskModeAttested?: 'standard_browser' | 'managed_kiosk_attested';
    },
    applicationInstanceId?: string
  ): Promise<CbtSessionStartResponse> {
    return unifiedApiClient.requestSchoolFlow<CbtSessionStartResponse>(
      '/api/v1/cbt/sessions/start',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async autosaveCbtAnswer(
    sessionId: string,
    payload: {
      sessionToken: string;
      questionId: string;
      selectedOption?: string;
      writtenResponse?: string;
      flaggedByStudent?: boolean;
      clientSequence?: number;
    },
    applicationInstanceId?: string
  ): Promise<{ success: boolean; saved: boolean; savedAt: string }> {
    return unifiedApiClient.requestSchoolFlow<{ success: boolean; saved: boolean; savedAt: string }>(
      `/api/v1/cbt/sessions/${encodeURIComponent(sessionId)}/answers`,
      { method: 'PUT', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async recordCbtIncident(
    sessionId: string,
    payload: {
      sessionToken?: string;
      eventType:
        | 'tab_switch'
        | 'window_blur'
        | 'fullscreen_exit'
        | 'clipboard_blocked'
        | 'devtools_shortcut'
        | 'network_disconnect';
      details?: Record<string, unknown>;
    },
    applicationInstanceId?: string
  ): Promise<{ success: boolean; violationCount: number; status: string; flaggedForReview: boolean }> {
    return unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      violationCount: number;
      status: string;
      flaggedForReview: boolean;
    }>(
      `/api/v1/cbt/sessions/${encodeURIComponent(sessionId)}/incidents`,
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async submitCbtSession(
    sessionId: string,
    payload: {
      sessionToken?: string;
      idempotencyKey: string;
      submissionMode?: 'candidate_submit' | 'timer_expired';
    },
    applicationInstanceId?: string
  ): Promise<{
    success: boolean;
    submissionId: string;
    objectiveScore: number;
    totalScore: number;
    receiptHash: string;
    idempotentReplay: boolean;
  }> {
    return unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      submissionId: string;
      objectiveScore: number;
      totalScore: number;
      receiptHash: string;
      idempotentReplay: boolean;
    }>(
      `/api/v1/cbt/sessions/${encodeURIComponent(sessionId)}/submit`,
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
  },

  async listGenerationJobs(
    limit = 25,
    applicationInstanceId?: string
  ): Promise<AssessmentGenerationJobDto[]> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      jobs: AssessmentGenerationJobDto[];
    }>(
      `/api/v1/assessments/jobs${buildQuery({ limit })}`,
      { method: 'GET' },
      applicationInstanceId
    );
    return res.jobs || [];
  },

  async resumeGenerationJob(
    jobId: string,
    applicationInstanceId?: string
  ): Promise<QuestionGenerationApiResponse> {
    return unifiedApiClient.requestSchoolFlow<QuestionGenerationApiResponse>(
      `/api/v1/assessments/jobs/${encodeURIComponent(jobId)}/resume`,
      { method: 'POST', body: JSON.stringify({}) },
      applicationInstanceId
    );
  },

  async validateExamComposition(
    examId: string,
    constraints?: {
      expectedQuestionCount?: number;
      expectedTotalMarks?: number;
      requiredQuestionTypeCounts?: Record<string, number>;
      requiredTopicIds?: string[];
      requiredLearningObjectives?: string[];
      difficultyMix?: Record<string, number>;
      cognitiveDistribution?: Record<string, number>;
    },
    applicationInstanceId?: string
  ): Promise<ExamCompositionValidationResult> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      validation: ExamCompositionValidationResult;
    }>(
      `/api/v1/assessments/exams/${encodeURIComponent(examId)}/validate-composition`,
      { method: 'POST', body: JSON.stringify(constraints || {}) },
      applicationInstanceId
    );
    return res.validation;
  },

  async createExamRevision(
    examId: string,
    patch?: {
      title?: string;
      term?: string;
      academicSession?: string;
      durationMinutes?: number;
      instructions?: string[];
    },
    applicationInstanceId?: string
  ): Promise<SchoolExamConfigurationDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      exam: SchoolExamConfigurationDto;
    }>(
      `/api/v1/assessments/exams/${encodeURIComponent(examId)}/revisions`,
      { method: 'POST', body: JSON.stringify(patch || {}) },
      applicationInstanceId
    );
    return res.exam;
  },

  async getUsageSummary(applicationInstanceId?: string): Promise<SchoolAiUsageSummaryDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      usage: SchoolAiUsageSummaryDto;
    }>('/api/v1/assessments/usage', { method: 'GET' }, applicationInstanceId);
    return res.usage;
  },

  // --- Optional Question Bank & Content Provisioning (Mode A & Mode B) ---
  async getQuestionBankProvisioningConfig(
    applicationInstanceId?: string
  ): Promise<QuestionBankProvisioningConfigDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      config: QuestionBankProvisioningConfigDto;
    }>('/api/v1/question-bank/provisioning/config', { method: 'GET' }, applicationInstanceId);
    return res.config;
  },

  async configureQuestionBankProvisioning(
    payload: ConfigureQuestionBankProvisioningRequest,
    applicationInstanceId?: string
  ): Promise<QuestionBankProvisioningConfigDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      config: QuestionBankProvisioningConfigDto;
    }>(
      '/api/v1/question-bank/provisioning/config',
      { method: 'PUT', body: JSON.stringify(payload) },
      applicationInstanceId
    );
    return res.config;
  },

  async switchQuestionBankSourceMode(
    payload: SwitchQuestionBankSourceModeRequest,
    applicationInstanceId?: string
  ): Promise<QuestionBankProvisioningConfigDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      config: QuestionBankProvisioningConfigDto;
    }>(
      '/api/v1/question-bank/provisioning/switch-mode',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
    return res.config;
  },

  async disableQuestionBankProvisioning(
    reason?: string,
    applicationInstanceId?: string
  ): Promise<QuestionBankProvisioningConfigDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      config: QuestionBankProvisioningConfigDto;
    }>(
      '/api/v1/question-bank/provisioning/disable',
      { method: 'POST', body: JSON.stringify({ reason }) },
      applicationInstanceId
    );
    return res.config;
  },

  async getQuestionBankProvisioningOverview(
    applicationInstanceId?: string
  ): Promise<QuestionBankProvisioningOverviewDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      overview: QuestionBankProvisioningOverviewDto;
    }>('/api/v1/question-bank/provisioning/overview', { method: 'GET' }, applicationInstanceId);
    return res.overview;
  },

  async startQuestionBankInitialization(
    payload: StartQuestionBankInitializationRequest,
    applicationInstanceId?: string
  ): Promise<{ job: QuestionBankInitializationJobDto; idempotentReplay: boolean }> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      job: QuestionBankInitializationJobDto;
      idempotentReplay: boolean;
    }>(
      '/api/v1/question-bank/provisioning/initialize',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
    return { job: res.job, idempotentReplay: Boolean(res.idempotentReplay) };
  },

  async listQuestionBankInitializationJobs(
    limit = 20,
    applicationInstanceId?: string
  ): Promise<QuestionBankInitializationJobDto[]> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      jobs: QuestionBankInitializationJobDto[];
    }>(
      `/api/v1/question-bank/provisioning/jobs${buildQuery({ limit })}`,
      { method: 'GET' },
      applicationInstanceId
    );
    return res.jobs || [];
  },

  async retryQuestionBankInitializationJob(
    jobId: string,
    applicationInstanceId?: string
  ): Promise<QuestionBankInitializationJobDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      job: QuestionBankInitializationJobDto;
    }>(
      `/api/v1/question-bank/provisioning/jobs/${encodeURIComponent(jobId)}/retry`,
      { method: 'POST', body: JSON.stringify({}) },
      applicationInstanceId
    );
    return res.job;
  },

  async cancelQuestionBankInitializationJob(
    jobId: string,
    applicationInstanceId?: string
  ): Promise<QuestionBankInitializationJobDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      job: QuestionBankInitializationJobDto;
    }>(
      `/api/v1/question-bank/provisioning/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
      applicationInstanceId
    );
    return res.job;
  },

  // --- School-Owned Textbooks Repository (Mode A) ---
  async listSchoolOwnedTextbooks(
    filters?: {
      subjectReferenceId?: string;
      classGradeName?: string;
      approvalStatus?: string;
      includeArchived?: boolean;
    },
    applicationInstanceId?: string
  ): Promise<SchoolOwnedTextbookDto[]> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      textbooks: SchoolOwnedTextbookDto[];
    }>(
      `/api/v1/question-bank/textbooks${buildQuery({
        subjectReferenceId: filters?.subjectReferenceId,
        classGradeName: filters?.classGradeName,
        approvalStatus: filters?.approvalStatus,
        includeArchived: filters?.includeArchived ? 'true' : undefined
      })}`,
      { method: 'GET' },
      applicationInstanceId
    );
    return res.textbooks || [];
  },

  async createSchoolOwnedTextbook(
    payload: CreateSchoolOwnedTextbookRequest,
    applicationInstanceId?: string
  ): Promise<SchoolOwnedTextbookDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      textbook: SchoolOwnedTextbookDto;
    }>(
      '/api/v1/question-bank/textbooks',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
    return res.textbook;
  },

  async updateSchoolOwnedTextbook(
    textbookId: string,
    payload: UpdateSchoolOwnedTextbookRequest,
    applicationInstanceId?: string
  ): Promise<SchoolOwnedTextbookDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      textbook: SchoolOwnedTextbookDto;
    }>(
      `/api/v1/question-bank/textbooks/${encodeURIComponent(textbookId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
      applicationInstanceId
    );
    return res.textbook;
  },

  async reviewSchoolOwnedTextbook(
    textbookId: string,
    approvalStatus: SchoolTextbookApprovalStatus,
    notes?: string,
    applicationInstanceId?: string
  ): Promise<SchoolOwnedTextbookDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      textbook: SchoolOwnedTextbookDto;
    }>(
      `/api/v1/question-bank/textbooks/${encodeURIComponent(textbookId)}/review`,
      { method: 'POST', body: JSON.stringify({ approvalStatus, notes: notes || '' }) },
      applicationInstanceId
    );
    return res.textbook;
  },

  async listSchoolOwnedTextbookVersions(
    textbookId: string,
    applicationInstanceId?: string
  ): Promise<SchoolOwnedTextbookVersionDto[]> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      versions: SchoolOwnedTextbookVersionDto[];
    }>(
      `/api/v1/question-bank/textbooks/${encodeURIComponent(textbookId)}/versions`,
      { method: 'GET' },
      applicationInstanceId
    );
    return res.versions || [];
  },

  // --- Assessment Blueprints & Blueprint-Driven Exam Construction ---
  async listAssessmentBlueprints(applicationInstanceId?: string): Promise<Array<Record<string, unknown>>> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      blueprints: Array<Record<string, unknown>>;
    }>('/api/v1/assessment-blueprints', { method: 'GET' }, applicationInstanceId);
    return res.blueprints || [];
  },

  async createAssessmentBlueprint(
    payload: {
      title: string;
      subjectReferenceId: string;
      classGradeName: string;
      term: string;
      curriculumVersionId?: string;
      assessmentType?: 'quiz' | 'test' | 'exam' | 'continuous_assessment';
      questionFormatsCount: Record<string, number>;
      totalMarks: number;
      difficultyMix?: Record<string, number>;
      timeAllowanceMinutes?: number;
      allowVerifiedPastQuestions?: boolean;
      allowAiPracticeQuestions?: boolean;
      selectedTopicIds?: string[];
    },
    applicationInstanceId?: string
  ): Promise<Record<string, unknown>> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      blueprint: Record<string, unknown>;
    }>(
      '/api/v1/assessment-blueprints',
      { method: 'POST', body: JSON.stringify(payload) },
      applicationInstanceId
    );
    return res.blueprint;
  },

  async constructExamFromBlueprint(
    blueprintId: string,
    payload?: BlueprintExamConstructionRequest,
    applicationInstanceId?: string
  ): Promise<{
    exam: Record<string, unknown>;
    blueprint: Record<string, unknown>;
    selectedQuestions: GeneratedAssessmentQuestionDto[];
    shortfallWarnings: string[];
  }> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      exam: Record<string, unknown>;
      blueprint: Record<string, unknown>;
      selectedQuestions: GeneratedAssessmentQuestionDto[];
      shortfallWarnings: string[];
    }>(
      `/api/v1/assessment-blueprints/${encodeURIComponent(blueprintId)}/construct-exam`,
      { method: 'POST', body: JSON.stringify(payload || {}) },
      applicationInstanceId
    );
    return {
      exam: res.exam,
      blueprint: res.blueprint,
      selectedQuestions: res.selectedQuestions || [],
      shortfallWarnings: res.shortfallWarnings || []
    };
  }
};
