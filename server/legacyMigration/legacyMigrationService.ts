import crypto from 'node:crypto';
import type {
  LegacyBatchDryRunSummary,
  LegacyDocumentConfidentiality,
  LegacyFieldMappingRule,
  LegacyMigrationApprovalRecord,
  LegacyMigrationAuditLogRecord,
  LegacyMigrationBatchRecord,
  LegacyMigrationDocumentRecord,
  LegacyMigrationDomain,
  LegacyMigrationExtractionJobRecord,
  LegacyMigrationFieldMappingProfile,
  LegacyMigrationProjectRecord,
  LegacyMigrationReconciliationReport,
  LegacyMigrationRecordLink,
  LegacyMigrationSourceRecord,
  LegacyMigrationStagingRecord,
  LegacyValidationReportSummary,
  SchoolLegacyMigrationSettings
} from '../../packages/shared-types/src/legacyDataMigration';
import {
  DOMAIN_TO_CANONICAL_FEATURE_MAP,
  LEGACY_MIGRATION_DOMAINS
} from '../../packages/shared-types/src/legacyDataMigration';
import { validateSchoolLegacyMigrationSettings } from '../../src/data/legacyDataMigrationFeatureTemplate';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS, TENANT_ROLES } from '../authorization/permissions';
import {
  InMemoryDomainImportAdapter,
  type LegacyDomainImportAdapter
} from './domainMigrationAdapters';
import {
  applyFieldMappingRules,
  suggestFieldMappingRules,
  summarizeValidationReport,
  validateStagedRecord
} from './fieldMappingAndValidationEngine';
import {
  InMemoryLegacyMigrationRepository,
  type LegacyMigrationRepository,
  type LegacyMigrationScope
} from './legacyMigrationRepository';
import {
  InMemoryImmutableEvidenceStore,
  validateAndScanLegacySourceUpload,
  type LegacyEvidenceObjectStore,
  type MalwareScannerHook
} from './sourceDocumentSecurity';
import {
  LEGACY_EXTRACTION_ENGINE_VERSION,
  LegacyDataExtractionService,
  type LegacyExtractionProvider
} from './vertexAiExtractionService';

export class LegacyMigrationError extends Error {
  constructor(
    public readonly code:
      | 'FORBIDDEN'
      | 'FEATURE_NOT_ENTITLED'
      | 'NOT_FOUND'
      | 'VALIDATION_ERROR'
      | 'SECURITY_QUARANTINED'
      | 'CONFLICT'
      | 'SEPARATION_OF_DUTIES_VIOLATION'
      | 'CONTROL_PLANE_ACCESS_DENIED'
      | 'EXTRACTION_FAILED',
    message: string,
    public readonly httpStatus: number,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'LegacyMigrationError';
  }
}

export interface LegacyMigrationActorContext {
  readonly principal: AuthorizedPrincipal;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
}

export interface LegacyMigrationFeatureEntitlementChecker {
  isF20EnabledForSchool(input: {
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
  }): Promise<boolean>;
}

const CONTROL_PLANE_ROLE_MARKERS = new Set(['super_admin', 'platform_admin', 'control_plane_admin']);

const PRINCIPAL_APPROVER_ROLES = new Set<string>([
  TENANT_ROLES.schoolAdmin,
  TENANT_ROLES.tenantAdmin,
  TENANT_ROLES.principal,
  TENANT_ROLES.proprietor,
  TENANT_ROLES.principalAdministrator,
  'school_director'
]);

const ICT_ROLE_MARKERS = new Set<string>([
  TENANT_ROLES.ictAdministrator,
  TENANT_ROLES.ictSystemAdministrator,
  TENANT_ROLES.ictTechnician,
  'ict_admin',
  'ict_staff',
  'data_migration_officer'
]);

export interface LegacyMigrationServiceOptions {
  readonly repository?: LegacyMigrationRepository;
  readonly evidenceStore?: LegacyEvidenceObjectStore;
  readonly extractionProvider?: LegacyExtractionProvider;
  readonly domainAdapter?: LegacyDomainImportAdapter;
  readonly externalScanner?: MalwareScannerHook | null;
  readonly entitlementChecker?: LegacyMigrationFeatureEntitlementChecker;
  readonly isProduction?: boolean;
}

export class LegacyMigrationService {
  private readonly repo: LegacyMigrationRepository;
  private readonly evidenceStore: LegacyEvidenceObjectStore;
  private readonly extractionService: LegacyDataExtractionService;
  private readonly domainAdapter: LegacyDomainImportAdapter;
  private readonly externalScanner: MalwareScannerHook | null;
  private readonly entitlementChecker: LegacyMigrationFeatureEntitlementChecker;
  private readonly isProduction: boolean;

  constructor(options?: LegacyMigrationServiceOptions) {
    this.repo = options?.repository || new InMemoryLegacyMigrationRepository();
    this.evidenceStore = options?.evidenceStore || new InMemoryImmutableEvidenceStore();
    this.extractionService = new LegacyDataExtractionService(options?.extractionProvider);
    this.domainAdapter = options?.domainAdapter || new InMemoryDomainImportAdapter();
    this.externalScanner = options?.externalScanner ?? null;
    this.entitlementChecker = options?.entitlementChecker || {
      async isF20EnabledForSchool() {
        return true;
      }
    };
    this.isProduction = options?.isProduction ?? false;
  }

  private primaryRoleOf(principal: AuthorizedPrincipal): string {
    return principal.roles[0] || 'unknown';
  }

  private async assertSchoolLocalAccess(
    actor: LegacyMigrationActorContext,
    requiredPermission: string,
    opts?: {
      requirePrincipalApproverRole?: boolean;
      confidentiality?: LegacyDocumentConfidentiality;
    }
  ): Promise<LegacyMigrationScope> {
    if (!actor.principal) {
      throw new LegacyMigrationError('FORBIDDEN', 'Authentication is required.', 401);
    }

    // Hard boundary: platform / control-plane identities must NEVER access school-owned migration records
    if (actor.principal.roles.some(role => CONTROL_PLANE_ROLE_MARKERS.has(role))) {
      throw new LegacyMigrationError(
        'CONTROL_PLANE_ACCESS_DENIED',
        'Control-plane / platform administrator identities cannot access school-owned legacy migration records.',
        403
      );
    }

    const entitled = await this.entitlementChecker.isF20EnabledForSchool({
      tenantId: actor.principal.tenantId,
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId
    });
    if (!entitled) {
      throw new LegacyMigrationError(
        'FEATURE_NOT_ENTITLED',
        'F20 (School Legacy Data Migration & Historical Records Onboarding Engine) is not enabled for this school instance.',
        403
      );
    }

    if (!actor.principal.hasPermissionFor(requiredPermission, 'school', actor.schoolId)) {
      throw new LegacyMigrationError(
        'FORBIDDEN',
        `Missing required legacy migration permission: ${requiredPermission}.`,
        403
      );
    }

    // Strict Principal/Proprietor vs ICT Separation of Duties for Approve & Execute
    if (opts?.requirePrincipalApproverRole) {
      const hasPrincipalAuthority = actor.principal.roles.some(r => PRINCIPAL_APPROVER_ROLES.has(r));
      const isIctOnly =
        actor.principal.roles.some(r => ICT_ROLE_MARKERS.has(r)) && !hasPrincipalAuthority;
      if (!hasPrincipalAuthority || isIctOnly) {
        throw new LegacyMigrationError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          'Only the authorised School Principal/Proprietor (school_admin) may approve or execute authoritative legacy imports; ICT staff cannot self-approve or execute.',
          403
        );
      }
    }

