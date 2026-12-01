import type {
  AssessmentGenerationJobDto,
  ConfidentialAnswerKeyDto,
  ConfidentialMarkingSchemeEntryDto,
  GeneratedAssessmentQuestionDto,
  GenerateSchoolAssessmentRequest,
  GenerateSchoolQuestionsRequest,
  GenerateVariableQuestionsRequest,
  PublishedExamSnapshotDto,
  SchoolAiUsageSummaryDto,
  SchoolAssessmentCategory,
  SchoolExamConfigurationDto,
  TextbookGroundingReference
} from '../../packages/shared-types/src/assessmentGeneration';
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
    decision: 'approved' | 'rejected',
    notes?: string,
    applicationInstanceId?: string
  ): Promise<GeneratedAssessmentQuestionDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      item: GeneratedAssessmentQuestionDto;
    }>(
      `/api/v1/question-bank/items/${encodeURIComponent(questionId)}/review`,
      { method: 'POST', body: JSON.stringify({ decision, notes: notes || '' }) },
      applicationInstanceId
    );
    return res.item;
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
      item: GeneratedAssessmentQuestionDto;
    }>(
      `/api/v1/question-bank/items/${encodeURIComponent(questionId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      applicationInstanceId
    );
    return res.item;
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

  async getUsageSummary(applicationInstanceId?: string): Promise<SchoolAiUsageSummaryDto> {
    const res = await unifiedApiClient.requestSchoolFlow<{
      success: boolean;
      usage: SchoolAiUsageSummaryDto;
    }>('/api/v1/assessments/usage', { method: 'GET' }, applicationInstanceId);
    return res.usage;
  }
};
