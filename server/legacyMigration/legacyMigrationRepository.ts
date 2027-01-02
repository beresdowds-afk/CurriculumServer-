import type {
  LegacyMigrationApprovalRecord,
  LegacyMigrationAuditLogRecord,
  LegacyMigrationBatchRecord,
  LegacyMigrationDocumentRecord,
  LegacyMigrationExtractionJobRecord,
  LegacyMigrationFieldMappingProfile,
  LegacyMigrationProjectRecord,
  LegacyMigrationRecordLink,
  LegacyMigrationSourceRecord,
  LegacyMigrationStagingRecord,
  SchoolLegacyMigrationSettings
} from '../../packages/shared-types/src/legacyDataMigration';
import { DEFAULT_SCHOOL_LEGACY_MIGRATION_SETTINGS } from '../../src/data/legacyDataMigrationFeatureTemplate';
import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';

export interface LegacyMigrationScope {
  readonly tenant: VerifiedTenantPrincipal;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
}

export interface LegacyMigrationRepository {
  getSettings(scope: LegacyMigrationScope): Promise<SchoolLegacyMigrationSettings>;
  saveSettings(
    scope: LegacyMigrationScope,
    settings: SchoolLegacyMigrationSettings,
    updatedByUserId: string
  ): Promise<SchoolLegacyMigrationSettings>;

