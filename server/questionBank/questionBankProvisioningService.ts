import crypto from 'node:crypto';
import {
  QUESTION_BANK_PROVISIONING_FEATURE_ID,
  type AiGenerationEntitlementConfig,
  type AssessmentBlueprintPolicyConfig,
  type BulkImportPermissionsConfig,
  type ConfigureQuestionBankProvisioningRequest,
  type ExternalBackupDestinationType,
  type ManagedStorageEntitlementConfig,
  type ModeSwitchAuditEntry,
  type QuestionBankContentSourceMode,
  type QuestionBankInitializationJobCheckpoint,
  type QuestionBankInitializationJobDto,
  type QuestionBankProvisioningConfigDto,
  type QuestionBankProvisioningOverviewDto,
  type ReviewApprovalPolicyConfig,
  type StarterPackageConfig,
  type StartQuestionBankInitializationRequest,
  type SwitchQuestionBankSourceModeRequest,
  type TextbookStorageArrangement
} from '../../packages/shared-types/src/questionBankProvisioning';
import { validateQuestionBankContentProvisioningConfig } from '../../src/data/canonicalSchoolFeatureCatalog';
import type { SchoolAssessmentGenerationService } from '../assessments/assessmentGenerationService';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { CentralStorageService } from '../storage/centralStorageService';
import { ServerSecretVault } from '../storageAndDatabaseManager';
import type { InstanceQuestionBankService } from './instanceQuestionBankService';
import { SchoolTextbookRepository } from './schoolTextbookRepository';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const MODE_SWITCH_AUTHORIZED_ROLES = new Set([
  'proprietor',
  'tenant_admin',
  'principal',
  'principal_administrator',
  'super_admin',
  'platform_admin'
]);

const VALID_BACKUP_TYPES = new Set<ExternalBackupDestinationType>([
  'google_drive',
  'google_cloud_storage',
  's3_compatible',
  'other_authorized'
]);

export class QuestionBankProvisioningError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_ERROR'
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'FEATURE_DISABLED'
      | 'STORAGE_COST_APPROVAL_REQUIRED'
      | 'AI_ENTITLEMENT_REQUIRED'
      | 'AI_QUOTA_EXCEEDED'
      | 'CONFLICT'
      | 'JOB_RETRY_LIMIT_EXCEEDED'
      | 'EXTERNAL_SERVICE_UNAVAILABLE',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'QuestionBankProvisioningError';
  }
}

export interface QuestionBankProvisioningServiceDeps {
  pool: DatabasePool;
  questionBankService: InstanceQuestionBankService;
  schoolTextbookRepository?: SchoolTextbookRepository;
  centralStorageService?: CentralStorageService;
  getSchoolAssessmentRuntime?: () => {
    service: SchoolAssessmentGenerationService;
    resolveSchoolId: (tenant: VerifiedTenantPrincipal, instanceId: string) => Promise<string>;
  } | null;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
}

function defaultStarterConfig(overrides?: Partial<StarterPackageConfig>): StarterPackageConfig {
  return {
    enabled: overrides?.enabled ?? true,
    datasetIds:
      Array.isArray(overrides?.datasetIds) && overrides.datasetIds.length > 0
        ? overrides.datasetIds.map(s => String(s).trim()).filter(Boolean)
        : ['curated-nigeria-secondary-sample-papers'],
    autoInstallOnInitialize: overrides?.autoInstallOnInitialize ?? true,
    requireReviewBeforeExamUse: overrides?.requireReviewBeforeExamUse ?? true
  };
}

function defaultBulkImportConfig(overrides?: Partial<BulkImportPermissionsConfig>): BulkImportPermissionsConfig {
  const validFormats = new Set(['csv', 'xlsx', 'json']);
  const formats = Array.isArray(overrides?.allowedFormats)
    ? overrides.allowedFormats.filter(f => validFormats.has(f))
    : ['csv', 'xlsx', 'json'];
  return {
    enabled: overrides?.enabled ?? true,
    allowedFormats: (formats.length > 0 ? formats : ['csv', 'xlsx', 'json']) as Array<'csv' | 'xlsx' | 'json'>,
    allowedRoles:
      Array.isArray(overrides?.allowedRoles) && overrides.allowedRoles.length > 0
        ? overrides.allowedRoles.map(r => String(r).trim()).filter(Boolean)
        : ['proprietor', 'principal', 'vice_principal_academic', 'examination_officer', 'department_head', 'teacher'],
    defaultImportMode: overrides?.defaultImportMode === 'partial_verified' ? 'partial_verified' : 'atomic'
  };
}

function defaultBlueprintConfig(overrides?: Partial<AssessmentBlueprintPolicyConfig>): AssessmentBlueprintPolicyConfig {
  return {
    enabled: overrides?.enabled ?? true,
    requireApprovedQuestionsOnly: true, // Non-bypassable invariant
    allowAiPracticeQuestions: overrides?.allowAiPracticeQuestions ?? true,
    allowVerifiedPastQuestions: overrides?.allowVerifiedPastQuestions ?? true
  };
}

function defaultReviewPolicy(overrides?: Partial<ReviewApprovalPolicyConfig>): ReviewApprovalPolicyConfig {
  return {
    requireFormalApprovalForExams: true, // Non-bypassable invariant
    allowChangesRequestedLoop: overrides?.allowChangesRequestedLoop ?? true,
    reviewerRoles:
      Array.isArray(overrides?.reviewerRoles) && overrides.reviewerRoles.length > 0
        ? overrides.reviewerRoles.map(r => String(r).trim()).filter(Boolean)
        : ['proprietor', 'principal', 'vice_principal_academic', 'examination_officer', 'department_head'],
    requireReviewNotesOnRejection: overrides?.requireReviewNotesOnRejection ?? true
  };
}

function defaultManagedStorageConfig(
  overrides?: Partial<ManagedStorageEntitlementConfig>,
  approvedBy?: string | null,
  approvedAt?: string | null
): ManagedStorageEntitlementConfig {
  const provider =
    overrides?.provider === 'google_drive' || overrides?.provider === 'hybrid'
      ? overrides.provider
      : 'google_cloud_storage';
  return {
    enabled: Boolean(overrides?.enabled),
    provider,
    quotaBytes: Math.max(10 * 1024 * 1024, Number(overrides?.quotaBytes ?? 5 * 1024 * 1024 * 1024)),
    maxSingleFileBytes: Math.max(1 * 1024 * 1024, Number(overrides?.maxSingleFileBytes ?? 100 * 1024 * 1024)),
    retentionDays: Math.min(3650, Math.max(30, Number(overrides?.retentionDays ?? 1825))),
    costPlanTier: String(overrides?.costPlanTier || 'school_textbook_storage_standard').trim(),
    costApprovedBy: approvedBy ?? overrides?.costApprovedBy ?? null,
    costApprovedAt: approvedAt ?? overrides?.costApprovedAt ?? null,
    costAcknowledged: Boolean(overrides?.costAcknowledged)
  };
}

function defaultAiEntitlementConfig(
  overrides?: Partial<AiGenerationEntitlementConfig>,
  approvedBy?: string | null,
  approvedAt?: string | null
): AiGenerationEntitlementConfig {
  return {
    enabled: Boolean(overrides?.enabled),
    entitlementPlanCode: String(overrides?.entitlementPlanCode || 'central_ai_question_bank_standard').trim(),
    maxInitialQuestionsPerSubjectClass: Math.min(
      50,
      Math.max(1, Number(overrides?.maxInitialQuestionsPerSubjectClass ?? 10))
    ),
    maxTotalInitialQuestions: Math.min(2000, Math.max(1, Number(overrides?.maxTotalInitialQuestions ?? 120))),
    maxMonthlyQuestions: Math.min(10000, Math.max(1, Number(overrides?.maxMonthlyQuestions ?? 500))),
    maxMonthlyTokens: Math.min(50_000_000, Math.max(10_000, Number(overrides?.maxMonthlyTokens ?? 2_000_000))),
    requireApprovedCentralTextbooksOnly: true, // Non-bypassable invariant
    autoMarkPendingReview: true, // Non-bypassable invariant
    costApprovedBy: approvedBy ?? overrides?.costApprovedBy ?? null,
    costApprovedAt: approvedAt ?? overrides?.costApprovedAt ?? null,
    costAcknowledged: Boolean(overrides?.costAcknowledged)
  };
}

