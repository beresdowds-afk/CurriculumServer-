import type { DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { SubjectCurriculum } from '../../src/types';
import { CentralCurriculumRepository } from './centralCurriculumRepository';
import {
  CurriculumAuditLoggingAdapter,
  CurriculumCoverageValidationAdapter,
  CurriculumDatabaseAccessAdapter,
  CurriculumPublicationApprovalAdapter,
  CurriculumRetrievalAdapter,
  CurriculumSourceImportAdapter,
  CurriculumVersionManagementAdapter,
  SchoolCurriculumAdoptionAdapter,
  type CurriculumAuditLoggerPort
} from './centralCurriculumAdapters';
import type { CurriculumMigrationReport } from './nerdcMigrationLoader';
import type { CurriculumVersionRecord } from './centralCurriculumTypes';
import {
  CurriculumAcquisitionOrchestrator,
  PostgresCurriculumAcquisitionStore
} from './acquisition/curriculumAcquisitionOrchestrator';
import { createCurriculumDocumentStoreFromEnv } from './acquisition/curriculumDocumentStore';
import { NerdcHttpClient } from './acquisition/nerdcHttpClient';
import {
  GoogleCloudTasksEnqueuer,
  resolveConfiguredNerdcOidcAudience,
  StandbyCloudTasksEnqueuer,
  type CloudTasksEnqueuerPort
} from './acquisition/nerdcOidcAndCloudTasks';
import {
  NERDC_PRODUCTION_SCHEDULE_CONTRACT,
  NerdcProductionTaskCoordinator,
  PostgresNerdcTaskStateStore
} from './acquisition/nerdcProductionExecution';
import type { Pool } from 'pg';

/**
 * Authoritative Central Curriculum Retrieval & Lifecycle Service.
 * Orchestrates dedicated operational adapters while maintaining strict isolation from
 * Central Textbooks and School-Instance Question Banks.
 */
export class CentralCurriculumService {
  readonly repository: CentralCurriculumRepository;
  readonly dbAdapter: CurriculumDatabaseAccessAdapter;
  readonly sourceImport: CurriculumSourceImportAdapter;
  readonly versionManagement: CurriculumVersionManagementAdapter;
  readonly retrieval: CurriculumRetrievalAdapter;
  readonly coverageValidation: CurriculumCoverageValidationAdapter;
  readonly publicationApproval: CurriculumPublicationApprovalAdapter;
  readonly schoolAdoption: SchoolCurriculumAdoptionAdapter;
  readonly auditLogger: CurriculumAuditLoggerPort;
  private readonly pool: DatabasePool;
  private acquisitionOrchestratorInstance: CurriculumAcquisitionOrchestrator | null = null;
  private productionCoordinatorInstance: NerdcProductionTaskCoordinator | null = null;

  constructor(pool: DatabasePool) {
    this.pool = pool;
    this.repository = new CentralCurriculumRepository(pool);
    this.dbAdapter = new CurriculumDatabaseAccessAdapter(this.repository);
    this.sourceImport = new CurriculumSourceImportAdapter(pool);
    this.versionManagement = new CurriculumVersionManagementAdapter(this.repository);
    this.retrieval = new CurriculumRetrievalAdapter(this.repository);
    this.coverageValidation = new CurriculumCoverageValidationAdapter(this.repository);
    this.publicationApproval = new CurriculumPublicationApprovalAdapter(this.versionManagement);
    this.schoolAdoption = new SchoolCurriculumAdoptionAdapter(this.repository);
    this.auditLogger = new CurriculumAuditLoggingAdapter(pool);
  }

  getAcquisitionOrchestrator(actor?: VerifiedTenantPrincipal): CurriculumAcquisitionOrchestrator {
    if (!this.acquisitionOrchestratorInstance) {
      const store = new PostgresCurriculumAcquisitionStore(this.pool as unknown as Pool);
      const documentStore = createCurriculumDocumentStoreFromEnv(process.env, {
        pool: this.pool as unknown as Pool,
      });
      const httpClient = new NerdcHttpClient();
      const systemPrincipal: VerifiedTenantPrincipal =
        actor ??
        createVerifiedTenantPrincipal({
          valid: true,
          context: {
            tenantId: 'control-plane',
            appId: 'curriculum-server',
            schoolName: 'Curriculum Server Control Plane',
            subscriptionTier: 'enterprise',
            status: 'ACTIVE',
            databaseName: 'curriculum_server_control_plane',
            storageNamespace: 'control-plane',
            issuer: 'curriculum-server-control-plane',
            audience: 'curriculum-server-api',
            role: 'super_admin',
            userId: 'central-curriculum-acquisition',
            email: 'curriculum-acquisition@curriculumserver.local',
            sessionId: 'system-acquisition',
            permissions: [],
            issuedAt: Date.now(),
            expiresAt: Date.now() + 3600_000,
            tokenSignature: 'system-internal',
          }
        });
      this.acquisitionOrchestratorInstance = new CurriculumAcquisitionOrchestrator({
        store,
        documentStore,
        httpClient,
        getPublishedClassStats: () => this.repository.getPublishedClassStats(systemPrincipal)
      });
    }
    return this.acquisitionOrchestratorInstance;
  }

  getProductionExecutionCoordinator(options?: {
    env?: NodeJS.ProcessEnv;
    tasksEnqueuer?: CloudTasksEnqueuerPort;
  }): NerdcProductionTaskCoordinator {
    if (options?.tasksEnqueuer || options?.env || !this.productionCoordinatorInstance) {
      const env = options?.env ?? process.env;
      const orchestrator = this.getAcquisitionOrchestrator();
      const taskStore = new PostgresNerdcTaskStateStore(this.pool as unknown as Pool);
      const dispatchEnabled = env.NERDC_CLOUD_TASKS_DISPATCH_ENABLED === 'true';
      const tasksEnqueuer: CloudTasksEnqueuerPort =
        options?.tasksEnqueuer ??
        (dispatchEnabled
          ? new GoogleCloudTasksEnqueuer({
              projectId: (env.NERDC_GCP_PROJECT_ID || NERDC_PRODUCTION_SCHEDULE_CONTRACT.projectId).trim(),
              region: (env.NERDC_GCP_REGION || NERDC_PRODUCTION_SCHEDULE_CONTRACT.region).trim(),
            })
          : new StandbyCloudTasksEnqueuer());
      const baseUrl = (
        env.NERDC_CLOUD_RUN_BASE_URL ||
        env.CLOUD_RUN_SERVICE_URL ||
        NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudRunServiceUrl
      )
        .trim()
        .replace(/\/+$/, '');
      const workerTargetUrl =
        env.NERDC_WORKER_TARGET_URL?.trim() ||
        `${baseUrl}${NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerEndpointPath}`;
      const coordinator = new NerdcProductionTaskCoordinator({
        orchestrator,
        taskStore,
        tasksEnqueuer,
        workerTargetUrl,
        expectedOidcAudience: resolveConfiguredNerdcOidcAudience(env),
      });
      if (!options?.tasksEnqueuer && !options?.env) {
        this.productionCoordinatorInstance = coordinator;
      }
      return coordinator;
    }
    return this.productionCoordinatorInstance;
  }

  async importNerdcDataset(
    actor: VerifiedTenantPrincipal,
    datasets?: readonly SubjectCurriculum[]
  ): Promise<CurriculumMigrationReport> {
    const report = await this.sourceImport.importNerdcBaseline(actor, datasets);
    await this.auditLogger.recordEvent(actor, {
      action: 'central_curriculum_nerdc_imported',
      targetResource: 'central_curriculum:NERDC',
      outcome: 'success',
      metadata: {
        subjectsMigrated: report.subjectsMigrated,
        topicsMigrated: report.topicsMigrated,
        objectivesMigrated: report.objectivesMigrated,
        isOfficialVerified: report.isOfficialVerified
      }
    }).catch(() => {});
    return report;
  }

  async registerFrameworkHierarchy(
    actor: VerifiedTenantPrincipal,
    input: Parameters<CentralCurriculumRepository['registerFrameworkHierarchy']>[1]
  ): Promise<{ frameworkId: string }> {
    const res = await this.repository.registerFrameworkHierarchy(actor, input);
    await this.auditLogger.recordEvent(actor, {
      action: 'central_curriculum_framework_registered',
      targetResource: `framework:${res.frameworkId}`,
      outcome: 'success',
      metadata: { countryIso: input.country.isoCode, authorityCode: input.authority.code }
    }).catch(() => {});
    return res;
  }

  async createVersion(
    actor: VerifiedTenantPrincipal,
    input: Parameters<CentralCurriculumRepository['createVersion']>[1]
  ): Promise<CurriculumVersionRecord> {
    const version = await this.versionManagement.createDraftVersion(actor, input);
    await this.auditLogger.recordEvent(actor, {
      action: 'central_curriculum_version_created',
      targetResource: `curriculum_version:${version.id}`,
      outcome: 'success'
    }).catch(() => {});
    return version;
  }

  async submitVersionForReview(
    actor: VerifiedTenantPrincipal,
    versionId: string,
    notes?: string
  ): Promise<CurriculumVersionRecord> {
    const version = await this.versionManagement.submitForReview(actor, versionId, notes);
    await this.auditLogger.recordEvent(actor, {
      action: 'central_curriculum_version_submitted_review',
      targetResource: `curriculum_version:${version.id}`,
      outcome: 'success'
    }).catch(() => {});
    return version;
  }

  async approveVersion(
    actor: VerifiedTenantPrincipal,
    versionId: string,
    notes?: string
  ): Promise<CurriculumVersionRecord> {
    const version = await this.versionManagement.approveVersion(actor, versionId, notes);
    await this.auditLogger.recordEvent(actor, {
      action: 'central_curriculum_version_approved',
      targetResource: `curriculum_version:${version.id}`,
      outcome: 'success',
      metadata: { notes: notes || '' }
    }).catch(() => {});
    return version;
  }

  async publishVersion(
    actor: VerifiedTenantPrincipal,
    versionId: string
  ): Promise<CurriculumVersionRecord> {
    const version = await this.versionManagement.publishVersion(actor, versionId);
    // Notify affected school instances WITHOUT overwriting their active adopted version
    const notification = await this.schoolAdoption
      .notifySchoolsOfPublishedUpdate(actor, {
        frameworkId: version.frameworkId,
        newPublishedVersionId: version.id,
        previousVersionId: version.supersedesVersionId ?? null
      })
      .catch(() => ({ notifiedAdoptionCount: 0, affectedTenantIds: [] }));
    await this.auditLogger.recordEvent(actor, {
      action: 'central_curriculum_version_published',
      targetResource: `curriculum_version:${version.id}`,
      outcome: 'success',
      metadata: {
        notifiedSchoolAdoptions: notification.notifiedAdoptionCount,
        affectedTenantCount: notification.affectedTenantIds.length
      }
    }).catch(() => {});
    return version;
  }

  async supersedeVersion(
    actor: VerifiedTenantPrincipal,
    versionId: string,
    supersededByVersionId?: string | null,
    notes?: string
  ): Promise<CurriculumVersionRecord> {
    const version = await this.versionManagement.supersedeVersion(actor, versionId, supersededByVersionId, notes);
    await this.auditLogger.recordEvent(actor, {
      action: 'central_curriculum_version_superseded',
      targetResource: `curriculum_version:${version.id}`,
      outcome: 'success',
      metadata: { supersededByVersionId: supersededByVersionId || null }
    }).catch(() => {});
    return version;
  }
}