  createProject(scope: LegacyMigrationScope, project: LegacyMigrationProjectRecord): Promise<LegacyMigrationProjectRecord>;
  getProject(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationProjectRecord | null>;
  listProjects(scope: LegacyMigrationScope): Promise<LegacyMigrationProjectRecord[]>;
  updateProject(scope: LegacyMigrationScope, project: LegacyMigrationProjectRecord): Promise<LegacyMigrationProjectRecord>;

  createSource(scope: LegacyMigrationScope, source: LegacyMigrationSourceRecord): Promise<LegacyMigrationSourceRecord>;
  listSources(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationSourceRecord[]>;

  createDocument(scope: LegacyMigrationScope, doc: LegacyMigrationDocumentRecord): Promise<LegacyMigrationDocumentRecord>;
  getDocument(scope: LegacyMigrationScope, documentId: string): Promise<LegacyMigrationDocumentRecord | null>;
  findDocumentByChecksum(
    scope: LegacyMigrationScope,
    sha256Checksum: string
  ): Promise<LegacyMigrationDocumentRecord | null>;
  listDocuments(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationDocumentRecord[]>;
  updateDocumentProcessingStatus(
    scope: LegacyMigrationScope,
    documentId: string,
    status: LegacyMigrationDocumentRecord['processingStatus']
  ): Promise<LegacyMigrationDocumentRecord | null>;

  createExtractionJob(
    scope: LegacyMigrationScope,
    job: LegacyMigrationExtractionJobRecord
  ): Promise<LegacyMigrationExtractionJobRecord>;
  updateExtractionJob(
    scope: LegacyMigrationScope,
    job: LegacyMigrationExtractionJobRecord
  ): Promise<LegacyMigrationExtractionJobRecord>;
  listExtractionJobs(
    scope: LegacyMigrationScope,
    projectId: string
  ): Promise<LegacyMigrationExtractionJobRecord[]>;

  saveStagingRecords(
    scope: LegacyMigrationScope,
    records: readonly LegacyMigrationStagingRecord[]
  ): Promise<LegacyMigrationStagingRecord[]>;
  listStagingRecords(
    scope: LegacyMigrationScope,
    projectId: string
  ): Promise<LegacyMigrationStagingRecord[]>;
  getStagingRecord(
    scope: LegacyMigrationScope,
    recordId: string
  ): Promise<LegacyMigrationStagingRecord | null>;
  updateStagingRecord(
    scope: LegacyMigrationScope,
    record: LegacyMigrationStagingRecord
  ): Promise<LegacyMigrationStagingRecord>;

  saveMappingProfile(
    scope: LegacyMigrationScope,
    profile: LegacyMigrationFieldMappingProfile
  ): Promise<LegacyMigrationFieldMappingProfile>;
  listMappingProfiles(scope: LegacyMigrationScope): Promise<LegacyMigrationFieldMappingProfile[]>;
  getMappingProfile(
    scope: LegacyMigrationScope,
    profileId: string
  ): Promise<LegacyMigrationFieldMappingProfile | null>;

  createBatch(scope: LegacyMigrationScope, batch: LegacyMigrationBatchRecord): Promise<LegacyMigrationBatchRecord>;
  getBatch(scope: LegacyMigrationScope, batchId: string): Promise<LegacyMigrationBatchRecord | null>;
  findBatchByIdempotencyKey(
    scope: LegacyMigrationScope,
    projectId: string,
    idempotencyKey: string
  ): Promise<LegacyMigrationBatchRecord | null>;
  listBatches(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationBatchRecord[]>;
  updateBatch(scope: LegacyMigrationScope, batch: LegacyMigrationBatchRecord): Promise<LegacyMigrationBatchRecord>;

  createApproval(
    scope: LegacyMigrationScope,
    approval: LegacyMigrationApprovalRecord
  ): Promise<LegacyMigrationApprovalRecord>;
  listApprovals(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationApprovalRecord[]>;

  createRecordLink(scope: LegacyMigrationScope, link: LegacyMigrationRecordLink): Promise<LegacyMigrationRecordLink>;
  listRecordLinks(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationRecordLink[]>;

  appendAuditLog(
    scope: LegacyMigrationScope,
    entry: LegacyMigrationAuditLogRecord
  ): Promise<LegacyMigrationAuditLogRecord>;
  listAuditLogs(
    scope: LegacyMigrationScope,
    projectId?: string
  ): Promise<LegacyMigrationAuditLogRecord[]>;
}

function sameScope(
  scope: LegacyMigrationScope,
  row: { tenantId: string; schoolId: string; applicationInstanceId: string }
): boolean {
  return (
    row.tenantId === scope.tenant.tenantId &&
    row.schoolId === scope.schoolId &&
    row.applicationInstanceId === scope.applicationInstanceId
  );
}

export class InMemoryLegacyMigrationRepository implements LegacyMigrationRepository {
  private readonly settings = new Map<string, SchoolLegacyMigrationSettings>();
  private readonly projects = new Map<string, LegacyMigrationProjectRecord>();
  private readonly sources = new Map<string, LegacyMigrationSourceRecord>();
  private readonly documents = new Map<string, LegacyMigrationDocumentRecord>();
  private readonly extractionJobs = new Map<string, LegacyMigrationExtractionJobRecord>();
  private readonly stagingRecords = new Map<string, LegacyMigrationStagingRecord>();
  private readonly mappingProfiles = new Map<string, LegacyMigrationFieldMappingProfile>();
  private readonly batches = new Map<string, LegacyMigrationBatchRecord>();
  private readonly approvals = new Map<string, LegacyMigrationApprovalRecord>();
  private readonly recordLinks = new Map<string, LegacyMigrationRecordLink>();
  private readonly auditLogs: LegacyMigrationAuditLogRecord[] = [];

  private settingsKey(scope: LegacyMigrationScope): string {
    return `${scope.tenant.tenantId}:${scope.schoolId}:${scope.applicationInstanceId}`;
  }

  async getSettings(scope: LegacyMigrationScope): Promise<SchoolLegacyMigrationSettings> {
    return this.settings.get(this.settingsKey(scope)) ?? { ...DEFAULT_SCHOOL_LEGACY_MIGRATION_SETTINGS };
  }

  async saveSettings(
    scope: LegacyMigrationScope,
    settings: SchoolLegacyMigrationSettings
  ): Promise<SchoolLegacyMigrationSettings> {
    this.settings.set(this.settingsKey(scope), settings);
    return settings;
  }

  async createProject(
    scope: LegacyMigrationScope,
    project: LegacyMigrationProjectRecord
  ): Promise<LegacyMigrationProjectRecord> {
    if (!sameScope(scope, project)) throw new Error('SCOPE_MISMATCH');
    this.projects.set(project.id, project);
    return project;
  }

  async getProject(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationProjectRecord | null> {
    const p = this.projects.get(projectId);
    return p && sameScope(scope, p) ? p : null;
  }

  async listProjects(scope: LegacyMigrationScope): Promise<LegacyMigrationProjectRecord[]> {
    return Array.from(this.projects.values())
      .filter(p => sameScope(scope, p))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updateProject(
    scope: LegacyMigrationScope,
    project: LegacyMigrationProjectRecord
  ): Promise<LegacyMigrationProjectRecord> {
    if (!sameScope(scope, project)) throw new Error('SCOPE_MISMATCH');
    this.projects.set(project.id, project);
    return project;
  }

  async createSource(
    scope: LegacyMigrationScope,
    source: LegacyMigrationSourceRecord
  ): Promise<LegacyMigrationSourceRecord> {
    if (!sameScope(scope, source)) throw new Error('SCOPE_MISMATCH');
    this.sources.set(source.id, source);
    return source;
  }

  async listSources(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationSourceRecord[]> {
    return Array.from(this.sources.values()).filter(s => sameScope(scope, s) && s.projectId === projectId);
  }

  async createDocument(
    scope: LegacyMigrationScope,
    doc: LegacyMigrationDocumentRecord
  ): Promise<LegacyMigrationDocumentRecord> {
    if (!sameScope(scope, doc)) throw new Error('SCOPE_MISMATCH');
    this.documents.set(doc.id, doc);
    return doc;
  }

  async getDocument(scope: LegacyMigrationScope, documentId: string): Promise<LegacyMigrationDocumentRecord | null> {
    const d = this.documents.get(documentId);
    return d && sameScope(scope, d) ? d : null;
  }

  async findDocumentByChecksum(
    scope: LegacyMigrationScope,
    sha256Checksum: string
  ): Promise<LegacyMigrationDocumentRecord | null> {
    return (
      Array.from(this.documents.values()).find(
        d => sameScope(scope, d) && d.sha256Checksum === sha256Checksum && d.scanStatus === 'clean'
      ) ?? null
    );
  }

  async listDocuments(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationDocumentRecord[]> {
    return Array.from(this.documents.values())
      .filter(d => sameScope(scope, d) && d.projectId === projectId)
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  }

  async updateDocumentProcessingStatus(
    scope: LegacyMigrationScope,
    documentId: string,
    status: LegacyMigrationDocumentRecord['processingStatus']
  ): Promise<LegacyMigrationDocumentRecord | null> {
    const existing = await this.getDocument(scope, documentId);
    if (!existing) return null;
    const updated: LegacyMigrationDocumentRecord = { ...existing, processingStatus: status };
    this.documents.set(documentId, updated);
    return updated;
  }

  async createExtractionJob(
    scope: LegacyMigrationScope,
    job: LegacyMigrationExtractionJobRecord
  ): Promise<LegacyMigrationExtractionJobRecord> {
    if (!sameScope(scope, job)) throw new Error('SCOPE_MISMATCH');
    this.extractionJobs.set(job.id, job);
    return job;
  }

  async updateExtractionJob(
    scope: LegacyMigrationScope,
    job: LegacyMigrationExtractionJobRecord
  ): Promise<LegacyMigrationExtractionJobRecord> {
    if (!sameScope(scope, job)) throw new Error('SCOPE_MISMATCH');
    this.extractionJobs.set(job.id, job);
    return job;
  }

  async listExtractionJobs(
    scope: LegacyMigrationScope,
    projectId: string
  ): Promise<LegacyMigrationExtractionJobRecord[]> {
    return Array.from(this.extractionJobs.values())
      .filter(j => sameScope(scope, j) && j.projectId === projectId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async saveStagingRecords(
    scope: LegacyMigrationScope,
    records: readonly LegacyMigrationStagingRecord[]
  ): Promise<LegacyMigrationStagingRecord[]> {
    for (const r of records) {
      if (!sameScope(scope, r)) throw new Error('SCOPE_MISMATCH');
      this.stagingRecords.set(r.id, r);
    }
    return [...records];
  }

  async listStagingRecords(
    scope: LegacyMigrationScope,
    projectId: string
  ): Promise<LegacyMigrationStagingRecord[]> {
    return Array.from(this.stagingRecords.values())
      .filter(r => sameScope(scope, r) && r.projectId === projectId)
      .sort((a, b) => a.sourceRowNumber - b.sourceRowNumber);
  }

  async getStagingRecord(
    scope: LegacyMigrationScope,
    recordId: string
  ): Promise<LegacyMigrationStagingRecord | null> {
    const r = this.stagingRecords.get(recordId);
    return r && sameScope(scope, r) ? r : null;
  }

  async updateStagingRecord(
    scope: LegacyMigrationScope,
    record: LegacyMigrationStagingRecord
  ): Promise<LegacyMigrationStagingRecord> {
    if (!sameScope(scope, record)) throw new Error('SCOPE_MISMATCH');
    this.stagingRecords.set(record.id, record);
    return record;
  }

  async saveMappingProfile(
    scope: LegacyMigrationScope,
    profile: LegacyMigrationFieldMappingProfile
  ): Promise<LegacyMigrationFieldMappingProfile> {
    if (!sameScope(scope, profile)) throw new Error('SCOPE_MISMATCH');
    if (profile.sharedAcrossSchools !== false) {
      throw new Error('MAPPING_PROFILES_MUST_NEVER_BE_SHARED_ACROSS_SCHOOLS');
    }
    this.mappingProfiles.set(profile.id, profile);
    return profile;
  }

  async listMappingProfiles(scope: LegacyMigrationScope): Promise<LegacyMigrationFieldMappingProfile[]> {
    return Array.from(this.mappingProfiles.values()).filter(p => sameScope(scope, p));
  }

  async getMappingProfile(
    scope: LegacyMigrationScope,
    profileId: string
  ): Promise<LegacyMigrationFieldMappingProfile | null> {
    const p = this.mappingProfiles.get(profileId);
    return p && sameScope(scope, p) ? p : null;
  }

  async createBatch(
    scope: LegacyMigrationScope,
    batch: LegacyMigrationBatchRecord
  ): Promise<LegacyMigrationBatchRecord> {
    if (!sameScope(scope, batch)) throw new Error('SCOPE_MISMATCH');
    this.batches.set(batch.id, batch);
    return batch;
  }

  async getBatch(scope: LegacyMigrationScope, batchId: string): Promise<LegacyMigrationBatchRecord | null> {
    const b = this.batches.get(batchId);
    return b && sameScope(scope, b) ? b : null;
  }

  async findBatchByIdempotencyKey(
    scope: LegacyMigrationScope,
    projectId: string,
    idempotencyKey: string
  ): Promise<LegacyMigrationBatchRecord | null> {
    return (
      Array.from(this.batches.values()).find(
        b => sameScope(scope, b) && b.projectId === projectId && b.idempotencyKey === idempotencyKey
      ) ?? null
    );
  }

  async listBatches(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationBatchRecord[]> {
    return Array.from(this.batches.values())
      .filter(b => sameScope(scope, b) && b.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updateBatch(
    scope: LegacyMigrationScope,
    batch: LegacyMigrationBatchRecord
  ): Promise<LegacyMigrationBatchRecord> {
    if (!sameScope(scope, batch)) throw new Error('SCOPE_MISMATCH');
    this.batches.set(batch.id, batch);
    return batch;
  }

  async createApproval(
    scope: LegacyMigrationScope,
    approval: LegacyMigrationApprovalRecord
  ): Promise<LegacyMigrationApprovalRecord> {
    if (!sameScope(scope, approval)) throw new Error('SCOPE_MISMATCH');
    this.approvals.set(approval.id, approval);
    return approval;
  }

  async listApprovals(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationApprovalRecord[]> {
    return Array.from(this.approvals.values()).filter(a => sameScope(scope, a) && a.projectId === projectId);
  }

  async createRecordLink(
    scope: LegacyMigrationScope,
    link: LegacyMigrationRecordLink
  ): Promise<LegacyMigrationRecordLink> {
    if (!sameScope(scope, link)) throw new Error('SCOPE_MISMATCH');
    this.recordLinks.set(link.id, link);
    return link;
  }

  async listRecordLinks(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationRecordLink[]> {
    return Array.from(this.recordLinks.values()).filter(l => sameScope(scope, l) && l.projectId === projectId);
  }

  async appendAuditLog(
    scope: LegacyMigrationScope,
    entry: LegacyMigrationAuditLogRecord
  ): Promise<LegacyMigrationAuditLogRecord> {
    if (!sameScope(scope, entry)) throw new Error('SCOPE_MISMATCH');
    this.auditLogs.push(entry);
    return entry;
  }

  async listAuditLogs(
    scope: LegacyMigrationScope,
    projectId?: string
  ): Promise<LegacyMigrationAuditLogRecord[]> {
    return this.auditLogs
      .filter(l => sameScope(scope, l) && (!projectId || l.projectId === projectId))
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  }
}

/**
 * PostgreSQL Repository operating exclusively inside `withTenantTransaction`
 * over Forced-RLS Migration 121 tables (`production.legacy_migration_*`).
 */
export class PostgresLegacyMigrationRepository implements LegacyMigrationRepository {
  constructor(private readonly pool: DatabasePool) {}

  async getSettings(scope: LegacyMigrationScope): Promise<SchoolLegacyMigrationSettings> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<{ settings: SchoolLegacyMigrationSettings }>(
        `SELECT settings
           FROM production.legacy_migration_school_settings
          WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
          LIMIT 1`,
        [scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows[0]?.settings ?? { ...DEFAULT_SCHOOL_LEGACY_MIGRATION_SETTINGS };
    });
  }

  async saveSettings(
    scope: LegacyMigrationScope,
    settings: SchoolLegacyMigrationSettings,
    updatedByUserId: string
  ): Promise<SchoolLegacyMigrationSettings> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_school_settings (
           tenant_id, school_id, application_instance_id, settings, updated_by_user_id, updated_at
         ) VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
         ON CONFLICT (tenant_id, school_id, application_instance_id)
         DO UPDATE SET settings = EXCLUDED.settings, updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = NOW()`,
        [scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId, JSON.stringify(settings), updatedByUserId]
      );
      return settings;
    });
  }

  async createProject(
    scope: LegacyMigrationScope,
    p: LegacyMigrationProjectRecord
  ): Promise<LegacyMigrationProjectRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_projects (
           id, tenant_id, school_id, application_instance_id, name, description, legacy_system_name,
           target_domains, status, retention_days, created_by_user_id, created_by_role, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14)`,
        [
          p.id, p.tenantId, p.schoolId, p.applicationInstanceId, p.name, p.description,
          p.legacySystemName, JSON.stringify(p.targetDomains), p.status, p.retentionDays,
          p.createdByUserId, p.createdByRole, p.createdAt, p.updatedAt
        ]
      );
      return p;
    });
  }

  private mapProjectRow(r: Record<string, unknown>): LegacyMigrationProjectRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      applicationInstanceId: String(r.application_instance_id),
      name: String(r.name),
      description: String(r.description || ''),
      legacySystemName: r.legacy_system_name ? String(r.legacy_system_name) : null,
      targetDomains: Array.isArray(r.target_domains) ? (r.target_domains as LegacyMigrationProjectRecord['targetDomains']) : [],
      status: String(r.status) as LegacyMigrationProjectRecord['status'],
      retentionDays: Number(r.retention_days),
      createdByUserId: String(r.created_by_user_id),
      createdByRole: String(r.created_by_role),
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async getProject(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationProjectRecord | null> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_projects
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows[0] ? this.mapProjectRow(res.rows[0]) : null;
    });
  }

  async listProjects(scope: LegacyMigrationScope): Promise<LegacyMigrationProjectRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_projects
          WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
          ORDER BY created_at DESC`,
        [scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => this.mapProjectRow(r));
    });
  }

  async updateProject(
    scope: LegacyMigrationScope,
    p: LegacyMigrationProjectRecord
  ): Promise<LegacyMigrationProjectRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `UPDATE production.legacy_migration_projects
            SET name = $5, description = $6, status = $7, updated_at = $8
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [p.id, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId, p.name, p.description, p.status, p.updatedAt]
      );
      return p;
    });
  }

  async createSource(
    scope: LegacyMigrationScope,
    s: LegacyMigrationSourceRecord
  ): Promise<LegacyMigrationSourceRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_sources (
           id, tenant_id, school_id, application_instance_id, project_id, source_name, source_type,
           domain, confidentiality, historical_period_label, notes, created_by_user_id, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          s.id, s.tenantId, s.schoolId, s.applicationInstanceId, s.projectId, s.sourceName,
          s.sourceType, s.domain, s.confidentiality, s.historicalPeriodLabel, s.notes,
          s.createdByUserId, s.createdAt
        ]
      );
      return s;
    });
  }

  async listSources(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationSourceRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_sources
          WHERE project_id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        applicationInstanceId: String(r.application_instance_id),
        projectId: String(r.project_id),
        sourceName: String(r.source_name),
        sourceType: String(r.source_type) as LegacyMigrationSourceRecord['sourceType'],
        domain: String(r.domain) as LegacyMigrationSourceRecord['domain'],
        confidentiality: String(r.confidentiality) as LegacyMigrationSourceRecord['confidentiality'],
        historicalPeriodLabel: r.historical_period_label ? String(r.historical_period_label) : null,
        notes: String(r.notes || ''),
        createdByUserId: String(r.created_by_user_id),
        createdAt: new Date(String(r.created_at)).toISOString()
      }));
    });
  }

  private mapDocumentRow(r: Record<string, unknown>): LegacyMigrationDocumentRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      applicationInstanceId: String(r.application_instance_id),
      projectId: String(r.project_id),
      sourceId: String(r.source_id),
      domain: String(r.domain) as LegacyMigrationDocumentRecord['domain'],
      confidentiality: String(r.confidentiality) as LegacyMigrationDocumentRecord['confidentiality'],
      originalFileName: String(r.original_file_name),
      sanitizedFileName: String(r.sanitized_file_name),
      fileFormat: String(r.file_format) as LegacyMigrationDocumentRecord['fileFormat'],
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes),
      sha256Checksum: String(r.sha256_checksum),
      duplicateOfDocumentId: r.duplicate_of_document_id ? String(r.duplicate_of_document_id) : null,
      storageKey: String(r.storage_key),
      immutableEvidence: true,
      scanStatus: String(r.scan_status) as LegacyMigrationDocumentRecord['scanStatus'],
      scanEngine: String(r.scan_engine),
      scanFindings: Array.isArray(r.scan_findings) ? (r.scan_findings as string[]) : [],
      processingStatus: String(r.processing_status) as LegacyMigrationDocumentRecord['processingStatus'],
      retentionExpiresAt: new Date(String(r.retention_expires_at)).toISOString(),
      uploadedByUserId: String(r.uploaded_by_user_id),
      uploadedByRole: String(r.uploaded_by_role),
      uploadedAt: new Date(String(r.uploaded_at)).toISOString()
    };
  }

  async createDocument(
    scope: LegacyMigrationScope,
    d: LegacyMigrationDocumentRecord
  ): Promise<LegacyMigrationDocumentRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_documents (
           id, tenant_id, school_id, application_instance_id, project_id, source_id, domain, confidentiality,
           original_file_name, sanitized_file_name, file_format, mime_type, size_bytes, sha256_checksum,
           duplicate_of_document_id, storage_key, immutable_evidence, scan_status, scan_engine, scan_findings,
           processing_status, retention_expires_at, uploaded_by_user_id, uploaded_by_role, uploaded_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,TRUE,$17,$18,$19::jsonb,$20,$21,$22,$23,$24)`,
        [
          d.id, d.tenantId, d.schoolId, d.applicationInstanceId, d.projectId, d.sourceId, d.domain, d.confidentiality,
          d.originalFileName, d.sanitizedFileName, d.fileFormat, d.mimeType, d.sizeBytes, d.sha256Checksum,
          d.duplicateOfDocumentId, d.storageKey, d.scanStatus, d.scanEngine, JSON.stringify(d.scanFindings),
          d.processingStatus, d.retentionExpiresAt, d.uploadedByUserId, d.uploadedByRole, d.uploadedAt
        ]
      );
      return d;
    });
  }

  async getDocument(scope: LegacyMigrationScope, documentId: string): Promise<LegacyMigrationDocumentRecord | null> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_documents
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [documentId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows[0] ? this.mapDocumentRow(res.rows[0]) : null;
    });
  }

  async findDocumentByChecksum(
    scope: LegacyMigrationScope,
    sha256Checksum: string
  ): Promise<LegacyMigrationDocumentRecord | null> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_documents
          WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
            AND sha256_checksum = $4 AND scan_status = 'clean'
          ORDER BY uploaded_at ASC LIMIT 1`,
        [scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId, sha256Checksum]
      );
      return res.rows[0] ? this.mapDocumentRow(res.rows[0]) : null;
    });
  }

  async listDocuments(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationDocumentRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_documents
          WHERE project_id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4
          ORDER BY uploaded_at DESC`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => this.mapDocumentRow(r));
    });
  }

  async updateDocumentProcessingStatus(
    scope: LegacyMigrationScope,
    documentId: string,
    status: LegacyMigrationDocumentRecord['processingStatus']
  ): Promise<LegacyMigrationDocumentRecord | null> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE production.legacy_migration_documents
            SET processing_status = $5
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4
          RETURNING *`,
        [documentId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId, status]
      );
      return res.rows[0] ? this.mapDocumentRow(res.rows[0]) : null;
    });
  }

  async createExtractionJob(
    scope: LegacyMigrationScope,
    j: LegacyMigrationExtractionJobRecord
  ): Promise<LegacyMigrationExtractionJobRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_extraction_jobs (
           id, tenant_id, school_id, application_instance_id, project_id, document_id, domain,
           extraction_mode, provider_identity, model_identity, extraction_version, status,
           attempt_count, max_attempts, extracted_record_count, low_confidence_record_count,
           warnings, error_message, initiated_by_user_id, started_at, completed_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$21)`,
        [
          j.id, j.tenantId, j.schoolId, j.applicationInstanceId, j.projectId, j.documentId, j.domain,
          j.extractionMode, j.providerIdentity, j.modelIdentity, j.extractionVersion, j.status,
          j.attemptCount, j.maxAttempts, j.extractedRecordCount, j.lowConfidenceRecordCount,
          JSON.stringify(j.warnings), j.errorMessage, j.initiatedByUserId, j.startedAt, j.completedAt
        ]
      );
      return j;
    });
  }

  async updateExtractionJob(
    scope: LegacyMigrationScope,
    j: LegacyMigrationExtractionJobRecord
  ): Promise<LegacyMigrationExtractionJobRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `UPDATE production.legacy_migration_extraction_jobs
            SET status = $5, attempt_count = $6, extracted_record_count = $7,
                low_confidence_record_count = $8, warnings = $9::jsonb, error_message = $10, completed_at = $11
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [
          j.id, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId,
          j.status, j.attemptCount, j.extractedRecordCount, j.lowConfidenceRecordCount,
          JSON.stringify(j.warnings), j.errorMessage, j.completedAt
        ]
      );
      return j;
    });
  }

  async listExtractionJobs(
    scope: LegacyMigrationScope,
    projectId: string
  ): Promise<LegacyMigrationExtractionJobRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_extraction_jobs
          WHERE project_id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4
          ORDER BY started_at DESC`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        applicationInstanceId: String(r.application_instance_id),
        projectId: String(r.project_id),
        documentId: String(r.document_id),
        domain: String(r.domain) as LegacyMigrationExtractionJobRecord['domain'],
        extractionMode: String(r.extraction_mode) as LegacyMigrationExtractionJobRecord['extractionMode'],
        providerIdentity: String(r.provider_identity),
        modelIdentity: r.model_identity ? String(r.model_identity) : null,
        extractionVersion: String(r.extraction_version),
        status: String(r.status) as LegacyMigrationExtractionJobRecord['status'],
        attemptCount: Number(r.attempt_count),
        maxAttempts: Number(r.max_attempts),
        extractedRecordCount: Number(r.extracted_record_count),
        lowConfidenceRecordCount: Number(r.low_confidence_record_count),
        warnings: Array.isArray(r.warnings) ? (r.warnings as string[]) : [],
        errorMessage: r.error_message ? String(r.error_message) : null,
        initiatedByUserId: String(r.initiated_by_user_id),
        startedAt: new Date(String(r.started_at)).toISOString(),
        completedAt: r.completed_at ? new Date(String(r.completed_at)).toISOString() : null
      }));
    });
  }

  private mapStagingRow(r: Record<string, unknown>): LegacyMigrationStagingRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      applicationInstanceId: String(r.application_instance_id),
      projectId: String(r.project_id),
      documentId: String(r.document_id),
      extractionJobId: String(r.extraction_job_id),
      domain: String(r.domain) as LegacyMigrationStagingRecord['domain'],
      targetFeature: String(r.target_feature) as LegacyMigrationStagingRecord['targetFeature'],
      confidentiality: String(r.confidentiality) as LegacyMigrationStagingRecord['confidentiality'],
      sourceRowNumber: Number(r.source_row_number),
      sourcePageNumber: Number(r.source_page_number),
      sourceReferenceKey: String(r.source_reference_key),
      rawExtractedFields: (r.raw_extracted_fields as Record<string, unknown>) || {},
      mappedFields: (r.mapped_fields as Record<string, unknown>) || {},
      fieldProvenance: Array.isArray(r.field_provenance)
        ? (r.field_provenance as LegacyMigrationStagingRecord['fieldProvenance'])
        : [],
      averageConfidence: Number(r.average_confidence),
      historicalPeriodLabel: r.historical_period_label ? String(r.historical_period_label) : null,
      isHistoricalRecord: Boolean(r.is_historical_record),
      historicalLifecycleStatus: r.historical_lifecycle_status ? String(r.historical_lifecycle_status) : null,
      validationStatus: String(r.validation_status) as LegacyMigrationStagingRecord['validationStatus'],
      validationIssues: Array.isArray(r.validation_issues)
        ? (r.validation_issues as LegacyMigrationStagingRecord['validationIssues'])
        : [],
      duplicateCandidateId: r.duplicate_candidate_id ? String(r.duplicate_candidate_id) : null,
      duplicateResolution: r.duplicate_resolution
        ? (String(r.duplicate_resolution) as LegacyMigrationStagingRecord['duplicateResolution'])
        : null,
      status: String(r.status) as LegacyMigrationStagingRecord['status'],
      reviewedByUserId: r.reviewed_by_user_id ? String(r.reviewed_by_user_id) : null,
      reviewedAt: r.reviewed_at ? new Date(String(r.reviewed_at)).toISOString() : null,
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async saveStagingRecords(
    scope: LegacyMigrationScope,
    records: readonly LegacyMigrationStagingRecord[]
  ): Promise<LegacyMigrationStagingRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      for (const r of records) {
        await client.query(
          `INSERT INTO production.legacy_migration_staging_records (
             id, tenant_id, school_id, application_instance_id, project_id, document_id, extraction_job_id,
             domain, target_feature, confidentiality, source_row_number, source_page_number, source_reference_key,
             raw_extracted_fields, mapped_fields, field_provenance, average_confidence, historical_period_label,
             is_historical_record, historical_lifecycle_status, validation_status, validation_issues,
             duplicate_candidate_id, duplicate_resolution, status, reviewed_by_user_id, reviewed_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18,$19,$20,$21,$22::jsonb,$23,$24,$25,$26,$27,$28)`,
          [
            r.id, r.tenantId, r.schoolId, r.applicationInstanceId, r.projectId, r.documentId, r.extractionJobId,
            r.domain, r.targetFeature, r.confidentiality, r.sourceRowNumber, r.sourcePageNumber, r.sourceReferenceKey,
            JSON.stringify(r.rawExtractedFields), JSON.stringify(r.mappedFields), JSON.stringify(r.fieldProvenance),
            r.averageConfidence, r.historicalPeriodLabel, r.isHistoricalRecord, r.historicalLifecycleStatus,
            r.validationStatus, JSON.stringify(r.validationIssues), r.duplicateCandidateId, r.duplicateResolution,
            r.status, r.reviewedByUserId, r.reviewedAt, r.updatedAt
          ]
        );
      }
      return [...records];
    });
  }

  async listStagingRecords(
    scope: LegacyMigrationScope,
    projectId: string
  ): Promise<LegacyMigrationStagingRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_staging_records
          WHERE project_id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4
          ORDER BY source_row_number ASC`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => this.mapStagingRow(r));
    });
  }

  async getStagingRecord(
    scope: LegacyMigrationScope,
    recordId: string
  ): Promise<LegacyMigrationStagingRecord | null> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_staging_records
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [recordId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows[0] ? this.mapStagingRow(res.rows[0]) : null;
    });
  }

  async updateStagingRecord(
    scope: LegacyMigrationScope,
    r: LegacyMigrationStagingRecord
  ): Promise<LegacyMigrationStagingRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `UPDATE production.legacy_migration_staging_records
            SET mapped_fields = $5::jsonb, is_historical_record = $6, historical_lifecycle_status = $7,
                validation_status = $8, validation_issues = $9::jsonb, duplicate_candidate_id = $10,
                duplicate_resolution = $11, status = $12, reviewed_by_user_id = $13, reviewed_at = $14, updated_at = $15
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [
          r.id, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId,
          JSON.stringify(r.mappedFields), r.isHistoricalRecord, r.historicalLifecycleStatus,
          r.validationStatus, JSON.stringify(r.validationIssues), r.duplicateCandidateId,
          r.duplicateResolution, r.status, r.reviewedByUserId, r.reviewedAt, r.updatedAt
        ]
      );
      return r;
    });
  }

  async saveMappingProfile(
    scope: LegacyMigrationScope,
    p: LegacyMigrationFieldMappingProfile
  ): Promise<LegacyMigrationFieldMappingProfile> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_field_mappings (
           id, tenant_id, school_id, application_instance_id, project_id, profile_name, domain,
           rules, reusable_at_school_level, shared_across_schools, created_by_user_id, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,FALSE,$10,$11,$12)
         ON CONFLICT (id) DO UPDATE SET rules = EXCLUDED.rules, updated_at = EXCLUDED.updated_at`,
        [
          p.id, p.tenantId, p.schoolId, p.applicationInstanceId, p.projectId, p.profileName,
          p.domain, JSON.stringify(p.rules), p.reusableAtSchoolLevel, p.createdByUserId, p.createdAt, p.updatedAt
        ]
      );
      return p;
    });
  }

  async listMappingProfiles(scope: LegacyMigrationScope): Promise<LegacyMigrationFieldMappingProfile[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_field_mappings
          WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
          ORDER BY updated_at DESC`,
        [scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        applicationInstanceId: String(r.application_instance_id),
        projectId: r.project_id ? String(r.project_id) : null,
        profileName: String(r.profile_name),
        domain: String(r.domain) as LegacyMigrationFieldMappingProfile['domain'],
        rules: Array.isArray(r.rules) ? (r.rules as LegacyMigrationFieldMappingProfile['rules']) : [],
        reusableAtSchoolLevel: Boolean(r.reusable_at_school_level),
        sharedAcrossSchools: false as const,
        createdByUserId: String(r.created_by_user_id),
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString()
      }));
    });
  }

  async getMappingProfile(
    scope: LegacyMigrationScope,
    profileId: string
  ): Promise<LegacyMigrationFieldMappingProfile | null> {
    const all = await this.listMappingProfiles(scope);
    return all.find(p => p.id === profileId) ?? null;
  }

  private mapBatchRow(r: Record<string, unknown>): LegacyMigrationBatchRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      applicationInstanceId: String(r.application_instance_id),
      projectId: String(r.project_id),
      batchName: String(r.batch_name),
      domains: Array.isArray(r.domains) ? (r.domains as LegacyMigrationBatchRecord['domains']) : [],
      stagingRecordIds: Array.isArray(r.staging_record_ids) ? (r.staging_record_ids as string[]) : [],
      idempotencyKey: String(r.idempotency_key),
      status: String(r.status) as LegacyMigrationBatchRecord['status'],
      dryRunSummary: (r.dry_run_summary as LegacyMigrationBatchRecord['dryRunSummary']) ?? null,
      submittedByUserId: r.submitted_by_user_id ? String(r.submitted_by_user_id) : null,
      submittedAt: r.submitted_at ? new Date(String(r.submitted_at)).toISOString() : null,
      approvedByUserId: r.approved_by_user_id ? String(r.approved_by_user_id) : null,
      approvedByRole: r.approved_by_role ? String(r.approved_by_role) : null,
      approvedAt: r.approved_at ? new Date(String(r.approved_at)).toISOString() : null,
      approvalDecisionNotes: r.approval_decision_notes ? String(r.approval_decision_notes) : null,
      executedByUserId: r.executed_by_user_id ? String(r.executed_by_user_id) : null,
      executedAt: r.executed_at ? new Date(String(r.executed_at)).toISOString() : null,
      importedCount: Number(r.imported_count),
      skippedDuplicateCount: Number(r.skipped_duplicate_count),
      failedCount: Number(r.failed_count),
      rejectedCount: Number(r.rejected_count),
      failureDetails: Array.isArray(r.failure_details)
        ? (r.failure_details as LegacyMigrationBatchRecord['failureDetails'])
        : [],
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async createBatch(
    scope: LegacyMigrationScope,
    b: LegacyMigrationBatchRecord
  ): Promise<LegacyMigrationBatchRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_batches (
           id, tenant_id, school_id, application_instance_id, project_id, batch_name, domains,
           staging_record_ids, idempotency_key, status, dry_run_summary, submitted_by_user_id, submitted_at,
           approved_by_user_id, approved_by_role, approved_at, approval_decision_notes,
           executed_by_user_id, executed_at, imported_count, skipped_duplicate_count, failed_count,
           rejected_count, failure_details, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb,$25,$26)`,
        [
          b.id, b.tenantId, b.schoolId, b.applicationInstanceId, b.projectId, b.batchName,
          JSON.stringify(b.domains), JSON.stringify(b.stagingRecordIds), b.idempotencyKey, b.status,
          b.dryRunSummary ? JSON.stringify(b.dryRunSummary) : null, b.submittedByUserId, b.submittedAt,
          b.approvedByUserId, b.approvedByRole, b.approvedAt, b.approvalDecisionNotes,
          b.executedByUserId, b.executedAt, b.importedCount, b.skippedDuplicateCount, b.failedCount,
          b.rejectedCount, JSON.stringify(b.failureDetails), b.createdAt, b.updatedAt
        ]
      );
      return b;
    });
  }

  async getBatch(scope: LegacyMigrationScope, batchId: string): Promise<LegacyMigrationBatchRecord | null> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_batches
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [batchId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows[0] ? this.mapBatchRow(res.rows[0]) : null;
    });
  }

  async findBatchByIdempotencyKey(
    scope: LegacyMigrationScope,
    projectId: string,
    idempotencyKey: string
  ): Promise<LegacyMigrationBatchRecord | null> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_batches
          WHERE project_id = $1 AND tenant_id = $2 AND school_id = $3
            AND application_instance_id = $4 AND idempotency_key = $5
          LIMIT 1`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId, idempotencyKey]
      );
      return res.rows[0] ? this.mapBatchRow(res.rows[0]) : null;
    });
  }

  async listBatches(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationBatchRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_batches
          WHERE project_id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4
          ORDER BY created_at DESC`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => this.mapBatchRow(r));
    });
  }

  async updateBatch(
    scope: LegacyMigrationScope,
    b: LegacyMigrationBatchRecord
  ): Promise<LegacyMigrationBatchRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `UPDATE production.legacy_migration_batches
            SET status = $5, dry_run_summary = $6::jsonb, submitted_by_user_id = $7, submitted_at = $8,
                approved_by_user_id = $9, approved_by_role = $10, approved_at = $11, approval_decision_notes = $12,
                executed_by_user_id = $13, executed_at = $14, imported_count = $15, skipped_duplicate_count = $16,
                failed_count = $17, rejected_count = $18, failure_details = $19::jsonb, updated_at = $20
          WHERE id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4`,
        [
          b.id, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId,
          b.status, b.dryRunSummary ? JSON.stringify(b.dryRunSummary) : null,
          b.submittedByUserId, b.submittedAt, b.approvedByUserId, b.approvedByRole, b.approvedAt,
          b.approvalDecisionNotes, b.executedByUserId, b.executedAt, b.importedCount,
          b.skippedDuplicateCount, b.failedCount, b.rejectedCount, JSON.stringify(b.failureDetails), b.updatedAt
        ]
      );
      return b;
    });
  }

  async createApproval(
    scope: LegacyMigrationScope,
    a: LegacyMigrationApprovalRecord
  ): Promise<LegacyMigrationApprovalRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_approvals (
           id, tenant_id, school_id, application_instance_id, project_id, batch_id,
           decision, actor_user_id, actor_role, notes, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          a.id, a.tenantId, a.schoolId, a.applicationInstanceId, a.projectId, a.batchId,
          a.decision, a.actorUserId, a.actorRole, a.notes, a.createdAt
        ]
      );
      return a;
    });
  }

  async listApprovals(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationApprovalRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_approvals
          WHERE project_id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4
          ORDER BY created_at DESC`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        applicationInstanceId: String(r.application_instance_id),
        projectId: String(r.project_id),
        batchId: String(r.batch_id),
        decision: String(r.decision) as LegacyMigrationApprovalRecord['decision'],
        actorUserId: String(r.actor_user_id),
        actorRole: String(r.actor_role),
        notes: String(r.notes || ''),
        createdAt: new Date(String(r.created_at)).toISOString()
      }));
    });
  }

  async createRecordLink(
    scope: LegacyMigrationScope,
    l: LegacyMigrationRecordLink
  ): Promise<LegacyMigrationRecordLink> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_record_links (
           id, tenant_id, school_id, application_instance_id, project_id, batch_id, document_id,
           staging_record_id, domain, target_feature, target_table, destination_record_id,
           source_reference_key, idempotency_key, historical_preserved, imported_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (tenant_id, school_id, idempotency_key) DO NOTHING`,
        [
          l.id, l.tenantId, l.schoolId, l.applicationInstanceId, l.projectId, l.batchId, l.documentId,
          l.stagingRecordId, l.domain, l.targetFeature, l.targetTable, l.destinationRecordId,
          l.sourceReferenceKey, l.idempotencyKey, l.historicalPreserved, l.importedAt
        ]
      );
      return l;
    });
  }

  async listRecordLinks(scope: LegacyMigrationScope, projectId: string): Promise<LegacyMigrationRecordLink[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.legacy_migration_record_links
          WHERE project_id = $1 AND tenant_id = $2 AND school_id = $3 AND application_instance_id = $4
          ORDER BY imported_at DESC`,
        [projectId, scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
      );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        applicationInstanceId: String(r.application_instance_id),
        projectId: String(r.project_id),
        batchId: String(r.batch_id),
        documentId: String(r.document_id),
        stagingRecordId: String(r.staging_record_id),
        domain: String(r.domain) as LegacyMigrationRecordLink['domain'],
        targetFeature: String(r.target_feature) as LegacyMigrationRecordLink['targetFeature'],
        targetTable: String(r.target_table),
        destinationRecordId: String(r.destination_record_id),
        sourceReferenceKey: String(r.source_reference_key),
        idempotencyKey: String(r.idempotency_key),
        historicalPreserved: Boolean(r.historical_preserved),
        importedAt: new Date(String(r.imported_at)).toISOString()
      }));
    });
  }

  async appendAuditLog(
    scope: LegacyMigrationScope,
    e: LegacyMigrationAuditLogRecord
  ): Promise<LegacyMigrationAuditLogRecord> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      await client.query(
        `INSERT INTO production.legacy_migration_audit_logs (
           id, tenant_id, school_id, application_instance_id, project_id,
           actor_user_id, actor_role, action, entity_type, entity_id, details, occurred_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)`,
        [
          e.id, e.tenantId, e.schoolId, e.applicationInstanceId, e.projectId,
          e.actorUserId, e.actorRole, e.action, e.entityType, e.entityId,
          JSON.stringify(e.details), e.occurredAt
        ]
      );
      return e;
    });
  }

  async listAuditLogs(
    scope: LegacyMigrationScope,
    projectId?: string
  ): Promise<LegacyMigrationAuditLogRecord[]> {
    return withTenantTransaction(this.pool, scope.tenant, async client => {
      const res = projectId
        ? await client.query<Record<string, unknown>>(
            `SELECT * FROM production.legacy_migration_audit_logs
              WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND project_id = $4
              ORDER BY occurred_at DESC`,
            [scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId, projectId]
          )
        : await client.query<Record<string, unknown>>(
            `SELECT * FROM production.legacy_migration_audit_logs
              WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
              ORDER BY occurred_at DESC`,
            [scope.tenant.tenantId, scope.schoolId, scope.applicationInstanceId]
          );
      return res.rows.map(r => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        applicationInstanceId: String(r.application_instance_id),
        projectId: r.project_id ? String(r.project_id) : null,
        actorUserId: String(r.actor_user_id),
        actorRole: String(r.actor_role),
        action: String(r.action),
        entityType: String(r.entity_type),
        entityId: String(r.entity_id),
        details: (r.details as Record<string, unknown>) || {},
        occurredAt: new Date(String(r.occurred_at)).toISOString()
      }));
    });
  }
}