function buildDisabledDefaultConfig(tenantId: string, applicationInstanceId: string): QuestionBankProvisioningConfigDto {
  const now = new Date().toISOString();
  return {
    tenantId,
    applicationInstanceId,
    featureId: QUESTION_BANK_PROVISIONING_FEATURE_ID,
    enabled: false,
    sourceMode: 'school_owned_textbooks',
    enabledSubjects: [],
    enabledClassLevels: [],
    curriculumVersionId: 'NERDC-9YEAR-BASIC-2024',
    starterPackageConfig: defaultStarterConfig(),
    bulkImportPermissions: defaultBulkImportConfig(),
    blueprintConfig: defaultBlueprintConfig(),
    reviewApprovalPolicy: defaultReviewPolicy(),
    storageArrangement: 'none',
    managedStorageEntitlement: defaultManagedStorageConfig({ enabled: false, costAcknowledged: false }),
    externalBackupConfig: {
      enabled: false,
      destinationType: null,
      destinationRef: null,
      hasEncryptedCredentials: false,
      authoritativeNote: 'postgresql_remains_authoritative_primary_store'
    },
    aiEntitlement: defaultAiEntitlementConfig({ enabled: false, costAcknowledged: false }),
    initializationStatus: 'disabled',
    modeSwitchHistory: [],
    updatedBy: null,
    createdAt: now,
    updatedAt: now
  };
}