    // Domain confidentiality check: ICT/operators cannot bypass confidential HR/Medical/Finance permissions
    if (opts?.confidentiality) {
      this.assertConfidentialityAccess(actor.principal, actor.schoolId, opts.confidentiality);
    }

    return {
      tenant: actor.principal.tenant,
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId
    };
  }

  private assertConfidentialityAccess(
    principal: AuthorizedPrincipal,
    schoolId: string,
    confidentiality: LegacyDocumentConfidentiality
  ): void {
    const isPrincipal = principal.roles.some(r => PRINCIPAL_APPROVER_ROLES.has(r));
    if (isPrincipal) return;

    if (
      confidentiality === 'hr_confidential' &&
      !principal.hasPermissionFor(PERMISSIONS.hrConfidentialRead, 'school', schoolId)
    ) {
      throw new LegacyMigrationError(
        'FORBIDDEN',
        'Access to confidential HR legacy records requires explicit hr.confidential.read authorisation.',
        403
      );
    }
    if (
      confidentiality === 'medical_restricted' &&
      !principal.hasPermissionFor(PERMISSIONS.studentsMedicalRead, 'school', schoolId)
    ) {
      throw new LegacyMigrationError(
        'FORBIDDEN',
        'Access to restricted medical legacy records requires explicit students.medical.read authorisation.',
        403
      );
    }
    if (
      confidentiality === 'financial_restricted' &&
      !principal.hasPermissionFor(PERMISSIONS.schoolFinanceAccountingRead, 'school', schoolId)
    ) {
      throw new LegacyMigrationError(
        'FORBIDDEN',
        'Access to restricted financial legacy records requires explicit school_finance.accounting.read authorisation.',
        403
      );
    }
  }

  private canReadConfidentiality(
    principal: AuthorizedPrincipal,
    schoolId: string,
    confidentiality: LegacyDocumentConfidentiality
  ): boolean {
    try {
      this.assertConfidentialityAccess(principal, schoolId, confidentiality);
      return true;
    } catch {
      return false;
    }
  }

  private async audit(
    scope: LegacyMigrationScope,
    actor: LegacyMigrationActorContext,
    input: {
      projectId: string | null;
      action: string;
      entityType: string;
      entityId: string;
      details?: Record<string, unknown>;
    }
  ): Promise<void> {
    const entry: LegacyMigrationAuditLogRecord = {
      id: crypto.randomUUID(),
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: scope.applicationInstanceId,
      projectId: input.projectId,
      actorUserId: actor.principal.userId,
      actorRole: this.primaryRoleOf(actor.principal),
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      details: input.details || {},
      occurredAt: new Date().toISOString()
    };
    await this.repo.appendAuditLog(scope, entry);
  }

  async getSettings(actor: LegacyMigrationActorContext): Promise<SchoolLegacyMigrationSettings> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    return this.repo.getSettings(scope);
  }

  async updateSettings(
    actor: LegacyMigrationActorContext,
    patch: Record<string, unknown>
  ): Promise<SchoolLegacyMigrationSettings> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationApprove, {
      requirePrincipalApproverRole: true
    });
    const current = await this.repo.getSettings(scope);
    const candidate = { ...current, ...patch };
    const validated = validateSchoolLegacyMigrationSettings(candidate);
    if (!validated.valid) {
      throw new LegacyMigrationError(
        'VALIDATION_ERROR',
        `Invalid F20 configuration: ${validated.errors.join(' ')}`,
        400
      );
    }
    const saved = await this.repo.saveSettings(
      scope,
      candidate as SchoolLegacyMigrationSettings,
      actor.principal.userId
    );
    await this.audit(scope, actor, {
      projectId: null,
      action: 'settings.updated',
      entityType: 'school_settings',
      entityId: scope.schoolId,
      details: { maxUploadSizeMb: saved.maxUploadSizeMb, maxBatchSize: saved.maxBatchSize }
    });
    return saved;
  }

  async getOverview(actor: LegacyMigrationActorContext): Promise<{
    projects: LegacyMigrationProjectRecord[];
    settings: SchoolLegacyMigrationSettings;
    mappingProfileCount: number;
    recentAuditLogs: LegacyMigrationAuditLogRecord[];
  }> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    const [projects, settings, profiles, auditLogs] = await Promise.all([
      this.repo.listProjects(scope),
      this.repo.getSettings(scope),
      this.repo.listMappingProfiles(scope),
      actor.principal.hasPermissionFor(PERMISSIONS.legacyMigrationAuditRead, 'school', scope.schoolId)
        ? this.repo.listAuditLogs(scope)
        : Promise.resolve([])
    ]);
    return {
      projects,
      settings,
      mappingProfileCount: profiles.length,
      recentAuditLogs: auditLogs.slice(0, 25)
    };
  }

  async createProject(
    actor: LegacyMigrationActorContext,
    input: {
      name: string;
      description?: string;
      legacySystemName?: string | null;
      targetDomains: readonly LegacyMigrationDomain[];
      retentionDays?: number;
    }
  ): Promise<LegacyMigrationProjectRecord> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationProjectCreate);
    const name = String(input.name || '').trim();
    if (!name || name.length < 3) {
      throw new LegacyMigrationError('VALIDATION_ERROR', 'Project name must be at least 3 characters.', 400);
    }
    const targetDomains = (input.targetDomains || []).filter(d =>
      (LEGACY_MIGRATION_DOMAINS as readonly string[]).includes(d)
    );
    if (targetDomains.length === 0) {
      throw new LegacyMigrationError(
        'VALIDATION_ERROR',
        'At least one valid target migration domain must be selected.',
        400
      );
    }

    const settings = await this.repo.getSettings(scope);
    const retentionDays = Math.max(
      365,
      Math.min(3650, Number(input.retentionDays ?? settings.sourceEvidenceRetentionDays))
    );
    const now = new Date().toISOString();
    const project: LegacyMigrationProjectRecord = {
      id: crypto.randomUUID(),
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: scope.applicationInstanceId,
      name,
      description: String(input.description || '').trim(),
      legacySystemName: input.legacySystemName ? String(input.legacySystemName).trim() : null,
      targetDomains,
      status: 'draft',
      retentionDays,
      createdByUserId: actor.principal.userId,
      createdByRole: this.primaryRoleOf(actor.principal),
      createdAt: now,
      updatedAt: now
    };
    const saved = await this.repo.createProject(scope, project);
    await this.audit(scope, actor, {
      projectId: saved.id,
      action: 'project.created',
      entityType: 'project',
      entityId: saved.id,
      details: { name: saved.name, targetDomains: saved.targetDomains }
    });
    return saved;
  }

  async listProjects(actor: LegacyMigrationActorContext): Promise<LegacyMigrationProjectRecord[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    return this.repo.listProjects(scope);
  }

  async getProject(
    actor: LegacyMigrationActorContext,
    projectId: string
  ): Promise<LegacyMigrationProjectRecord> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    const project = await this.repo.getProject(scope, projectId);
    if (!project) {
      throw new LegacyMigrationError('NOT_FOUND', 'Legacy migration project not found.', 404);
    }
    return project;
  }

  async uploadSourceDocument(
    actor: LegacyMigrationActorContext,
    input: {
      projectId: string;
      sourceName?: string;
      sourceType?: LegacyMigrationSourceRecord['sourceType'];
      domain: LegacyMigrationDomain;
      confidentiality?: LegacyDocumentConfidentiality;
      historicalPeriodLabel?: string | null;
      originalFileName: string;
      declaredMimeType: string;
      content: Buffer;
    }
  ): Promise<{
    document: LegacyMigrationDocumentRecord;
    source: LegacyMigrationSourceRecord;
    duplicateDetected: boolean;
  }> {
    const confidentiality = input.confidentiality || this.defaultConfidentialityForDomain(input.domain);
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationUpload, {
      confidentiality
    });
    const project = await this.repo.getProject(scope, input.projectId);
    if (!project) {
      throw new LegacyMigrationError('NOT_FOUND', 'Legacy migration project not found.', 404);
    }

    const settings = await this.repo.getSettings(scope);
    const validation = await validateAndScanLegacySourceUpload({
      originalFileName: input.originalFileName,
      declaredMimeType: input.declaredMimeType,
      content: input.content,
      maxUploadSizeMb: settings.maxUploadSizeMb,
      isProduction: this.isProduction,
      requireExternalMalwareScannerInProduction: settings.requireExternalMalwareScannerInProduction,
      externalScanner: this.externalScanner
    });

    const now = new Date();
    const retentionExpiresAt = new Date(
      now.getTime() + project.retentionDays * 24 * 60 * 60 * 1000
    ).toISOString();

    const source: LegacyMigrationSourceRecord = {
      id: crypto.randomUUID(),
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: scope.applicationInstanceId,
      projectId: project.id,
      sourceName: String(input.sourceName || validation.sanitizedFileName).trim(),
      sourceType: input.sourceType || 'mixed',
      domain: input.domain,
      confidentiality,
      historicalPeriodLabel: input.historicalPeriodLabel ? String(input.historicalPeriodLabel).trim() : null,
      notes: '',
      createdByUserId: actor.principal.userId,
      createdAt: now.toISOString()
    };
    await this.repo.createSource(scope, source);

    if (!validation.accepted) {
      const quarantinedDoc: LegacyMigrationDocumentRecord = {
        id: crypto.randomUUID(),
        tenantId: scope.tenant.tenantId,
        schoolId: scope.schoolId,
        applicationInstanceId: scope.applicationInstanceId,
        projectId: project.id,
        sourceId: source.id,
        domain: input.domain,
        confidentiality,
        originalFileName: input.originalFileName,
        sanitizedFileName: validation.sanitizedFileName,
        fileFormat: validation.format || 'txt',
        mimeType: validation.normalizedMimeType || 'application/octet-stream',
        sizeBytes: validation.sizeBytes,
        sha256Checksum: validation.sha256Checksum,
        duplicateOfDocumentId: null,
        storageKey: `quarantine/${scope.tenant.tenantId}/${scope.schoolId}/${project.id}/${crypto.randomUUID()}`,
        immutableEvidence: true,
        scanStatus: validation.scanStatus,
        scanEngine: validation.scanEngine,
        scanFindings: validation.scanFindings,
        processingStatus: validation.scanStatus === 'quarantined' ? 'quarantined' : 'rejected_security',
        retentionExpiresAt,
        uploadedByUserId: actor.principal.userId,
        uploadedByRole: this.primaryRoleOf(actor.principal),
        uploadedAt: now.toISOString()
      };
      await this.repo.createDocument(scope, quarantinedDoc);
      await this.audit(scope, actor, {
        projectId: project.id,
        action: 'document.security_rejected',
        entityType: 'document',
        entityId: quarantinedDoc.id,
        details: {
          scanStatus: validation.scanStatus,
          findings: validation.scanFindings,
          reason: validation.rejectionReason
        }
      });
      throw new LegacyMigrationError(
        validation.scanStatus === 'quarantined' ? 'SECURITY_QUARANTINED' : 'VALIDATION_ERROR',
        validation.rejectionReason || 'Uploaded file failed security validation.',
        400,
        {
          documentId: quarantinedDoc.id,
          scanStatus: validation.scanStatus,
          findings: validation.scanFindings
        }
      );
    }

    const existingDuplicate = await this.repo.findDocumentByChecksum(scope, validation.sha256Checksum);
    const docId = crypto.randomUUID();
    const storageKey = `immutable/${scope.tenant.tenantId}/${scope.schoolId}/${project.id}/${docId}/${validation.sanitizedFileName}`;

    await this.evidenceStore.putImmutable(storageKey, input.content, {
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      projectId: project.id,
      documentId: docId,
      sha256Checksum: validation.sha256Checksum,
      confidentiality
    });

    const document: LegacyMigrationDocumentRecord = {
      id: docId,
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: scope.applicationInstanceId,
      projectId: project.id,
      sourceId: source.id,
      domain: input.domain,
      confidentiality,
      originalFileName: input.originalFileName,
      sanitizedFileName: validation.sanitizedFileName,
      fileFormat: validation.format!,
      mimeType: validation.normalizedMimeType,
      sizeBytes: validation.sizeBytes,
      sha256Checksum: validation.sha256Checksum,
      duplicateOfDocumentId: existingDuplicate ? existingDuplicate.id : null,
      storageKey,
      immutableEvidence: true,
      scanStatus: 'clean',
      scanEngine: validation.scanEngine,
      scanFindings: [],
      processingStatus: 'uploaded',
      retentionExpiresAt,
      uploadedByUserId: actor.principal.userId,
      uploadedByRole: this.primaryRoleOf(actor.principal),
      uploadedAt: now.toISOString()
    };
    await this.repo.createDocument(scope, document);

    if (project.status === 'draft') {
      await this.repo.updateProject(scope, { ...project, status: 'uploading', updatedAt: now.toISOString() });
    }

    await this.audit(scope, actor, {
      projectId: project.id,
      action: 'document.uploaded',
      entityType: 'document',
      entityId: document.id,
      details: {
        fileFormat: document.fileFormat,
        sizeBytes: document.sizeBytes,
        sha256Checksum: document.sha256Checksum,
        duplicateOfDocumentId: document.duplicateOfDocumentId,
        confidentiality: document.confidentiality
      }
    });

    return {
      document,
      source,
      duplicateDetected: Boolean(existingDuplicate)
    };
  }

  async listDocuments(
    actor: LegacyMigrationActorContext,
    projectId: string
  ): Promise<LegacyMigrationDocumentRecord[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    const docs = await this.repo.listDocuments(scope, projectId);
    return docs.filter(d => this.canReadConfidentiality(actor.principal, scope.schoolId, d.confidentiality));
  }

  async getDocumentContent(
    actor: LegacyMigrationActorContext,
    projectId: string,
    documentId: string
  ): Promise<{ document: LegacyMigrationDocumentRecord; content: Buffer }> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    const doc = await this.repo.getDocument(scope, documentId);
    if (!doc || doc.projectId !== projectId) {
      throw new LegacyMigrationError('NOT_FOUND', 'Source document not found.', 404);
    }
    this.assertConfidentialityAccess(actor.principal, scope.schoolId, doc.confidentiality);
    if (doc.scanStatus !== 'clean') {
      throw new LegacyMigrationError(
        'SECURITY_QUARANTINED',
        'Quarantined or blocked files cannot be downloaded or processed.',
        403
      );
    }
    const content = await this.evidenceStore.get(doc.storageKey);
    if (!content) {
      throw new LegacyMigrationError('NOT_FOUND', 'Source evidence object not found in immutable store.', 404);
    }
    return { document: doc, content };
  }

  async extractDocument(
    actor: LegacyMigrationActorContext,
    input: {
      projectId: string;
      documentId: string;
      maxAttempts?: number;
      mappingProfileId?: string;
    }
  ): Promise<{
    job: LegacyMigrationExtractionJobRecord;
    stagedRecords: LegacyMigrationStagingRecord[];
    suggestedMappingRules: LegacyFieldMappingRule[];
  }> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationExtract);
    const project = await this.repo.getProject(scope, input.projectId);
    if (!project) {
      throw new LegacyMigrationError('NOT_FOUND', 'Legacy migration project not found.', 404);
    }
    const doc = await this.repo.getDocument(scope, input.documentId);
    if (!doc || doc.projectId !== project.id) {
      throw new LegacyMigrationError('NOT_FOUND', 'Source document not found.', 404);
    }
    this.assertConfidentialityAccess(actor.principal, scope.schoolId, doc.confidentiality);
    if (doc.scanStatus !== 'clean') {
      throw new LegacyMigrationError(
        'SECURITY_QUARANTINED',
        'Quarantined or blocked documents cannot be extracted.',
        400
      );
    }

    const content = await this.evidenceStore.get(doc.storageKey);
    if (!content) {
      throw new LegacyMigrationError('NOT_FOUND', 'Immutable source evidence payload missing.', 404);
    }

    const settings = await this.repo.getSettings(scope);
    const isMultimodal = ['jpg', 'jpeg', 'png', 'pdf'].includes(doc.fileFormat);
    if (isMultimodal && !settings.allowVertexAiExtraction) {
      throw new LegacyMigrationError(
        'FORBIDDEN',
        'Vertex AI multimodal extraction is disabled in this school’s F20 settings.',
        403
      );
    }

    const sources = await this.repo.listSources(scope, project.id);
    const sourceMeta = sources.find(s => s.id === doc.sourceId);

    const maxAttempts = Math.max(1, Math.min(3, input.maxAttempts ?? 2));
    const startedAt = new Date().toISOString();
    let job: LegacyMigrationExtractionJobRecord = {
      id: crypto.randomUUID(),
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: scope.applicationInstanceId,
      projectId: project.id,
      documentId: doc.id,
      domain: doc.domain,
      extractionMode: isMultimodal ? 'vertex_ai_multimodal' : 'structured_parser',
      providerIdentity: isMultimodal ? 'vertex_ai_central_gateway' : 'sldm_deterministic_structured_parser',
      modelIdentity: null,
      extractionVersion: LEGACY_EXTRACTION_ENGINE_VERSION,
      status: 'running',
      attemptCount: 0,
      maxAttempts,
      extractedRecordCount: 0,
      lowConfidenceRecordCount: 0,
      warnings: [],
      errorMessage: null,
      initiatedByUserId: actor.principal.userId,
      startedAt,
      completedAt: null
    };
    await this.repo.createExtractionJob(scope, job);
    await this.repo.updateDocumentProcessingStatus(scope, doc.id, 'extracting');
    await this.repo.updateProject(scope, { ...project, status: 'extracting', updatedAt: startedAt });

    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      job = { ...job, attemptCount: attempt, status: attempt > 1 ? 'retrying' : 'running' };
      await this.repo.updateExtractionJob(scope, job);
      try {
        const outcome = await this.extractionService.extractDocument({
          tenantId: scope.tenant.tenantId,
          schoolId: scope.schoolId,
          documentId: doc.id,
          domain: doc.domain,
          fileName: doc.sanitizedFileName,
          fileFormat: doc.fileFormat,
          mimeType: doc.mimeType,
          content
        });

        // Build suggested or profile-driven mapping rules
        const allHeaders = Array.from(
          new Set(outcome.records.flatMap(r => Object.keys(r.rawExtractedFields)))
        );
        let rules = suggestFieldMappingRules(doc.domain, allHeaders);
        if (input.mappingProfileId) {
          const profile = await this.repo.getMappingProfile(scope, input.mappingProfileId);
          if (profile && profile.domain === doc.domain) {
            rules = [...profile.rules];
          }
        }

        const nowIso = new Date().toISOString();
        const staged: LegacyMigrationStagingRecord[] = outcome.records.map(candidate => {
          const mappedFields = applyFieldMappingRules(candidate.rawExtractedFields, rules);
          const lowConf = candidate.averageConfidence < 0.75;
          return {
            id: crypto.randomUUID(),
            tenantId: scope.tenant.tenantId,
            schoolId: scope.schoolId,
            applicationInstanceId: scope.applicationInstanceId,
            projectId: project.id,
            documentId: doc.id,
            extractionJobId: job.id,
            domain: doc.domain,
            targetFeature: DOMAIN_TO_CANONICAL_FEATURE_MAP[doc.domain],
            confidentiality: doc.confidentiality,
            sourceRowNumber: candidate.sourceRowNumber,
            sourcePageNumber: candidate.sourcePageNumber,
            sourceReferenceKey: candidate.sourceReferenceKey,
            rawExtractedFields: candidate.rawExtractedFields,
            mappedFields,
            fieldProvenance: candidate.fieldProvenance,
            averageConfidence: candidate.averageConfidence,
            historicalPeriodLabel: sourceMeta?.historicalPeriodLabel ?? null,
            isHistoricalRecord: Boolean(sourceMeta?.historicalPeriodLabel),
            historicalLifecycleStatus:
              typeof mappedFields.lifecycleStatus === 'string'
                ? mappedFields.lifecycleStatus
                : typeof mappedFields.employmentStatus === 'string'
                  ? mappedFields.employmentStatus
                  : null,
            validationStatus: lowConf ? 'requires_human_review' : 'valid',
            validationIssues: candidate.warnings.map(w => ({
              code: w,
              severity: lowConf ? 'review_required' : 'warning',
              field: '_extraction',
              message: w
            })),
            duplicateCandidateId: null,
            duplicateResolution: null,
            status: 'staged',
            reviewedByUserId: null,
            reviewedAt: null,
            updatedAt: nowIso
          };
        });

        await this.repo.saveStagingRecords(scope, staged);
        const lowConfidenceCount = staged.filter(r => r.averageConfidence < 0.75).length;
        const completedJob: LegacyMigrationExtractionJobRecord = {
          ...job,
          extractionMode: outcome.extractionMode,
          providerIdentity: outcome.providerIdentity,
          modelIdentity: outcome.modelIdentity,
          extractionVersion: outcome.extractionVersion,
          status:
            outcome.warnings.length > 0 || lowConfidenceCount > 0
              ? 'completed_with_warnings'
              : 'completed',
          extractedRecordCount: staged.length,
          lowConfidenceRecordCount: lowConfidenceCount,
          warnings: outcome.warnings,
          errorMessage: null,
          completedAt: nowIso
        };
        await this.repo.updateExtractionJob(scope, completedJob);
        await this.repo.updateDocumentProcessingStatus(scope, doc.id, 'staged');
        await this.repo.updateProject(scope, { ...project, status: 'mapping', updatedAt: nowIso });

        await this.audit(scope, actor, {
          projectId: project.id,
          action: 'extraction.completed',
          entityType: 'extraction_job',
          entityId: completedJob.id,
          details: {
            documentId: doc.id,
            extractionMode: completedJob.extractionMode,
            modelIdentity: completedJob.modelIdentity,
            extractedRecordCount: completedJob.extractedRecordCount,
            lowConfidenceRecordCount: completedJob.lowConfidenceRecordCount,
            attempts: completedJob.attemptCount
          }
        });

        return {
          job: completedJob,
          stagedRecords: staged,
          suggestedMappingRules: rules
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    const failedAt = new Date().toISOString();
    const failedJob: LegacyMigrationExtractionJobRecord = {
      ...job,
      status: 'failed',
      errorMessage: lastError?.message || 'Document extraction failed.',
      completedAt: failedAt
    };
    await this.repo.updateExtractionJob(scope, failedJob);
    await this.repo.updateDocumentProcessingStatus(scope, doc.id, 'extraction_failed');
    await this.audit(scope, actor, {
      projectId: project.id,
      action: 'extraction.failed',
      entityType: 'extraction_job',
      entityId: failedJob.id,
      details: { documentId: doc.id, error: failedJob.errorMessage, attempts: failedJob.attemptCount }
    });
    throw new LegacyMigrationError(
      'EXTRACTION_FAILED',
      failedJob.errorMessage || 'Document extraction failed.',
      502,
      { jobId: failedJob.id, attempts: failedJob.attemptCount }
    );
  }

  async listExtractionJobs(
    actor: LegacyMigrationActorContext,
    projectId: string
  ): Promise<LegacyMigrationExtractionJobRecord[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    return this.repo.listExtractionJobs(scope, projectId);
  }

  async saveMappingProfile(
    actor: LegacyMigrationActorContext,
    input: {
      projectId?: string | null;
      profileName: string;
      domain: LegacyMigrationDomain;
      rules: readonly LegacyFieldMappingRule[];
      reusableAtSchoolLevel?: boolean;
    }
  ): Promise<LegacyMigrationFieldMappingProfile> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationMappingManage);
    const profileName = String(input.profileName || '').trim();
    if (!profileName) {
      throw new LegacyMigrationError('VALIDATION_ERROR', 'Mapping profile name is required.', 400);
    }
    const now = new Date().toISOString();
    const profile: LegacyMigrationFieldMappingProfile = {
      id: crypto.randomUUID(),
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: scope.applicationInstanceId,
      projectId: input.projectId ?? null,
      profileName,
      domain: input.domain,
      rules: input.rules,
      reusableAtSchoolLevel: input.reusableAtSchoolLevel !== false,
      sharedAcrossSchools: false,
      createdByUserId: actor.principal.userId,
      createdAt: now,
      updatedAt: now
    };
    const saved = await this.repo.saveMappingProfile(scope, profile);
    await this.audit(scope, actor, {
      projectId: profile.projectId,
      action: 'mapping_profile.saved',
      entityType: 'mapping_profile',
      entityId: saved.id,
      details: { profileName: saved.profileName, domain: saved.domain, ruleCount: saved.rules.length }
    });
    return saved;
  }

  async listMappingProfiles(
    actor: LegacyMigrationActorContext
  ): Promise<LegacyMigrationFieldMappingProfile[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    return this.repo.listMappingProfiles(scope);
  }

  async applyMappingToProject(
    actor: LegacyMigrationActorContext,
    input: {
      projectId: string;
      domain: LegacyMigrationDomain;
      rules: readonly LegacyFieldMappingRule[];
    }
  ): Promise<LegacyMigrationStagingRecord[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationMappingManage);
    const records = await this.repo.listStagingRecords(scope, input.projectId);
    const now = new Date().toISOString();
    const updated: LegacyMigrationStagingRecord[] = [];
    for (const r of records) {
      if (r.domain !== input.domain || r.status === 'imported') continue;
      this.assertConfidentialityAccess(actor.principal, scope.schoolId, r.confidentiality);
      const mappedFields = applyFieldMappingRules(r.rawExtractedFields, input.rules);
      const next: LegacyMigrationStagingRecord = {
        ...r,
        mappedFields,
        updatedAt: now
      };
      await this.repo.updateStagingRecord(scope, next);
      updated.push(next);
    }
    return updated;
  }

  async listStagingRecords(
    actor: LegacyMigrationActorContext,
    projectId: string
  ): Promise<LegacyMigrationStagingRecord[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    const records = await this.repo.listStagingRecords(scope, projectId);
    return records.filter(r => this.canReadConfidentiality(actor.principal, scope.schoolId, r.confidentiality));
  }

  async reviewStagingRecord(
    actor: LegacyMigrationActorContext,
    input: {
      projectId: string;
      recordId: string;
      mappedFieldsPatch?: Record<string, unknown>;
      duplicateResolution?: LegacyMigrationStagingRecord['duplicateResolution'];
      rejectRecord?: boolean;
      confirmHumanReview?: boolean;
    }
  ): Promise<LegacyMigrationStagingRecord> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationValidationManage);
    const existing = await this.repo.getStagingRecord(scope, input.recordId);
    if (!existing || existing.projectId !== input.projectId) {
      throw new LegacyMigrationError('NOT_FOUND', 'Staging record not found.', 404);
    }
    this.assertConfidentialityAccess(actor.principal, scope.schoolId, existing.confidentiality);

    const now = new Date().toISOString();
    const nextMapped = input.mappedFieldsPatch
      ? { ...existing.mappedFields, ...input.mappedFieldsPatch }
      : existing.mappedFields;
    const nextConfidence = input.confirmHumanReview ? Math.max(existing.averageConfidence, 0.95) : existing.averageConfidence;
    const next: LegacyMigrationStagingRecord = {
      ...existing,
      mappedFields: nextMapped,
      averageConfidence: nextConfidence,
      duplicateResolution: input.duplicateResolution ?? existing.duplicateResolution,
      validationStatus: input.rejectRecord ? 'rejected' : existing.validationStatus,
      status: input.rejectRecord ? 'rejected' : 'staged',
      reviewedByUserId: actor.principal.userId,
      reviewedAt: now,
      updatedAt: now
    };
    const saved = await this.repo.updateStagingRecord(scope, next);
    await this.audit(scope, actor, {
      projectId: input.projectId,
      action: input.rejectRecord ? 'staging_record.rejected' : 'staging_record.reviewed',
      entityType: 'staging_record',
      entityId: saved.id,
      details: {
        duplicateResolution: saved.duplicateResolution,
        confirmHumanReview: Boolean(input.confirmHumanReview)
      }
    });
    return saved;
  }

  async validateProject(
    actor: LegacyMigrationActorContext,
    projectId: string,
    opts?: {
      knownClasses?: readonly string[];
      knownSubjects?: readonly string[];
    }
  ): Promise<{
    report: LegacyValidationReportSummary;
    records: LegacyMigrationStagingRecord[];
  }> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationValidationManage);
    const project = await this.repo.getProject(scope, projectId);
    if (!project) {
      throw new LegacyMigrationError('NOT_FOUND', 'Legacy migration project not found.', 404);
    }

    const records = await this.repo.listStagingRecords(scope, projectId);
    const known = await this.domainAdapter.listKnownReferences({
      tenant: scope.tenant,
      schoolId: scope.schoolId
    });
    const seenBatchKeys = new Set<string>();
    const knownClasses = opts?.knownClasses ? new Set(opts.knownClasses.map(c => c.trim().toUpperCase())) : undefined;
    const knownSubjects = opts?.knownSubjects ? new Set(opts.knownSubjects.map(s => s.trim().toUpperCase())) : undefined;

    const now = new Date().toISOString();
    const updatedRecords: LegacyMigrationStagingRecord[] = [];
    for (const r of records) {
      if (r.status === 'imported') {
        updatedRecords.push(r);
        continue;
      }
      if (r.validationStatus === 'rejected' || r.status === 'rejected') {
        updatedRecords.push(r);
        continue;
      }
      const outcome = validateStagedRecord(r, {
        knownAdmissionNumbers: known.admissionNumbers,
        knownStaffNumbers: known.staffNumbers,
        knownClasses,
        knownSubjects,
        existingResultCompositeKeys: known.resultCompositeKeys,
        seenBatchKeys
      });
      const next: LegacyMigrationStagingRecord = {
        ...r,
        validationStatus: outcome.validationStatus,
        validationIssues: outcome.validationIssues,
        isHistoricalRecord: outcome.isHistoricalRecord,
        historicalLifecycleStatus: outcome.historicalLifecycleStatus,
        duplicateCandidateId: outcome.duplicateCandidateId,
        status:
          outcome.validationStatus === 'valid' || outcome.validationStatus === 'valid_with_warnings'
            ? 'validated'
            : r.status === 'extracted'
              ? 'staged'
              : r.status,
        updatedAt: now
      };
      await this.repo.updateStagingRecord(scope, next);
      updatedRecords.push(next);
    }

    await this.repo.updateProject(scope, { ...project, status: 'validating', updatedAt: now });
    const report = summarizeValidationReport(projectId, updatedRecords);
    await this.audit(scope, actor, {
      projectId,
      action: 'project.validated',
      entityType: 'project',
      entityId: projectId,
      details: {
        totalRecords: report.totalRecords,
        validCount: report.validCount,
        validWithWarningsCount: report.validWithWarningsCount,
        requiresHumanReviewCount: report.requiresHumanReviewCount,
        invalidCount: report.invalidCount,
        duplicateCount: report.duplicateCount,
        unmatchedCount: report.unmatchedCount,
        rejectedCount: report.rejectedCount
      }
    });
    return { report, records: updatedRecords };
  }

  async createDryRunPreviewBatch(
    actor: LegacyMigrationActorContext,
    input: {
      projectId: string;
      batchName: string;
      stagingRecordIds?: readonly string[];
      idempotencyKey?: string;
    }
  ): Promise<LegacyMigrationBatchRecord> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationPreview);
    const project = await this.repo.getProject(scope, input.projectId);
    if (!project) {
      throw new LegacyMigrationError('NOT_FOUND', 'Legacy migration project not found.', 404);
    }

    const settings = await this.repo.getSettings(scope);
    const allRecords = await this.repo.listStagingRecords(scope, project.id);
    const selected =
      input.stagingRecordIds && input.stagingRecordIds.length > 0
        ? allRecords.filter(r => input.stagingRecordIds!.includes(r.id))
        : allRecords.filter(r => r.status !== 'imported');

    if (selected.length === 0) {
      throw new LegacyMigrationError('VALIDATION_ERROR', 'No staging records selected for migration batch.', 400);
    }
    if (selected.length > settings.maxBatchSize) {
      throw new LegacyMigrationError(
        'VALIDATION_ERROR',
        `Batch exceeds configured maxBatchSize (${settings.maxBatchSize}). Split into bounded batches.`,
        400
      );
    }

    for (const r of selected) {
      this.assertConfidentialityAccess(actor.principal, scope.schoolId, r.confidentiality);
    }

    const idempotencyKey =
      input.idempotencyKey?.trim() ||
      `batch-${project.id}-${crypto.createHash('sha256').update(selected.map(r => r.id).sort().join(',')).digest('hex').slice(0, 16)}`;

    const existing = await this.repo.findBatchByIdempotencyKey(scope, project.id, idempotencyKey);
    if (existing) return existing;

    const batchId = crypto.randomUUID();
    const targetFeatureBreakdown: Record<string, number> = {};
    let wouldImport = 0;
    let wouldSkipDuplicate = 0;
    let blockedInvalidOrReview = 0;
    let historicalPreservedCount = 0;

    for (const r of selected) {
      targetFeatureBreakdown[r.targetFeature] = (targetFeatureBreakdown[r.targetFeature] || 0) + 1;
      if (r.isHistoricalRecord) historicalPreservedCount += 1;
      if (r.validationStatus === 'duplicate' && r.duplicateResolution === 'skip_duplicate') {
        wouldSkipDuplicate += 1;
      } else if (
        r.validationStatus === 'valid' ||
        r.validationStatus === 'valid_with_warnings' ||
        (r.validationStatus === 'duplicate' &&
          (r.duplicateResolution === 'merge_existing' || r.duplicateResolution === 'create_distinct'))
      ) {
        wouldImport += 1;
      } else {
        blockedInvalidOrReview += 1;
      }
    }

    const now = new Date().toISOString();
    const dryRunSummary: LegacyBatchDryRunSummary = {
      batchId,
      totalSelected: selected.length,
      wouldImport,
      wouldSkipDuplicate,
      blockedInvalidOrReview,
      historicalPreservedCount,
      targetFeatureBreakdown,
      generatedAt: now
    };

    const batch: LegacyMigrationBatchRecord = {
      id: batchId,
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: scope.applicationInstanceId,
      projectId: project.id,
      batchName: String(input.batchName || `Batch ${now.slice(0, 10)}`).trim(),
      domains: Array.from(new Set(selected.map(r => r.domain))),
      stagingRecordIds: selected.map(r => r.id),
      idempotencyKey,
      status: 'dry_run_ready',
      dryRunSummary,
      submittedByUserId: null,
      submittedAt: null,
      approvedByUserId: null,
      approvedByRole: null,
      approvedAt: null,
      approvalDecisionNotes: null,
      executedByUserId: null,
      executedAt: null,
      importedCount: 0,
      skippedDuplicateCount: 0,
      failedCount: 0,
      rejectedCount: 0,
      failureDetails: [],
      createdAt: now,
      updatedAt: now
    };

    const saved = await this.repo.createBatch(scope, batch);
    await this.audit(scope, actor, {
      projectId: project.id,
      action: 'batch.dry_run_created',
      entityType: 'batch',
      entityId: saved.id,
      details: { dryRunSummary }
    });
    return saved;
  }

  async submitBatchForApproval(
    actor: LegacyMigrationActorContext,
    input: { projectId: string; batchId: string }
  ): Promise<LegacyMigrationBatchRecord> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationSubmit);
    const batch = await this.repo.getBatch(scope, input.batchId);
    if (!batch || batch.projectId !== input.projectId) {
      throw new LegacyMigrationError('NOT_FOUND', 'Migration batch not found.', 404);
    }
    if (batch.status !== 'dry_run_ready' && batch.status !== 'draft') {
      throw new LegacyMigrationError(
        'CONFLICT',
        `Batch cannot be submitted from status "${batch.status}".`,
        409
      );
    }
    const now = new Date().toISOString();
    const updated: LegacyMigrationBatchRecord = {
      ...batch,
      status: 'submitted_for_approval',
      submittedByUserId: actor.principal.userId,
      submittedAt: now,
      updatedAt: now
    };
    await this.repo.updateBatch(scope, updated);
    const project = await this.repo.getProject(scope, input.projectId);
    if (project) {
      await this.repo.updateProject(scope, { ...project, status: 'pending_approval', updatedAt: now });
    }
    await this.audit(scope, actor, {
      projectId: input.projectId,
      action: 'batch.submitted_for_approval',
      entityType: 'batch',
      entityId: batch.id
    });
    return updated;
  }

  async decideBatchApproval(
    actor: LegacyMigrationActorContext,
    input: {
      projectId: string;
      batchId: string;
      decision: 'approved' | 'rejected';
      notes: string;
    }
  ): Promise<{ batch: LegacyMigrationBatchRecord; approval: LegacyMigrationApprovalRecord }> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationApprove, {
      requirePrincipalApproverRole: true
    });
    const batch = await this.repo.getBatch(scope, input.batchId);
    if (!batch || batch.projectId !== input.projectId) {
      throw new LegacyMigrationError('NOT_FOUND', 'Migration batch not found.', 404);
    }
    if (batch.status !== 'submitted_for_approval' && batch.status !== 'dry_run_ready') {
      throw new LegacyMigrationError(
        'CONFLICT',
        `Batch cannot be decided from status "${batch.status}".`,
        409
      );
    }

    const now = new Date().toISOString();
    const approval: LegacyMigrationApprovalRecord = {
      id: crypto.randomUUID(),
      tenantId: scope.tenant.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: scope.applicationInstanceId,
      projectId: input.projectId,
      batchId: batch.id,
      decision: input.decision,
      actorUserId: actor.principal.userId,
      actorRole: this.primaryRoleOf(actor.principal),
      notes: String(input.notes || '').trim(),
      createdAt: now
    };
    await this.repo.createApproval(scope, approval);

    const updatedBatch: LegacyMigrationBatchRecord = {
      ...batch,
      status: input.decision === 'approved' ? 'approved' : 'rejected',
      approvedByUserId: actor.principal.userId,
      approvedByRole: this.primaryRoleOf(actor.principal),
      approvedAt: now,
      approvalDecisionNotes: approval.notes,
      updatedAt: now
    };
    await this.repo.updateBatch(scope, updatedBatch);

    const allStaging = await this.repo.listStagingRecords(scope, input.projectId);
    const idSet = new Set(batch.stagingRecordIds);
    for (const r of allStaging) {
      if (!idSet.has(r.id) || r.status === 'imported') continue;
      if (input.decision === 'approved' && (r.validationStatus === 'valid' || r.validationStatus === 'valid_with_warnings')) {
        await this.repo.updateStagingRecord(scope, { ...r, status: 'approved', updatedAt: now });
      }
    }

    const project = await this.repo.getProject(scope, input.projectId);
    if (project) {
      await this.repo.updateProject(scope, {
        ...project,
        status: input.decision === 'approved' ? 'approved' : 'rejected',
        updatedAt: now
      });
    }

    await this.audit(scope, actor, {
      projectId: input.projectId,
      action: `batch.${input.decision}`,
      entityType: 'batch',
      entityId: batch.id,
      details: { notes: approval.notes }
    });

    return { batch: updatedBatch, approval };
  }

  async executeApprovedBatch(
    actor: LegacyMigrationActorContext,
    input: { projectId: string; batchId: string }
  ): Promise<{
    batch: LegacyMigrationBatchRecord;
    recordLinks: LegacyMigrationRecordLink[];
    replayedIdempotently: boolean;
  }> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationExecute, {
      requirePrincipalApproverRole: true
    });
    const batch = await this.repo.getBatch(scope, input.batchId);
    if (!batch || batch.projectId !== input.projectId) {
      throw new LegacyMigrationError('NOT_FOUND', 'Migration batch not found.', 404);
    }

    // Idempotent replay when already completed
    if (batch.status === 'completed') {
      const links = (await this.repo.listRecordLinks(scope, input.projectId)).filter(
        l => l.batchId === batch.id
      );
      return { batch, recordLinks: links, replayedIdempotently: true };
    }

    if (batch.status !== 'approved' && batch.status !== 'partially_completed' && batch.status !== 'failed') {
      throw new LegacyMigrationError(
        'CONFLICT',
        'Migration batch must receive explicit Principal/Proprietor approval before authoritative import execution.',
        409
      );
    }

    const now = new Date().toISOString();
    await this.repo.updateBatch(scope, { ...batch, status: 'executing', updatedAt: now });

    const allRecords = await this.repo.listStagingRecords(scope, input.projectId);
    const recordMap = new Map(allRecords.map(r => [r.id, r]));
    const existingLinks = await this.repo.listRecordLinks(scope, input.projectId);
    const linkedStagingIds = new Set(existingLinks.map(l => l.stagingRecordId));

    let importedCount = batch.importedCount;
    let skippedDuplicateCount = batch.skippedDuplicateCount;
    let rejectedCount = 0;
    const failureDetails: { stagingRecordId: string; sourceReferenceKey: string; reason: string }[] = [];
    const createdLinks: LegacyMigrationRecordLink[] = [];

    for (const stagingId of batch.stagingRecordIds) {
      const record = recordMap.get(stagingId);
      if (!record) continue;
      if (linkedStagingIds.has(record.id) || record.status === 'imported') {
        continue; // Safe idempotent retry skips already-imported rows
      }

      // Skip explicitly marked duplicate skips
      if (record.validationStatus === 'duplicate' && record.duplicateResolution === 'skip_duplicate') {
        skippedDuplicateCount += 1;
        await this.repo.updateStagingRecord(scope, {
          ...record,
          status: 'skipped_duplicate',
          updatedAt: new Date().toISOString()
        });
        continue;
      }

      // Never silently import invalid, rejected, unmatched, unresolved duplicates, or unreviewed low-confidence records
      const eligible =
        record.validationStatus === 'valid' ||
        record.validationStatus === 'valid_with_warnings' ||
        (record.validationStatus === 'duplicate' &&
          (record.duplicateResolution === 'merge_existing' || record.duplicateResolution === 'create_distinct'));

      if (!eligible) {
        rejectedCount += 1;
        failureDetails.push({
          stagingRecordId: record.id,
          sourceReferenceKey: record.sourceReferenceKey,
          reason: `Blocked from authoritative import due to validation status "${record.validationStatus}".`
        });
        continue;
      }

      const recordIdemKey = `${batch.idempotencyKey}:${record.id}`;
      try {
        const result = await this.domainAdapter.importRecord(
          {
            tenant: scope.tenant,
            schoolId: scope.schoolId,
            applicationInstanceId: scope.applicationInstanceId,
            projectId: input.projectId,
            batchId: batch.id,
            actorUserId: actor.principal.userId
          },
          record,
          recordIdemKey
        );

        const link: LegacyMigrationRecordLink = {
          id: crypto.randomUUID(),
          tenantId: scope.tenant.tenantId,
          schoolId: scope.schoolId,
          applicationInstanceId: scope.applicationInstanceId,
          projectId: input.projectId,
          batchId: batch.id,
          documentId: record.documentId,
          stagingRecordId: record.id,
          domain: record.domain,
          targetFeature: result.targetFeature,
          targetTable: result.targetTable,
          destinationRecordId: result.destinationRecordId,
          sourceReferenceKey: record.sourceReferenceKey,
          idempotencyKey: recordIdemKey,
          historicalPreserved: result.historicalPreserved,
          importedAt: new Date().toISOString()
        };
        await this.repo.createRecordLink(scope, link);
        createdLinks.push(link);
        linkedStagingIds.add(record.id);

        if (result.deduplicated && record.duplicateResolution !== 'merge_existing') {
          skippedDuplicateCount += 1;
          await this.repo.updateStagingRecord(scope, {
            ...record,
            status: 'skipped_duplicate',
            updatedAt: new Date().toISOString()
          });
        } else {
          importedCount += 1;
          await this.repo.updateStagingRecord(scope, {
            ...record,
            status: 'imported',
            historicalLifecycleStatus: result.persistedLifecycleStatus,
            isHistoricalRecord: result.historicalPreserved,
            updatedAt: new Date().toISOString()
          });
        }
      } catch (err) {
        failureDetails.push({
          stagingRecordId: record.id,
          sourceReferenceKey: record.sourceReferenceKey,
          reason: err instanceof Error ? err.message : 'Domain import adapter failed.'
        });
      }
    }

    const failedCount = failureDetails.length;
    const finalStatus: LegacyMigrationBatchRecord['status'] =
      failedCount === 0
        ? 'completed'
        : importedCount > 0 || skippedDuplicateCount > 0
          ? 'partially_completed'
          : 'failed';

    const completedAt = new Date().toISOString();
    const updatedBatch: LegacyMigrationBatchRecord = {
      ...batch,
      status: finalStatus,
      executedByUserId: actor.principal.userId,
      executedAt: completedAt,
      importedCount,
      skippedDuplicateCount,
      failedCount,
      rejectedCount,
      failureDetails,
      updatedAt: completedAt
    };
    await this.repo.updateBatch(scope, updatedBatch);

    const project = await this.repo.getProject(scope, input.projectId);
    if (project) {
      await this.repo.updateProject(scope, {
        ...project,
        status: finalStatus === 'completed' ? 'completed' : 'completed_with_exceptions',
        updatedAt: completedAt
      });
    }

    await this.audit(scope, actor, {
      projectId: input.projectId,
      action: 'batch.executed',
      entityType: 'batch',
      entityId: batch.id,
      details: {
        status: finalStatus,
        importedCount,
        skippedDuplicateCount,
        failedCount,
        rejectedCount
      }
    });

    const allLinksForBatch = (await this.repo.listRecordLinks(scope, input.projectId)).filter(
      l => l.batchId === batch.id
    );
    return {
      batch: updatedBatch,
      recordLinks: allLinksForBatch,
      replayedIdempotently: false
    };
  }

  async listBatches(
    actor: LegacyMigrationActorContext,
    projectId: string
  ): Promise<LegacyMigrationBatchRecord[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    return this.repo.listBatches(scope, projectId);
  }

  async listApprovals(
    actor: LegacyMigrationActorContext,
    projectId: string
  ): Promise<LegacyMigrationApprovalRecord[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    return this.repo.listApprovals(scope, projectId);
  }

  async listRecordLinks(
    actor: LegacyMigrationActorContext,
    projectId: string
  ): Promise<LegacyMigrationRecordLink[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    return this.repo.listRecordLinks(scope, projectId);
  }

  async listAuditLogs(
    actor: LegacyMigrationActorContext,
    projectId?: string
  ): Promise<LegacyMigrationAuditLogRecord[]> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationAuditRead);
    return this.repo.listAuditLogs(scope, projectId);
  }

  async getReconciliationReport(
    actor: LegacyMigrationActorContext,
    projectId: string
  ): Promise<LegacyMigrationReconciliationReport> {
    const scope = await this.assertSchoolLocalAccess(actor, PERMISSIONS.legacyMigrationRead);
    const project = await this.repo.getProject(scope, projectId);
    if (!project) {
      throw new LegacyMigrationError('NOT_FOUND', 'Legacy migration project not found.', 404);
    }

    const [docs, records, batches] = await Promise.all([
      this.repo.listDocuments(scope, projectId),
      this.repo.listStagingRecords(scope, projectId),
      this.repo.listBatches(scope, projectId)
    ]);

    const visibleDocs = docs.filter(d =>
      this.canReadConfidentiality(actor.principal, scope.schoolId, d.confidentiality)
    );
    const visibleRecords = records.filter(r =>
      this.canReadConfidentiality(actor.principal, scope.schoolId, r.confidentiality)
    );

    const domainBreakdown: LegacyMigrationReconciliationReport['domainBreakdown'] = {};
    for (const r of visibleRecords) {
      if (!domainBreakdown[r.domain]) {
        domainBreakdown[r.domain] = {
          extracted: 0,
          imported: 0,
          rejected: 0,
          unmatched: 0,
          manuallyReviewed: 0,
          targetFeature: r.targetFeature
        };
      }
      domainBreakdown[r.domain].extracted += 1;
      if (r.status === 'imported') domainBreakdown[r.domain].imported += 1;
      if (r.status === 'rejected' || r.validationStatus === 'rejected' || r.validationStatus === 'invalid') {
        domainBreakdown[r.domain].rejected += 1;
      }
      if (r.validationStatus === 'unmatched') domainBreakdown[r.domain].unmatched += 1;
      if (r.reviewedByUserId) domainBreakdown[r.domain].manuallyReviewed += 1;
    }

    return {
      projectId,
      schoolId: scope.schoolId,
      generatedAt: new Date().toISOString(),
      uploadedDocuments: visibleDocs.filter(d => d.scanStatus === 'clean').length,
      quarantinedDocuments: visibleDocs.filter(d => d.scanStatus !== 'clean').length,
      extractedRecords: visibleRecords.length,
      stagedRecords: visibleRecords.filter(r => r.status === 'staged' || r.status === 'validated').length,
      importedRecords: visibleRecords.filter(r => r.status === 'imported').length,
      rejectedRecords: visibleRecords.filter(
        r => r.status === 'rejected' || r.validationStatus === 'rejected' || r.validationStatus === 'invalid'
      ).length,
      unmatchedRecords: visibleRecords.filter(r => r.validationStatus === 'unmatched').length,
      manuallyReviewedRecords: visibleRecords.filter(r => Boolean(r.reviewedByUserId)).length,
      duplicateSkippedRecords: visibleRecords.filter(r => r.status === 'skipped_duplicate').length,
      historicalPreservedRecords: visibleRecords.filter(r => r.isHistoricalRecord).length,
      domainBreakdown,
      batchSummaries: batches.map(b => ({
        batchId: b.id,
        batchName: b.batchName,
        status: b.status,
        approvedByUserId: b.approvedByUserId,
        approvedAt: b.approvedAt,
        importedCount: b.importedCount,
        failedCount: b.failedCount
      }))
    };
  }

  private defaultConfidentialityForDomain(domain: LegacyMigrationDomain): LegacyDocumentConfidentiality {
    if (domain === 'staff_employee_records' || domain === 'staff_employment_history') {
      return 'hr_confidential';
    }
    if (
      domain === 'historical_fee_schedules' ||
      domain === 'student_financial_accounts' ||
      domain === 'outstanding_balances' ||
      domain === 'historical_invoices' ||
      domain === 'payments_receipts'
    ) {
      return 'financial_restricted';
    }
    if (
      domain === 'examination_records' ||
      domain === 'continuous_assessment' ||
      domain === 'academic_results' ||
      domain === 'broadsheets_report_cards' ||
      domain === 'academic_transcripts'
    ) {
      return 'academic_restricted';
    }
    return 'standard';
  }
}
