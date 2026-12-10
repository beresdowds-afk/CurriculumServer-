import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { BulkImportParseRequest, BulkImportPreviewResult } from './bulkImportParser';
import { InstanceQuestionBankRepository } from './instanceQuestionBankRepository';
import type {
  BulkImportCommitOptions,
  BulkImportCommitResult,
  InstanceAssessmentBlueprint,
  InstanceAssessmentRecord,
  InstanceExamConfiguration,
  InstanceQuestionCategory,
  InstanceQuestionItem,
  QuestionDeleteOrArchiveResult,
  QuestionReviewStatus,
  SeedDatasetInstallOptions,
  SeedDatasetInstallResult
} from './instanceQuestionBankTypes';
import { listCuratedSampleDatasets } from './sampleExamDataset';

/**
 * School-instance-owned Question Bank and Assessment Service.
 * Completely independent from Central Curriculum & Central Textbook services.
 * All records live inside each school's tenant-isolated PostgreSQL tables.
 */
export class InstanceQuestionBankService {
  readonly repository: InstanceQuestionBankRepository;

  constructor(pool: DatabasePool) {
    this.repository = new InstanceQuestionBankRepository(pool);
  }

  listCategories(tenant: VerifiedTenantPrincipal, applicationInstanceId: string): Promise<InstanceQuestionCategory[]> {
    return this.repository.listCategories(tenant, applicationInstanceId);
  }

  createCategory(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: { name: string; description?: string; subjectReferenceId?: string },
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionCategory> {
    return this.repository.createCategory(tenant, applicationInstanceId, input, actorPrincipal);
  }

  updateCategory(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    categoryId: string,
    input: { name?: string; description?: string; subjectReferenceId?: string | null },
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionCategory> {
    return this.repository.updateCategory(tenant, applicationInstanceId, categoryId, input, actorPrincipal);
  }

  listQuestions(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    filter?: {
      subjectReferenceId?: string;
      classGradeName?: string;
      questionType?: string;
      reviewStatus?: string;
      difficulty?: string;
      categoryId?: string;
      includeArchived?: boolean;
    }
  ): Promise<InstanceQuestionItem[]> {
    return this.repository.listQuestions(tenant, applicationInstanceId, filter);
  }

  createQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: Parameters<InstanceQuestionBankRepository['createQuestion']>[2],
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem> {
    return this.repository.createQuestion(tenant, applicationInstanceId, input, actorPrincipal);
  }

  submitQuestionForReview(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem> {
    return this.repository.submitQuestionForReview(tenant, applicationInstanceId, questionId, actorPrincipal);
  }

  reviewQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    reviewStatus: QuestionReviewStatus,
    actorPrincipal?: AuthorizedPrincipal,
    reason?: string
  ): Promise<InstanceQuestionItem> {
    return this.repository.reviewQuestion(tenant, applicationInstanceId, questionId, reviewStatus, actorPrincipal, reason);
  }

  archiveQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    reason?: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem> {
    return this.repository.archiveQuestion(tenant, applicationInstanceId, questionId, reason, actorPrincipal);
  }

  deleteOrArchiveQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    actorPrincipal?: AuthorizedPrincipal,
    reason?: string
  ): Promise<QuestionDeleteOrArchiveResult> {
    return this.repository.deleteOrArchiveQuestion(tenant, applicationInstanceId, questionId, actorPrincipal, reason);
  }

  deleteQuestion(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<boolean> {
    return this.repository.deleteQuestion(tenant, applicationInstanceId, questionId, actorPrincipal);
  }

  listBlueprints(tenant: VerifiedTenantPrincipal, applicationInstanceId: string): Promise<InstanceAssessmentBlueprint[]> {
    return this.repository.listBlueprints(tenant, applicationInstanceId);
  }

  createBlueprint(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: Parameters<InstanceQuestionBankRepository['createBlueprint']>[2],
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceAssessmentBlueprint> {
    return this.repository.createBlueprint(tenant, applicationInstanceId, input, actorPrincipal);
  }

  constructExamFromBlueprint(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    blueprintId: string,
    options?: Parameters<InstanceQuestionBankRepository['constructExamFromBlueprint']>[3],
    actorPrincipal?: AuthorizedPrincipal
  ) {
    return this.repository.constructExamFromBlueprint(tenant, applicationInstanceId, blueprintId, options, actorPrincipal);
  }

  listExamConfigurations(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<InstanceExamConfiguration[]> {
    return this.repository.listExamConfigurations(tenant, applicationInstanceId);
  }

  createExamConfiguration(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: Parameters<InstanceQuestionBankRepository['createExamConfiguration']>[2],
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceExamConfiguration> {
    return this.repository.createExamConfiguration(tenant, applicationInstanceId, input, actorPrincipal);
  }

  recordAssessmentSubmission(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: Parameters<InstanceQuestionBankRepository['recordAssessmentSubmission']>[2],
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceAssessmentRecord> {
    return this.repository.recordAssessmentSubmission(tenant, applicationInstanceId, input, actorPrincipal);
  }

  listAssessmentRecords(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    examConfigurationId?: string
  ): Promise<InstanceAssessmentRecord[]> {
    return this.repository.listAssessmentRecords(tenant, applicationInstanceId, examConfigurationId);
  }

  listSeedDatasets() {
    return listCuratedSampleDatasets();
  }

  installSeedDataset(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    options: SeedDatasetInstallOptions,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<SeedDatasetInstallResult> {
    return this.repository.installCuratedSeedDataset(tenant, applicationInstanceId, options, actorPrincipal);
  }

  listSeedDatasetInstallations(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    limit?: number
  ) {
    return this.repository.listSeedDatasetInstallations(tenant, applicationInstanceId, limit);
  }

  previewBulkImport(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    request: BulkImportParseRequest,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<BulkImportPreviewResult> {
    return this.repository.previewBulkQuestionImport(tenant, applicationInstanceId, request, actorPrincipal);
  }

  commitBulkImport(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    options: BulkImportCommitOptions,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<BulkImportCommitResult> {
    return this.repository.commitBulkQuestionImport(tenant, applicationInstanceId, options, actorPrincipal);
  }

  listBulkImportBatches(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    limit?: number
  ) {
    return this.repository.listBulkImportBatches(tenant, applicationInstanceId, limit);
  }

  async seedStarterPastQuestions(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem[]> {
    const result = await this.repository.installCuratedSeedDataset(
      tenant,
      applicationInstanceId,
      {
        datasetId: 'curated-nigeria-secondary-sample-papers',
        itemKeys: ['mth-ss3-obj-001', 'chm-ss2-obj-001']
      },
      actorPrincipal
    );
    return result.installedQuestions;
  }

  async seedStarterTheoryQuestions(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem[]> {
    const result = await this.repository.installCuratedSeedDataset(
      tenant,
      applicationInstanceId,
      {
        datasetId: 'curated-nigeria-secondary-sample-papers',
        itemKeys: ['mth-ss3-thy-001']
      },
      actorPrincipal
    );
    return result.installedQuestions;
  }

  async seedStarterPracticalQuestions(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<InstanceQuestionItem[]> {
    const result = await this.repository.installCuratedSeedDataset(
      tenant,
      applicationInstanceId,
      {
        datasetId: 'curated-nigeria-secondary-sample-papers',
        itemKeys: ['chm-ss3-prac-001']
      },
      actorPrincipal
    );
    return result.installedQuestions;
  }
}