function mapConfigRow(row: Record<string, unknown>): QuestionBankProvisioningConfigDto {
  const storageArrangement = (row.storage_arrangement || 'none') as TextbookStorageArrangement;
  return {
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    featureId: QUESTION_BANK_PROVISIONING_FEATURE_ID,
    enabled: Boolean(row.enabled),
    sourceMode: String(row.source_mode) as QuestionBankContentSourceMode,
    enabledSubjects: Array.isArray(row.enabled_subjects) ? row.enabled_subjects.map(String) : [],
    enabledClassLevels: Array.isArray(row.enabled_class_levels) ? row.enabled_class_levels.map(String) : [],
    curriculumVersionId: row.curriculum_version_id ? String(row.curriculum_version_id) : 'NERDC-9YEAR-BASIC-2024',
    starterPackageConfig: defaultStarterConfig((row.starter_package_config || {}) as Record<string, unknown>),
    bulkImportPermissions: defaultBulkImportConfig((row.bulk_import_permissions || {}) as Record<string, unknown>),
    blueprintConfig: defaultBlueprintConfig((row.blueprint_config || {}) as Record<string, unknown>),
    reviewApprovalPolicy: defaultReviewPolicy((row.review_approval_policy || {}) as Record<string, unknown>),
    storageArrangement,
    managedStorageEntitlement: defaultManagedStorageConfig(
      (row.managed_storage_entitlement || {}) as Record<string, unknown>,
      row.storage_cost_approved_by ? String(row.storage_cost_approved_by) : null,
      row.storage_cost_approved_at ? toIso(row.storage_cost_approved_at) : null
    ),
    externalBackupConfig: {
      enabled: storageArrangement === 'school_owned_external_backup' && Boolean(row.backup_destination_ref),
      destinationType: (row.backup_destination_type as ExternalBackupDestinationType) || null,
      destinationRef: row.backup_destination_ref ? String(row.backup_destination_ref) : null,
      hasEncryptedCredentials: Boolean(row.backup_credential_envelope && String(row.backup_credential_envelope).length > 0),
      authoritativeNote: 'postgresql_remains_authoritative_primary_store'
    },
    aiEntitlement: defaultAiEntitlementConfig(
      (row.ai_entitlement || {}) as Record<string, unknown>,
      row.ai_cost_approved_by ? String(row.ai_cost_approved_by) : null,
      row.ai_cost_approved_at ? toIso(row.ai_cost_approved_at) : null
    ),
    initializationStatus: (row.initialization_status ? String(row.initialization_status) : (row.enabled ? 'not_started' : 'disabled')) as QuestionBankProvisioningConfigDto['initializationStatus'],
    modeSwitchHistory: Array.isArray(row.mode_switch_history) ? (row.mode_switch_history as QuestionBankProvisioningConfigDto['modeSwitchHistory']) : [],
    updatedBy: row.updated_by ? String(row.updated_by) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapJobRow(row: Record<string, unknown>): QuestionBankInitializationJobDto {
  const checkpoint = (row.checkpoint_json && typeof row.checkpoint_json === 'object' ? row.checkpoint_json : {}) as Partial<QuestionBankInitializationJobCheckpoint>;
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: row.school_id ? String(row.school_id) : null,
    applicationInstanceId: String(row.application_instance_id),
    idempotencyKey: String(row.idempotency_key),
    sourceMode: String(row.source_mode) as QuestionBankContentSourceMode,
    status: String(row.status) as QuestionBankInitializationJobDto['status'],
    scopeConfig: (row.scope_config || { subjects: [], classLevels: [], curriculumVersionId: 'NERDC-9YEAR-BASIC-2024' }) as QuestionBankInitializationJobDto['scopeConfig'],
    maxQuestionsCap: Number(row.max_questions_cap ?? 100),
    targetItemsCount: Number(row.target_items_count ?? 0),
    processedItemsCount: Number(row.processed_items_count ?? 0),
    createdQuestionsCount: Number(row.created_questions_count ?? 0),
    skippedDuplicatesCount: Number(row.skipped_duplicates_count ?? 0),
    failedItemsCount: Number(row.failed_items_count ?? 0),
    checkpoint: {
      completedPairs: Array.isArray(checkpoint.completedPairs) ? checkpoint.completedPairs : [],
      nextPairIndex: Number(checkpoint.nextPairIndex ?? 0),
      starterDatasetInstalled: Boolean(checkpoint.starterDatasetInstalled),
      lastError: checkpoint.lastError ?? null
    },
    retryCount: Number(row.retry_count ?? 0),
    maxRetries: Number(row.max_retries ?? 3),
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    requestedBy: String(row.requested_by),
    startedAt: row.started_at ? toIso(row.started_at) : null,
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

/**
 * Authoritative service governing the optional, provisionable school feature:
 * "Question Bank & Content Provisioning" (`school_question_bank_content_provisioning`).
 *
 * Coordinates mutually exclusive Mode A (`school_owned_textbooks`) and Mode B (`central_ai_textbook_bank`)
 * while persisting all school-owned data strictly into PostgreSQL with Forced RLS.
 */
export class QuestionBankProvisioningService {
  readonly schoolTextbooks: SchoolTextbookRepository;

  constructor(private readonly deps: QuestionBankProvisioningServiceDeps) {
    this.schoolTextbooks =
      deps.schoolTextbookRepository || new SchoolTextbookRepository(deps.pool, deps.centralStorageService);
  }

  private assertScope(tenant: VerifiedTenantPrincipal, applicationInstanceId: string) {
    if (!tenant?.tenantId || !UUID_RE.test(tenant.tenantId)) {
      throw new QuestionBankProvisioningError('VALIDATION_ERROR', 'Valid tenant UUID is required.', 400);
    }
    if (!applicationInstanceId || !UUID_RE.test(applicationInstanceId)) {
      throw new QuestionBankProvisioningError('VALIDATION_ERROR', 'Valid applicationInstanceId UUID is required.', 400);
    }
  }

  private assertManageAuthorization(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    actorPrincipal?: AuthorizedPrincipal
  ) {
    if (actorPrincipal) {
      const hasPerm =
        actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankProvisioningManage, 'application_instance', applicationInstanceId) ||
        actorPrincipal.hasPermissionFor(PERMISSIONS.schoolConfigurationManage, 'application_instance', applicationInstanceId) ||
        actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId);
      if (!hasPerm) {
        throw new QuestionBankProvisioningError(
          'FORBIDDEN',
          'Missing question_bank.provisioning.manage permission for this school instance.',
          403
        );
      }
    }
    const role = (actorPrincipal?.roles?.[0] || tenant.role || '').toLowerCase();
    if (role && !MODE_SWITCH_AUTHORIZED_ROLES.has(role)) {
      throw new QuestionBankProvisioningError(
        'FORBIDDEN',
        `Role '${role}' is not authorized to configure Question Bank & Content Provisioning. Proprietor or authorised school administrator required.`,
        403
      );
    }
  }

  private async assertInstanceOwnership(
    client: DatabaseClient,
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ) {
    const res = await client.query<{ id: string }>(
      `SELECT id FROM production.application_instances WHERE tenant_id = $1 AND id = $2`,
      [tenant.tenantId, applicationInstanceId]
    );
    if ((res.rowCount ?? 0) === 0) {
      throw new QuestionBankProvisioningError(
        'FORBIDDEN',
        `Application instance ${applicationInstanceId} does not belong to tenant ${tenant.tenantId}.`,
        403
      );
    }
  }

  private async writeAudit(
    client: DatabaseClient,
    tenant: VerifiedTenantPrincipal,
    actorPrincipal: AuthorizedPrincipal | undefined,
    action: string,
    metadata: Record<string, unknown>
  ) {
    const actorUserId = actorPrincipal?.userId || tenant.userId || null;
    await client.query(
      `INSERT INTO production.audit_events (tenant_id, actor_user_id, action, resource_type, metadata)
       VALUES ($1, $2, $3, 'instance_qb_provisioning', $4::jsonb)`,
      [tenant.tenantId, actorUserId && UUID_RE.test(actorUserId) ? actorUserId : null, action, JSON.stringify(metadata)]
    );
  }

  async getConfig(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<QuestionBankProvisioningConfigDto> {
    this.assertScope(tenant, applicationInstanceId);
    return withTenantTransaction(this.deps.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT * FROM production.instance_qb_provisioning_configs
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [tenant.tenantId, applicationInstanceId]
      );
      if ((res.rowCount ?? 0) === 0) {
        return buildDisabledDefaultConfig(tenant.tenantId, applicationInstanceId);
      }
      return mapConfigRow(res.rows[0]);
    });
  }

  async configureProvisioning(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    request: ConfigureQuestionBankProvisioningRequest,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<QuestionBankProvisioningConfigDto> {
    this.assertScope(tenant, applicationInstanceId);
    this.assertManageAuthorization(tenant, applicationInstanceId, actorPrincipal);

    const catalogValidation = validateQuestionBankContentProvisioningConfig(request);
    if (!catalogValidation.valid) {
      throw new QuestionBankProvisioningError('VALIDATION_ERROR', catalogValidation.errors.join(' '), 400);
    }

    const enabled = Boolean(request.enabled);
    const sourceMode = request.sourceMode;
    if (sourceMode !== 'school_owned_textbooks' && sourceMode !== 'central_ai_textbook_bank') {
      throw new QuestionBankProvisioningError(
        'VALIDATION_ERROR',
        `Invalid sourceMode '${String(sourceMode)}'. Must be mutually exclusive 'school_owned_textbooks' or 'central_ai_textbook_bank'.`,
        400
      );
    }

    // Mode B never requires school-owned textbook storage
    const storageArrangement: TextbookStorageArrangement =
      !enabled || sourceMode === 'central_ai_textbook_bank'
        ? 'none'
        : request.storageArrangement || 'none';

    const actorId = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_proprietor';
    const actorRole = actorPrincipal?.roles?.[0] || tenant.role || 'proprietor';
    const nowIso = new Date().toISOString();

    // Enforce explicit proprietor cost approval for Option 1 (Additional Managed Storage)
    let managedStorage = defaultManagedStorageConfig(request.managedStorageEntitlement);
    let storageCostApprovedBy: string | null = null;
    let storageCostApprovedAt: string | null = null;
    if (enabled && sourceMode === 'school_owned_textbooks' && storageArrangement === 'additional_managed_storage') {
      if (!managedStorage.costAcknowledged) {
        throw new QuestionBankProvisioningError(
          'STORAGE_COST_APPROVAL_REQUIRED',
          'Additional managed textbook storage requires explicit proprietor cost and storage entitlement approval.',
          402
        );
      }
      managedStorage = {
        ...managedStorage,
        enabled: true,
        costApprovedBy: actorId,
        costApprovedAt: nowIso
      };
      storageCostApprovedBy = actorId;
      storageCostApprovedAt = nowIso;
    } else {
      managedStorage = { ...managedStorage, enabled: false };
    }

    // Encrypt optional external backup credentials via ServerSecretVault (NEVER plaintext!)
    let backupDestinationType: ExternalBackupDestinationType | null = null;
    let backupDestinationRef: string | null = null;
    let encryptedBackupEnvelope: string | null = null;
    if (enabled && sourceMode === 'school_owned_textbooks' && storageArrangement === 'school_owned_external_backup') {
      const ext = request.externalBackupConfig;
      if (!ext || !ext.destinationType || !VALID_BACKUP_TYPES.has(ext.destinationType)) {
        throw new QuestionBankProvisioningError(
          'VALIDATION_ERROR',
          'School-owned external backup requires a valid destinationType (google_drive, google_cloud_storage, s3_compatible, or other_authorized).',
          400
        );
      }
      const ref = String(ext.destinationRef || '').trim();
      if (ref.length < 3 || ref.length > 300) {
        throw new QuestionBankProvisioningError(
          'VALIDATION_ERROR',
          'School-owned external backup requires a destinationRef (3-300 characters).',
          400
        );
      }
      backupDestinationType = ext.destinationType;
      backupDestinationRef = ref;
      if (ext.credentialPayload && ext.credentialPayload.trim().length > 0) {
        encryptedBackupEnvelope = ServerSecretVault.encrypt(ext.credentialPayload.trim());
      }
    }

    // Enforce explicit AI entitlement & cost approval for Mode B (Central AI Textbook Bank)
    let aiEntitlement = defaultAiEntitlementConfig(request.aiEntitlement);
    let aiCostApprovedBy: string | null = null;
    let aiCostApprovedAt: string | null = null;
    if (enabled && sourceMode === 'central_ai_textbook_bank') {
      if (!aiEntitlement.costAcknowledged) {
        throw new QuestionBankProvisioningError(
          'AI_ENTITLEMENT_REQUIRED',
          'Mode B (Central AI Textbook Bank) requires explicit proprietor AI entitlement and usage-cap approval.',
          402
        );
      }
      aiEntitlement = {
        ...aiEntitlement,
        enabled: true,
        costApprovedBy: actorId,
        costApprovedAt: nowIso
      };
      aiCostApprovedBy = actorId;
      aiCostApprovedAt = nowIso;
    } else {
      aiEntitlement = { ...aiEntitlement, enabled: false };
    }

    const enabledSubjects = Array.isArray(request.enabledSubjects)
      ? [...new Set(request.enabledSubjects.map(s => String(s).trim()).filter(Boolean))].slice(0, 60)
      : [];
    const enabledClassLevels = Array.isArray(request.enabledClassLevels)
      ? [...new Set(request.enabledClassLevels.map(c => String(c).trim()).filter(Boolean))].slice(0, 30)
      : [];
    const curriculumVersionId = String(request.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024').trim();

    return withTenantTransaction(this.deps.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);

      const existingRes = await client.query(
        `SELECT * FROM production.instance_qb_provisioning_configs
         WHERE tenant_id = $1 AND application_instance_id = $2
         FOR UPDATE`,
        [tenant.tenantId, applicationInstanceId]
      );
      const existingRow = existingRes.rows[0] || null;
      const existingHistory: ModeSwitchAuditEntry[] = Array.isArray(existingRow?.mode_switch_history)
        ? existingRow.mode_switch_history
        : [];

      // Preserve existing encrypted backup envelope if not replaced
      const finalBackupEnvelope =
        storageArrangement === 'school_owned_external_backup'
          ? encryptedBackupEnvelope ?? existingRow?.backup_credential_envelope ?? null
          : null;

      // Record mode switch if switching from an active mode to the other mode
      const nextHistory = [...existingHistory];
      if (existingRow && existingRow.enabled && enabled && existingRow.source_mode !== sourceMode) {
        const countRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM production.instance_question_bank_items
           WHERE tenant_id = $1 AND application_instance_id = $2`,
          [tenant.tenantId, applicationInstanceId]
        );
        nextHistory.push({
          switchedAt: nowIso,
          switchedBy: actorId,
          switchedByRole: actorRole,
          fromMode: existingRow.source_mode as QuestionBankContentSourceMode,
          toMode: sourceMode,
          reason: String(request.changeReason || 'Reconfigured by authorized administrator').slice(0, 300),
          preservedExistingQuestionCount: Number(countRes.rows[0]?.cnt || 0)
        });
      }

      const initStatus = !enabled
        ? 'disabled'
        : existingRow?.initialization_status && existingRow.initialization_status !== 'disabled'
        ? existingRow.initialization_status
        : 'not_started';

      const upsertRes = await client.query(
        `INSERT INTO production.instance_qb_provisioning_configs (
           tenant_id, application_instance_id, feature_id, enabled, source_mode,
           enabled_subjects, enabled_class_levels, curriculum_version_id,
           starter_package_config, bulk_import_permissions, blueprint_config, review_approval_policy,
           storage_arrangement, managed_storage_entitlement, storage_cost_approved_by, storage_cost_approved_at,
           backup_destination_type, backup_destination_ref, backup_credential_envelope,
           ai_entitlement, ai_cost_approved_by, ai_cost_approved_at,
           initialization_status, mode_switch_history, updated_by
         ) VALUES (
           $1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,
           $13,$14::jsonb,$15,$16,$17,$18,$19,$20::jsonb,$21,$22,$23,$24::jsonb,$25
         )
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           source_mode = EXCLUDED.source_mode,
           enabled_subjects = EXCLUDED.enabled_subjects,
           enabled_class_levels = EXCLUDED.enabled_class_levels,
           curriculum_version_id = EXCLUDED.curriculum_version_id,
           starter_package_config = EXCLUDED.starter_package_config,
           bulk_import_permissions = EXCLUDED.bulk_import_permissions,
           blueprint_config = EXCLUDED.blueprint_config,
           review_approval_policy = EXCLUDED.review_approval_policy,
           storage_arrangement = EXCLUDED.storage_arrangement,
           managed_storage_entitlement = EXCLUDED.managed_storage_entitlement,
           storage_cost_approved_by = COALESCE(EXCLUDED.storage_cost_approved_by, production.instance_qb_provisioning_configs.storage_cost_approved_by),
           storage_cost_approved_at = COALESCE(EXCLUDED.storage_cost_approved_at, production.instance_qb_provisioning_configs.storage_cost_approved_at),
           backup_destination_type = EXCLUDED.backup_destination_type,
           backup_destination_ref = EXCLUDED.backup_destination_ref,
           backup_credential_envelope = EXCLUDED.backup_credential_envelope,
           ai_entitlement = EXCLUDED.ai_entitlement,
           ai_cost_approved_by = COALESCE(EXCLUDED.ai_cost_approved_by, production.instance_qb_provisioning_configs.ai_cost_approved_by),
           ai_cost_approved_at = COALESCE(EXCLUDED.ai_cost_approved_at, production.instance_qb_provisioning_configs.ai_cost_approved_at),
           initialization_status = EXCLUDED.initialization_status,
           mode_switch_history = EXCLUDED.mode_switch_history,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          QUESTION_BANK_PROVISIONING_FEATURE_ID,
          enabled,
          sourceMode,
          JSON.stringify(enabledSubjects),
          JSON.stringify(enabledClassLevels),
          curriculumVersionId,
          JSON.stringify(defaultStarterConfig(request.starterPackageConfig)),
          JSON.stringify(defaultBulkImportConfig(request.bulkImportPermissions)),
          JSON.stringify(defaultBlueprintConfig(request.blueprintConfig)),
          JSON.stringify(defaultReviewPolicy(request.reviewApprovalPolicy)),
          storageArrangement,
          JSON.stringify(managedStorage),
          storageCostApprovedBy,
          storageCostApprovedAt,
          backupDestinationType,
          backupDestinationRef,
          finalBackupEnvelope,
          JSON.stringify(aiEntitlement),
          aiCostApprovedBy,
          aiCostApprovedAt,
          initStatus,
          JSON.stringify(nextHistory),
          actorId
        ]
      );

      // Provision/update Central Storage entitlement ONLY when additional_managed_storage is explicitly enabled & approved
      if (
        enabled &&
        sourceMode === 'school_owned_textbooks' &&
        storageArrangement === 'additional_managed_storage' &&
        this.deps.centralStorageService
      ) {
        const existingSummary = await this.deps.centralStorageService
          .getEntitlementSummary(tenant, applicationInstanceId)
          .catch(() => null);
        const mergedModules = new Set([
          ...(existingSummary?.entitlement?.allowedConsumerModules || ['examinations']),
          'question_bank_textbooks'
        ]);
        const storageStrategy =
          managedStorage.provider === 'google_drive'
            ? 'google_drive'
            : 'google_cloud_storage';
        await this.deps.centralStorageService.upsertEntitlement(tenant, {
          applicationInstanceId,
          strategy: storageStrategy,
          quotaBytes: managedStorage.quotaBytes,
          maxSingleFileBytes: managedStorage.maxSingleFileBytes,
          retentionDays: managedStorage.retentionDays,
          allowedConsumerModules: [...mergedModules] as Parameters<typeof this.deps.centralStorageService.upsertEntitlement>[1]['allowedConsumerModules']
        });
      }

      const saved = mapConfigRow(upsertRes.rows[0]);
      await this.writeAudit(client, tenant, actorPrincipal, 'qb_provisioning_configured', {
        applicationInstanceId,
        enabled: saved.enabled,
        sourceMode: saved.sourceMode,
        storageArrangement: saved.storageArrangement,
        managedStorageCostApproved: Boolean(saved.managedStorageEntitlement.costApprovedAt),
        aiEntitlementCostApproved: Boolean(saved.aiEntitlement.costApprovedAt),
        enabledSubjectsCount: saved.enabledSubjects.length,
        enabledClassLevelsCount: saved.enabledClassLevels.length
      });
      return saved;
    });
  }

  async switchSourceMode(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    request: SwitchQuestionBankSourceModeRequest,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<QuestionBankProvisioningConfigDto> {
    this.assertScope(tenant, applicationInstanceId);
    this.assertManageAuthorization(tenant, applicationInstanceId, actorPrincipal);

    const reason = String(request.reason || '').trim();
    if (reason.length < 5) {
      throw new QuestionBankProvisioningError(
        'VALIDATION_ERROR',
        'Switching question-bank source mode requires a documented reason (minimum 5 characters).',
        400
      );
    }

    const current = await this.getConfig(tenant, applicationInstanceId);
    if (!current.enabled) {
      throw new QuestionBankProvisioningError(
        'FEATURE_DISABLED',
        'Question Bank & Content Provisioning is currently disabled. Enable it before switching modes.',
        409
      );
    }
    if (current.sourceMode === request.targetMode) {
      throw new QuestionBankProvisioningError(
        'CONFLICT',
        `School instance is already configured in '${request.targetMode}' mode.`,
        409
      );
    }

    // Re-use configureProvisioning to enforce all authorization, cost, and entitlement checks while preserving all existing school data!
    return this.configureProvisioning(
      tenant,
      applicationInstanceId,
      {
        enabled: true,
        sourceMode: request.targetMode,
        enabledSubjects: current.enabledSubjects,
        enabledClassLevels: current.enabledClassLevels,
        curriculumVersionId: current.curriculumVersionId,
        starterPackageConfig: current.starterPackageConfig,
        bulkImportPermissions: current.bulkImportPermissions,
        blueprintConfig: current.blueprintConfig,
        reviewApprovalPolicy: current.reviewApprovalPolicy,
        storageArrangement:
          request.targetMode === 'school_owned_textbooks'
            ? request.storageArrangement ?? current.storageArrangement
            : 'none',
        managedStorageEntitlement: request.managedStorageEntitlement ?? current.managedStorageEntitlement,
        externalBackupConfig: request.externalBackupConfig,
        aiEntitlement: request.aiEntitlement ?? current.aiEntitlement,
        changeReason: reason
      },
      actorPrincipal
    );
  }

  async disableProvisioning(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    reason = 'Disabled by authorized school administrator',
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<QuestionBankProvisioningConfigDto> {
    this.assertScope(tenant, applicationInstanceId);
    this.assertManageAuthorization(tenant, applicationInstanceId, actorPrincipal);

    const current = await this.getConfig(tenant, applicationInstanceId);
    const updated = await this.configureProvisioning(
      tenant,
      applicationInstanceId,
      {
        enabled: false,
        sourceMode: current.sourceMode,
        enabledSubjects: current.enabledSubjects,
        enabledClassLevels: current.enabledClassLevels,
        curriculumVersionId: current.curriculumVersionId,
        starterPackageConfig: current.starterPackageConfig,
        bulkImportPermissions: current.bulkImportPermissions,
        blueprintConfig: current.blueprintConfig,
        reviewApprovalPolicy: current.reviewApprovalPolicy,
        storageArrangement: 'none',
        changeReason: reason
      },
      actorPrincipal
    );

    // Cancel any pending queued jobs cleanly while preserving all existing questions & exams
    await withTenantTransaction(this.deps.pool, tenant, async client => {
      await client.query(
        `UPDATE production.instance_qb_initialization_jobs
         SET status = 'cancelled',
             error_code = 'FEATURE_DISABLED',
             error_message = 'Cancelled because Question Bank & Content Provisioning was disabled.',
             completed_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND status IN ('queued', 'paused')`,
        [tenant.tenantId, applicationInstanceId]
      );
    });

    return updated;
  }

  /**
   * Queue (and optionally execute) a resumable, checkpointed, idempotent initialization job.
   * Never blocks school creation; fails closed when feature is disabled (zero storage allocation, zero AI invocation).
   */
  async startInitializationJob(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    request: StartQuestionBankInitializationRequest = {},
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<{ job: QuestionBankInitializationJobDto; idempotentReplay: boolean }> {
    this.assertScope(tenant, applicationInstanceId);
    this.assertManageAuthorization(tenant, applicationInstanceId, actorPrincipal);

    const config = await this.getConfig(tenant, applicationInstanceId);
    if (!config.enabled) {
      throw new QuestionBankProvisioningError(
        'FEATURE_DISABLED',
        'Question Bank & Content Provisioning is disabled for this school instance. No question-bank population, storage allocation, or AI generation was executed.',
        409
      );
    }

    const subjects = (
      Array.isArray(request.subjects) && request.subjects.length > 0 ? request.subjects : config.enabledSubjects
    )
      .map(s => String(s).trim())
      .filter(Boolean);
    const classLevels = (
      Array.isArray(request.classLevels) && request.classLevels.length > 0 ? request.classLevels : config.enabledClassLevels
    )
      .map(c => String(c).trim())
      .filter(Boolean);

    if (config.sourceMode === 'central_ai_textbook_bank') {
      if (!config.aiEntitlement.enabled || !config.aiEntitlement.costAcknowledged) {
        throw new QuestionBankProvisioningError(
          'AI_ENTITLEMENT_REQUIRED',
          'Mode B initialization requires an active, proprietor-approved AI generation entitlement.',
          402
        );
      }
      if (subjects.length === 0 || classLevels.length === 0) {
        throw new QuestionBankProvisioningError(
          'VALIDATION_ERROR',
          'Mode B initialization requires at least one enabled subject and class level.',
          400
        );
      }
    }

    const maxQuestionsCap = Math.min(
      config.sourceMode === 'central_ai_textbook_bank' ? config.aiEntitlement.maxTotalInitialQuestions : 500,
      Math.max(1, Number(request.maxQuestionsCap ?? (config.sourceMode === 'central_ai_textbook_bank' ? config.aiEntitlement.maxTotalInitialQuestions : 100)))
    );
    const questionsPerSubjectClass = Math.min(
      config.sourceMode === 'central_ai_textbook_bank' ? config.aiEntitlement.maxInitialQuestionsPerSubjectClass : 20,
      Math.max(1, Number(request.questionsPerSubjectClass ?? 5))
    );

    const idempotencyKey =
      (request.idempotencyKey && request.idempotencyKey.trim()) ||
      crypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            tenantId: tenant.tenantId,
            applicationInstanceId,
            sourceMode: config.sourceMode,
            subjects,
            classLevels,
            starterDatasetIds: request.starterDatasetIds || config.starterPackageConfig.datasetIds,
            maxQuestionsCap,
            questionsPerSubjectClass
          })
        )
        .digest('hex')
        .slice(0, 48);

    const requestedBy = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_proprietor';
    const pairCount = Math.max(1, subjects.length * classLevels.length);
    const targetItemsCount =
      config.sourceMode === 'central_ai_textbook_bank'
        ? Math.min(maxQuestionsCap, pairCount * questionsPerSubjectClass)
        : Math.max(1, (request.starterDatasetIds || config.starterPackageConfig.datasetIds).length);

    const created = await withTenantTransaction(this.deps.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);

      // Idempotency check
      const existing = await client.query(
        `SELECT * FROM production.instance_qb_initialization_jobs
         WHERE tenant_id = $1 AND application_instance_id = $2 AND idempotency_key = $3`,
        [tenant.tenantId, applicationInstanceId, idempotencyKey]
      );
      if ((existing.rowCount ?? 0) > 0) {
        return { job: mapJobRow(existing.rows[0]), idempotentReplay: true };
      }

      const schoolRes = await client.query<{ school_id: string | null }>(
        `SELECT school_id FROM production.application_instances WHERE tenant_id = $1 AND id = $2`,
        [tenant.tenantId, applicationInstanceId]
      );
      const schoolId = schoolRes.rows[0]?.school_id || null;

      const scopeConfig = {
        subjects,
        classLevels,
        curriculumVersionId: config.curriculumVersionId,
        starterDatasetIds: request.starterDatasetIds || config.starterPackageConfig.datasetIds,
        questionsPerSubjectClass,
        questionTypes: request.questionTypes || ['objective', 'theory']
      };
      const initialCheckpoint: QuestionBankInitializationJobCheckpoint = {
        completedPairs: [],
        nextPairIndex: 0,
        starterDatasetInstalled: false,
        lastError: null
      };

      const insertRes = await client.query(
        `INSERT INTO production.instance_qb_initialization_jobs (
           tenant_id, school_id, application_instance_id, idempotency_key, source_mode,
           status, scope_config, max_questions_cap, target_items_count,
           checkpoint_json, requested_by
         ) VALUES ($1,$2,$3,$4,$5,'queued',$6::jsonb,$7,$8,$9::jsonb,$10)
         RETURNING *`,
        [
          tenant.tenantId,
          schoolId,
          applicationInstanceId,
          idempotencyKey,
          config.sourceMode,
          JSON.stringify(scopeConfig),
          maxQuestionsCap,
          targetItemsCount,
          JSON.stringify(initialCheckpoint),
          requestedBy
        ]
      );

      await this.writeAudit(client, tenant, actorPrincipal, 'qb_initialization_job_queued', {
        applicationInstanceId,
        jobId: insertRes.rows[0].id,
        sourceMode: config.sourceMode,
        maxQuestionsCap,
        idempotencyKey
      });

      return { job: mapJobRow(insertRes.rows[0]), idempotentReplay: false };
    });

    if (request.executeImmediately && !created.idempotentReplay) {
      const executed = await this.executeInitializationJob(tenant, applicationInstanceId, created.job.id, actorPrincipal);
      return { job: executed, idempotentReplay: false };
    }

    return created;
  }

  async executeInitializationJob(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<QuestionBankInitializationJobDto> {
    this.assertScope(tenant, applicationInstanceId);
    if (!UUID_RE.test(jobId)) {
      throw new QuestionBankProvisioningError('VALIDATION_ERROR', 'Invalid jobId UUID.', 400);
    }

    const config = await this.getConfig(tenant, applicationInstanceId);
    if (!config.enabled) {
      throw new QuestionBankProvisioningError(
        'FEATURE_DISABLED',
        'Cannot execute initialization job while Question Bank & Content Provisioning is disabled.',
        409
      );
    }

    let job = await this.getInitializationJob(tenant, applicationInstanceId, jobId);
    if (!job) {
      throw new QuestionBankProvisioningError('NOT_FOUND', `Initialization job ${jobId} not found.`, 404);
    }
    if (job.status === 'cancelled' || job.status === 'completed') {
      return job;
    }

    // Mark job running
    job = await this.updateJobState(tenant, applicationInstanceId, jobId, {
      status: 'running',
      startedAt: job.startedAt || new Date().toISOString(),
      errorCode: null,
      errorMessage: null
    });
    await this.updateConfigInitializationStatus(tenant, applicationInstanceId, 'in_progress');

    // MODE A: School-owned textbooks + starter packages + bulk imports/blueprints (ZERO Gemini / central AI calls!)
    if (job.sourceMode === 'school_owned_textbooks') {
      try {
        let createdCount = job.createdQuestionsCount;
        let skippedCount = job.skippedDuplicatesCount;
        let processedCount = job.processedItemsCount;
        const checkpoint: QuestionBankInitializationJobCheckpoint = { ...job.checkpoint };

        if (config.starterPackageConfig.enabled && !checkpoint.starterDatasetInstalled) {
          const datasetIds = job.scopeConfig.starterDatasetIds || config.starterPackageConfig.datasetIds;
          for (const datasetId of datasetIds) {
            const installResult = await this.deps.questionBankService.installSeedDataset(
              tenant,
              applicationInstanceId,
              {
                datasetId,
                subjects: job.scopeConfig.subjects.length > 0 ? job.scopeConfig.subjects : undefined,
                classGrades: job.scopeConfig.classLevels.length > 0 ? job.scopeConfig.classLevels : undefined,
                idempotencyKey: `qb-init:${job.id}:${datasetId}`
              },
              actorPrincipal
            );
            createdCount += installResult.insertedCount;
            skippedCount += installResult.skippedCount;
            processedCount += installResult.insertedCount + installResult.skippedCount;
          }
          checkpoint.starterDatasetInstalled = true;
        }

        const completed = await this.updateJobState(tenant, applicationInstanceId, jobId, {
          status: 'completed',
          processedItemsCount: processedCount,
          createdQuestionsCount: createdCount,
          skippedDuplicatesCount: skippedCount,
          checkpoint,
          completedAt: new Date().toISOString()
        });
        await this.updateConfigInitializationStatus(tenant, applicationInstanceId, 'completed');
        return completed;
      } catch (err) {
        const failed = await this.updateJobState(tenant, applicationInstanceId, jobId, {
          status: 'failed',
          errorCode: 'MODE_A_INITIALIZATION_FAILED',
          errorMessage: err instanceof Error ? err.message : 'Mode A initialization failed.',
          checkpoint: {
            ...job.checkpoint,
            lastError: err instanceof Error ? err.message : 'Mode A initialization failed.'
          }
        });
        await this.updateConfigInitializationStatus(tenant, applicationInstanceId, 'failed');
        return failed;
      }
    }

    // MODE B: Central AI Textbook Bank — resumable, checkpointed batch generation using existing SchoolAssessmentGenerationService
    const runtime = this.deps.getSchoolAssessmentRuntime?.();
    if (!runtime) {
      const failed = await this.updateJobState(tenant, applicationInstanceId, jobId, {
        status: 'failed',
        errorCode: 'CENTRAL_AI_RUNTIME_UNAVAILABLE',
        errorMessage:
          'SchoolAssessmentGenerationService runtime is not available. Configure Central AI Gateway and approved central textbooks to run Mode B initialization.'
      });
      await this.updateConfigInitializationStatus(tenant, applicationInstanceId, 'failed');
      return failed;
    }

    const pairs: Array<{ subjectReferenceId: string; classGradeName: string }> = [];
    for (const subject of job.scopeConfig.subjects) {
      for (const cls of job.scopeConfig.classLevels) {
        pairs.push({ subjectReferenceId: subject, classGradeName: cls });
      }
    }

    const checkpoint: QuestionBankInitializationJobCheckpoint = {
      completedPairs: [...job.checkpoint.completedPairs],
      nextPairIndex: job.checkpoint.nextPairIndex,
      starterDatasetInstalled: job.checkpoint.starterDatasetInstalled,
      lastError: null
    };

    let createdCount = job.createdQuestionsCount;
    let skippedCount = job.skippedDuplicatesCount;
    let failedCount = job.failedItemsCount;
    let processedCount = job.processedItemsCount;

    const schoolId = job.schoolId || (await runtime.resolveSchoolId(tenant, applicationInstanceId));
    const permissions = new Set<string>([
      PERMISSIONS.assessmentsGenerate,
      PERMISSIONS.questionBankManage,
      PERMISSIONS.assessmentsRead
    ]);

    for (let idx = checkpoint.nextPairIndex; idx < pairs.length; idx += 1) {
      // Check cancellation before every batch
      const latest = await this.getInitializationJob(tenant, applicationInstanceId, jobId);
      if (latest?.status === 'cancelled') {
        return latest;
      }

      // Enforce proprietor maxQuestionsCap
      const remainingCap = job.maxQuestionsCap - createdCount;
      if (remainingCap <= 0) {
        break;
      }

      // Enforce monthly AI entitlement limits before invoking Gemini
      const usageCheck = await this.checkMonthlyAiEntitlementAllowance(tenant, applicationInstanceId, config);
      if (!usageCheck.allowed) {
        const failed = await this.updateJobState(tenant, applicationInstanceId, jobId, {
          status: 'failed',
          processedItemsCount: processedCount,
          createdQuestionsCount: createdCount,
          skippedDuplicatesCount: skippedCount,
          failedItemsCount: failedCount,
          checkpoint: {
            ...checkpoint,
            nextPairIndex: idx,
            lastError: usageCheck.reason
          },
          errorCode: 'AI_QUOTA_EXCEEDED',
          errorMessage: usageCheck.reason
        });
        await this.updateConfigInitializationStatus(tenant, applicationInstanceId, 'failed');
        return failed;
      }

      const pair = pairs[idx];
      const batchCount = Math.min(
        job.scopeConfig.questionsPerSubjectClass || 5,
        remainingCap,
        usageCheck.remainingMonthlyQuestions
      );
      if (batchCount <= 0) break;

      try {
        const outcome = await runtime.service.generateSchoolQuestions(
          {
            tenant,
            schoolId,
            applicationInstanceId,
            userId: actorPrincipal?.userId || tenant.userId || 'school_proprietor',
            role: actorPrincipal?.roles?.[0] || tenant.role || 'proprietor',
            permissions
          },
          {
            subjectReferenceId: pair.subjectReferenceId,
            classGradeName: pair.classGradeName,
            curriculumVersionId: job.scopeConfig.curriculumVersionId,
            questionType: (job.scopeConfig.questionTypes?.[0] || 'objective') as Parameters<typeof runtime.service.generateSchoolQuestions>[1]['questionType'],
            count: batchCount,
            idempotencyKey: `qb-init:${job.id}:pair:${idx}:${pair.subjectReferenceId}:${pair.classGradeName}`
          }
        );

        createdCount += outcome.questions.length;
        skippedCount += outcome.uniquenessReport.duplicateRejections;
        processedCount += batchCount;
        checkpoint.completedPairs.push({
          subjectReferenceId: pair.subjectReferenceId,
          classGradeName: pair.classGradeName,
          createdCount: outcome.questions.length
        });
        checkpoint.nextPairIndex = idx + 1;

        // Save durable checkpoint after each completed batch
        await this.updateJobState(tenant, applicationInstanceId, jobId, {
          status: 'running',
          processedItemsCount: processedCount,
          createdQuestionsCount: createdCount,
          skippedDuplicatesCount: skippedCount,
          failedItemsCount: failedCount,
          checkpoint
        });
      } catch (err) {
        failedCount += 1;
        const message = err instanceof Error ? err.message : 'Central AI batch generation failed.';
        const failed = await this.updateJobState(tenant, applicationInstanceId, jobId, {
          status: 'failed',
          processedItemsCount: processedCount,
          createdQuestionsCount: createdCount,
          skippedDuplicatesCount: skippedCount,
          failedItemsCount: failedCount,
          checkpoint: {
            ...checkpoint,
            nextPairIndex: idx,
            lastError: message
          },
          errorCode: (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : 'AI_BATCH_GENERATION_FAILED'),
          errorMessage: message
        });
        await this.updateConfigInitializationStatus(tenant, applicationInstanceId, 'failed');
        return failed;
      }
    }

    const finalStatus = failedCount > 0 ? 'completed_with_warnings' : 'completed';
    const done = await this.updateJobState(tenant, applicationInstanceId, jobId, {
      status: finalStatus,
      processedItemsCount: processedCount,
      createdQuestionsCount: createdCount,
      skippedDuplicatesCount: skippedCount,
      failedItemsCount: failedCount,
      checkpoint,
      completedAt: new Date().toISOString()
    });
    await this.updateConfigInitializationStatus(tenant, applicationInstanceId, finalStatus);
    return done;
  }

  async retryInitializationJob(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<QuestionBankInitializationJobDto> {
    this.assertScope(tenant, applicationInstanceId);
    this.assertManageAuthorization(tenant, applicationInstanceId, actorPrincipal);
    const job = await this.getInitializationJob(tenant, applicationInstanceId, jobId);
    if (!job) {
      throw new QuestionBankProvisioningError('NOT_FOUND', `Initialization job ${jobId} not found.`, 404);
    }
    if (job.status !== 'failed' && job.status !== 'paused') {
      throw new QuestionBankProvisioningError(
        'CONFLICT',
        `Initialization job ${jobId} is '${job.status}' and cannot be retried.`,
        409
      );
    }
    if (job.retryCount >= job.maxRetries) {
      throw new QuestionBankProvisioningError(
        'JOB_RETRY_LIMIT_EXCEEDED',
        `Initialization job ${jobId} reached maximum retry limit (${job.maxRetries}).`,
        409
      );
    }

    await withTenantTransaction(this.deps.pool, tenant, async client => {
      await client.query(
        `UPDATE production.instance_qb_initialization_jobs
         SET retry_count = retry_count + 1,
             failed_items_count = 0,
             status = 'queued',
             error_code = NULL,
             error_message = NULL,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [tenant.tenantId, applicationInstanceId, jobId]
      );
    });

    return this.executeInitializationJob(tenant, applicationInstanceId, jobId, actorPrincipal);
  }

  async cancelInitializationJob(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<QuestionBankInitializationJobDto> {
    this.assertScope(tenant, applicationInstanceId);
    this.assertManageAuthorization(tenant, applicationInstanceId, actorPrincipal);
    if (!UUID_RE.test(jobId)) {
      throw new QuestionBankProvisioningError('VALIDATION_ERROR', 'Invalid jobId UUID.', 400);
    }
    return withTenantTransaction(this.deps.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `UPDATE production.instance_qb_initialization_jobs
         SET status = 'cancelled',
             error_code = 'CANCELLED_BY_ADMIN',
             error_message = 'Cancelled by authorized school administrator.',
             completed_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
           AND status IN ('queued', 'running', 'paused')
         RETURNING *`,
        [tenant.tenantId, applicationInstanceId, jobId]
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new QuestionBankProvisioningError(
          'CONFLICT',
          `Initialization job ${jobId} not found or already finished.`,
          409
        );
      }
      return mapJobRow(res.rows[0]);
    });
  }

  async getInitializationJob(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    jobId: string
  ): Promise<QuestionBankInitializationJobDto | null> {
    this.assertScope(tenant, applicationInstanceId);
    if (!UUID_RE.test(jobId)) {
      throw new QuestionBankProvisioningError('VALIDATION_ERROR', 'Invalid jobId UUID.', 400);
    }
    return withTenantTransaction(this.deps.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT * FROM production.instance_qb_initialization_jobs
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [tenant.tenantId, applicationInstanceId, jobId]
      );
      return res.rows[0] ? mapJobRow(res.rows[0]) : null;
    });
  }

  async listInitializationJobs(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    limit = 20
  ): Promise<QuestionBankInitializationJobDto[]> {
    this.assertScope(tenant, applicationInstanceId);
    const boundedLimit = Math.min(100, Math.max(1, Number(limit || 20)));
    return withTenantTransaction(this.deps.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT * FROM production.instance_qb_initialization_jobs
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at DESC
         LIMIT $3`,
        [tenant.tenantId, applicationInstanceId, boundedLimit]
      );
      return res.rows.map(mapJobRow);
    });
  }

  async checkMonthlyAiEntitlementAllowance(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    config?: QuestionBankProvisioningConfigDto
  ): Promise<{
    allowed: boolean;
    reason: string | null;
    monthlyQuestionsUsed: number;
    monthlyTokensUsed: number;
    remainingMonthlyQuestions: number;
    remainingMonthlyTokens: number;
  }> {
    const resolvedConfig = config || (await this.getConfig(tenant, applicationInstanceId));
    if (!resolvedConfig.enabled || resolvedConfig.sourceMode !== 'central_ai_textbook_bank') {
      return {
        allowed: false,
        reason: 'Mode B (Central AI Textbook Bank) is not active for this school instance.',
        monthlyQuestionsUsed: 0,
        monthlyTokensUsed: 0,
        remainingMonthlyQuestions: 0,
        remainingMonthlyTokens: 0
      };
    }
    if (!resolvedConfig.aiEntitlement.enabled || !resolvedConfig.aiEntitlement.costAcknowledged) {
      return {
        allowed: false,
        reason: 'AI generation entitlement has not been explicitly approved by the school proprietor.',
        monthlyQuestionsUsed: 0,
        monthlyTokensUsed: 0,
        remainingMonthlyQuestions: 0,
        remainingMonthlyTokens: 0
      };
    }

    const usage = await withTenantTransaction(this.deps.pool, tenant, async client => {
      const res = await client.query<{ questions_used: string; tokens_used: string }>(
        `SELECT COALESCE(SUM(questions_generated), 0)::text AS questions_used,
                COALESCE(SUM(total_tokens), 0)::text AS tokens_used
         FROM production.school_ai_usage_ledger
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND created_at >= date_trunc('month', now())`,
        [tenant.tenantId, applicationInstanceId]
      );
      return {
        questionsUsed: Number(res.rows[0]?.questions_used || 0),
        tokensUsed: Number(res.rows[0]?.tokens_used || 0)
      };
    });

    const remainingQuestions = Math.max(0, resolvedConfig.aiEntitlement.maxMonthlyQuestions - usage.questionsUsed);
    const remainingTokens = Math.max(0, resolvedConfig.aiEntitlement.maxMonthlyTokens - usage.tokensUsed);

    if (remainingQuestions <= 0) {
      return {
        allowed: false,
        reason: `Monthly AI question generation cap reached (${usage.questionsUsed}/${resolvedConfig.aiEntitlement.maxMonthlyQuestions}).`,
        monthlyQuestionsUsed: usage.questionsUsed,
        monthlyTokensUsed: usage.tokensUsed,
        remainingMonthlyQuestions: 0,
        remainingMonthlyTokens: remainingTokens
      };
    }
    if (remainingTokens <= 0) {
      return {
        allowed: false,
        reason: `Monthly AI token budget reached (${usage.tokensUsed}/${resolvedConfig.aiEntitlement.maxMonthlyTokens}).`,
        monthlyQuestionsUsed: usage.questionsUsed,
        monthlyTokensUsed: usage.tokensUsed,
        remainingMonthlyQuestions: remainingQuestions,
        remainingMonthlyTokens: 0
      };
    }

    return {
      allowed: true,
      reason: null,
      monthlyQuestionsUsed: usage.questionsUsed,
      monthlyTokensUsed: usage.tokensUsed,
      remainingMonthlyQuestions: remainingQuestions,
      remainingMonthlyTokens: remainingTokens
    };
  }

  async getOverview(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<QuestionBankProvisioningOverviewDto> {
    this.assertScope(tenant, applicationInstanceId);
    const config = await this.getConfig(tenant, applicationInstanceId);
    const recentInitializationJobs = await this.listInitializationJobs(tenant, applicationInstanceId, 10);

    return withTenantTransaction(this.deps.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);

      const qStats = await client.query<{
        review_status: string;
        source_type: string;
        content_source_mode: string | null;
        cnt: string;
      }>(
        `SELECT review_status, source_type, content_source_mode, COUNT(*)::text AS cnt
         FROM production.instance_question_bank_items
         WHERE tenant_id = $1 AND application_instance_id = $2 AND archived_at IS NULL
         GROUP BY review_status, source_type, content_source_mode`,
        [tenant.tenantId, applicationInstanceId]
      );

      let totalQuestions = 0;
      const byReviewStatus: Record<string, number> = {};
      const bySourceType: Record<string, number> = {};
      const byContentSourceMode: Record<string, number> = {};
      for (const row of qStats.rows) {
        const count = Number(row.cnt || 0);
        totalQuestions += count;
        byReviewStatus[row.review_status] = (byReviewStatus[row.review_status] || 0) + count;
        bySourceType[row.source_type] = (bySourceType[row.source_type] || 0) + count;
        const modeKey = row.content_source_mode || 'unassigned';
        byContentSourceMode[modeKey] = (byContentSourceMode[modeKey] || 0) + count;
      }

      const [bpCountRes, examCountRes, tbCountRes, importCountRes, seedCountRes, aiUsageRes] = await Promise.all([
        client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM production.instance_assessment_blueprints WHERE tenant_id = $1 AND application_instance_id = $2`,
          [tenant.tenantId, applicationInstanceId]
        ),
        client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM production.instance_exam_configurations WHERE tenant_id = $1 AND application_instance_id = $2`,
          [tenant.tenantId, applicationInstanceId]
        ),
        client.query<{ total: string; approved: string; used_bytes: string }>(
          `SELECT COUNT(*)::text AS total,
                  COUNT(*) FILTER (WHERE approval_status = 'approved')::text AS approved,
                  COALESCE(SUM(file_size_bytes), 0)::text AS used_bytes
           FROM production.instance_school_textbooks
           WHERE tenant_id = $1 AND application_instance_id = $2 AND approval_status <> 'archived'`,
          [tenant.tenantId, applicationInstanceId]
        ),
        client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM production.instance_question_import_batches WHERE tenant_id = $1 AND application_instance_id = $2`,
          [tenant.tenantId, applicationInstanceId]
        ),
        client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM production.instance_seed_dataset_installations WHERE tenant_id = $1 AND application_instance_id = $2`,
          [tenant.tenantId, applicationInstanceId]
        ),
        client.query<{ q_used: string; t_used: string; jobs_total: string; jobs_ok: string; jobs_fail: string }>(
          `SELECT COALESCE(SUM(questions_generated), 0)::text AS q_used,
                  COALESCE(SUM(total_tokens), 0)::text AS t_used,
                  COUNT(*)::text AS jobs_total,
                  COUNT(*) FILTER (WHERE status = 'succeeded')::text AS jobs_ok,
                  COUNT(*) FILTER (WHERE status = 'failed')::text AS jobs_fail
           FROM production.school_ai_usage_ledger
           WHERE tenant_id = $1 AND application_instance_id = $2 AND created_at >= date_trunc('month', now())`,
          [tenant.tenantId, applicationInstanceId]
        )
      ]);

      const usedBytes = Number(tbCountRes.rows[0]?.used_bytes || 0);
      const managedActive =
        config.enabled &&
        config.sourceMode === 'school_owned_textbooks' &&
        config.storageArrangement === 'additional_managed_storage' &&
        Boolean(config.managedStorageEntitlement.costApprovedAt);
      const quotaBytes = managedActive ? config.managedStorageEntitlement.quotaBytes : 0;
      const remainingBytes = Math.max(0, quotaBytes - usedBytes);
      const utilizationPercent = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 10000) / 100) : 0;

      const honestDisclosures: string[] = [];
      if (!config.enabled) {
        honestDisclosures.push(
          'Question Bank & Content Provisioning is currently disabled. No textbook storage is allocated and no background AI question generation is active.'
        );
      } else if (config.sourceMode === 'school_owned_textbooks') {
        honestDisclosures.push(
          'Mode A active: School supplies its own textbooks and materials; central AI textbook generation is not required.'
        );
        if (config.storageArrangement === 'school_owned_external_backup') {
          honestDisclosures.push(
            'School-owned external backup storage is configured for archival/backup only; PostgreSQL remains the authoritative primary database.'
          );
        } else if (config.storageArrangement === 'none') {
          honestDisclosures.push(
            'No additional managed textbook storage is allocated. Textbook catalogue metadata, starter questions, bulk imports, blueprints, and reviews operate in PostgreSQL.'
          );
        }
      } else {
        honestDisclosures.push(
          'Mode B active: Central AI textbook bank populates this school’s own PostgreSQL question bank from approved and published central textbooks only; all generated items enter pending_review.'
        );
      }

      return {
        config,
        counts: {
          totalQuestions,
          byReviewStatus,
          bySourceType,
          byContentSourceMode,
          reviewQueuePendingCount: byReviewStatus.pending_review || 0,
          changesRequestedCount: byReviewStatus.changes_requested || 0,
          approvedReadyForExamCount: byReviewStatus.approved || 0,
          blueprintsCount: Number(bpCountRes.rows[0]?.cnt || 0),
          examsCount: Number(examCountRes.rows[0]?.cnt || 0),
          schoolOwnedTextbooksCount: Number(tbCountRes.rows[0]?.total || 0),
          approvedSchoolTextbooksCount: Number(tbCountRes.rows[0]?.approved || 0)
        },
        storage: {
          arrangement: config.storageArrangement,
          managedStorageActive: managedActive,
          quotaBytes,
          usedBytes,
          remainingBytes,
          utilizationPercent,
          costApproved: Boolean(config.managedStorageEntitlement.costApprovedAt),
          externalBackupConfigured: config.externalBackupConfig.enabled,
          externalBackupDestinationType: config.externalBackupConfig.destinationType
        },
        aiUsage: {
          entitled: config.enabled && config.sourceMode === 'central_ai_textbook_bank' && config.aiEntitlement.enabled,
          costApproved: Boolean(config.aiEntitlement.costApprovedAt),
          monthlyQuestionsUsed: Number(aiUsageRes.rows[0]?.q_used || 0),
          monthlyQuestionsLimit: config.aiEntitlement.maxMonthlyQuestions,
          monthlyTokensUsed: Number(aiUsageRes.rows[0]?.t_used || 0),
          monthlyTokensLimit: config.aiEntitlement.maxMonthlyTokens,
          totalJobs: Number(aiUsageRes.rows[0]?.jobs_total || 0),
          completedJobs: Number(aiUsageRes.rows[0]?.jobs_ok || 0),
          failedJobs: Number(aiUsageRes.rows[0]?.jobs_fail || 0)
        },
        recentInitializationJobs,
        recentImportBatchesCount: Number(importCountRes.rows[0]?.cnt || 0),
        recentSeedInstallationsCount: Number(seedCountRes.rows[0]?.cnt || 0),
        centralTextbookSourceInfo: {
          activeInCurrentMode: config.enabled && config.sourceMode === 'central_ai_textbook_bank',
          approvedPublishedOnlyEnforced: true,
          availableApprovedTextbooksCount: null
        },
        honestDisclosures
      };
    });
  }

  private async updateJobState(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    patch: {
      status?: QuestionBankInitializationJobDto['status'];
      processedItemsCount?: number;
      createdQuestionsCount?: number;
      skippedDuplicatesCount?: number;
      failedItemsCount?: number;
      checkpoint?: QuestionBankInitializationJobCheckpoint;
      errorCode?: string | null;
      errorMessage?: string | null;
      startedAt?: string | null;
      completedAt?: string | null;
    }
  ): Promise<QuestionBankInitializationJobDto> {
    return withTenantTransaction(this.deps.pool, tenant, async client => {
      const sets: string[] = ['updated_at = now()'];
      const params: unknown[] = [tenant.tenantId, applicationInstanceId, jobId];

      const add = (col: string, val: unknown, cast = '') => {
        params.push(val);
        sets.push(`${col} = $${params.length}${cast}`);
      };

      if (patch.status !== undefined) add('status', patch.status);
      if (patch.processedItemsCount !== undefined) add('processed_items_count', patch.processedItemsCount);
      if (patch.createdQuestionsCount !== undefined) add('created_questions_count', patch.createdQuestionsCount);
      if (patch.skippedDuplicatesCount !== undefined) add('skipped_duplicates_count', patch.skippedDuplicatesCount);
      if (patch.failedItemsCount !== undefined) add('failed_items_count', patch.failedItemsCount);
      if (patch.checkpoint !== undefined) add('checkpoint_json', JSON.stringify(patch.checkpoint), '::jsonb');
      if (patch.errorCode !== undefined) add('error_code', patch.errorCode);
      if (patch.errorMessage !== undefined) add('error_message', patch.errorMessage);
      if (patch.startedAt !== undefined) add('started_at', patch.startedAt);
      if (patch.completedAt !== undefined) add('completed_at', patch.completedAt);

      const res = await client.query(
        `UPDATE production.instance_qb_initialization_jobs
         SET ${sets.join(', ')}
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        params
      );
      return mapJobRow(res.rows[0]);
    });
  }

  private async updateConfigInitializationStatus(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    status: QuestionBankProvisioningConfigDto['initializationStatus']
  ) {
    await withTenantTransaction(this.deps.pool, tenant, async client => {
      await client.query(
        `UPDATE production.instance_qb_provisioning_configs
         SET initialization_status = $3, updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [tenant.tenantId, applicationInstanceId, status]
      );
    });
  }
}
