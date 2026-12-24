import crypto from 'node:crypto';
import type {
  CreateSchoolOwnedTextbookRequest,
  SchoolOwnedTextbookChapterDto,
  SchoolOwnedTextbookDto,
  SchoolOwnedTextbookVersionDto,
  SchoolTextbookApprovalStatus,
  UpdateSchoolOwnedTextbookRequest
} from '../../packages/shared-types/src/questionBankProvisioning';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { ALLOWED_STORAGE_MIME_TYPES, CentralStorageService } from '../storage/centralStorageService';
import {
  educationLevelForClass,
  normalizeClassGrade
} from '../curriculum/acquisition/curriculumAcquisitionTypes';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;

const VALID_MATERIAL_KINDS = new Set([
  'textbook',
  'teaching_notes',
  'subject_material',
  'workbook',
  'past_paper_pack'
]);

const VALID_APPROVAL_STATUSES: readonly SchoolTextbookApprovalStatus[] = [
  'draft',
  'pending_review',
  'approved',
  'rejected',
  'archived'
];

export class SchoolTextbookRepositoryError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_ERROR'
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'STORAGE_QUOTA_EXCEEDED'
      | 'STORAGE_ENTITLEMENT_REQUIRED'
      | 'CONFLICT',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'SchoolTextbookRepositoryError';
  }
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
}

function sanitizeChapters(raw: unknown): SchoolOwnedTextbookChapterDto[] {
  if (!Array.isArray(raw)) return [];
  const chapters: SchoolOwnedTextbookChapterDto[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i] as Record<string, unknown> | null;
    if (!item || typeof item !== 'object') continue;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 200) : '';
    if (!title) continue;
    const chapterNumber = Number.isInteger(Number(item.chapterNumber)) && Number(item.chapterNumber) >= 1
      ? Number(item.chapterNumber)
      : i + 1;
    const topics = Array.isArray(item.topics)
      ? item.topics.map(t => String(t).trim().slice(0, 160)).filter(Boolean)
      : [];
    const pageStart = Number.isInteger(Number(item.pageStart)) && Number(item.pageStart) >= 1 ? Number(item.pageStart) : undefined;
    const pageEnd = Number.isInteger(Number(item.pageEnd)) && Number(item.pageEnd) >= 1 ? Number(item.pageEnd) : undefined;
    chapters.push({
      chapterNumber,
      title,
      ...(topics.length > 0 ? { topics } : {}),
      ...(pageStart !== undefined ? { pageStart } : {}),
      ...(pageEnd !== undefined ? { pageEnd } : {})
    });
  }
  return chapters;
}

function mapTextbook(row: Record<string, unknown>): SchoolOwnedTextbookDto {
  const classGradeName = String(row.class_grade_name);
  const normalizedGrade = normalizeClassGrade(classGradeName);
  const defaultVersionId =
    normalizedGrade && educationLevelForClass(normalizedGrade) === 'sss'
      ? 'NERDC-SSEC-2024'
      : 'NERDC-9YEAR-BASIC-2024';
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    title: String(row.title),
    authorOrPublisher: String(row.author_or_publisher),
    subjectReferenceId: String(row.subject_reference_id),
    classGradeName,
    curriculumVersionId: row.curriculum_version_id ? String(row.curriculum_version_id) : defaultVersionId,
    edition: row.edition ? String(row.edition) : null,
    publicationYear: row.publication_year !== null && row.publication_year !== undefined ? Number(row.publication_year) : null,
    materialKind: (row.material_kind ? String(row.material_kind) : 'textbook') as SchoolOwnedTextbookDto['materialKind'],
    chapterStructure: Array.isArray(row.chapter_structure) ? (row.chapter_structure as SchoolOwnedTextbookDto['chapterStructure']) : [],
    storageObjectId: row.storage_object_id ? String(row.storage_object_id) : null,
    fileName: row.file_name ? String(row.file_name) : null,
    mimeType: row.mime_type ? String(row.mime_type) : null,
    fileSizeBytes: row.file_size_bytes !== null && row.file_size_bytes !== undefined ? Number(row.file_size_bytes) : null,
    fileSha256: row.file_sha256 ? String(row.file_sha256) : null,
    uploadedBy: String(row.uploaded_by),
    approvalStatus: String(row.approval_status) as SchoolOwnedTextbookDto['approvalStatus'],
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    approvedAt: row.approved_at ? toIso(row.approved_at) : null,
    approvalNotes: row.approval_notes ? String(row.approval_notes) : null,
    currentVersion: Number(row.current_version ?? 1),
    metadata: (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapVersion(row: Record<string, unknown>): SchoolOwnedTextbookVersionDto {
  return {
    id: String(row.id),
    textbookId: String(row.textbook_id),
    versionNumber: Number(row.version_number ?? 1),
    title: String(row.title),
    edition: row.edition ? String(row.edition) : null,
    chapterStructure: Array.isArray(row.chapter_structure) ? (row.chapter_structure as SchoolOwnedTextbookVersionDto['chapterStructure']) : [],
    storageObjectId: row.storage_object_id ? String(row.storage_object_id) : null,
    fileName: row.file_name ? String(row.file_name) : null,
    fileSizeBytes: row.file_size_bytes !== null && row.file_size_bytes !== undefined ? Number(row.file_size_bytes) : null,
    fileSha256: row.file_sha256 ? String(row.file_sha256) : null,
    changeSummary: String(row.change_summary),
    updatedBy: String(row.updated_by),
    createdAt: toIso(row.created_at)
  };
}

/**
 * School-Owned Textbook & Authorised Materials Repository.
 *
 * Strictly tenant- and application-instance-isolated inside PostgreSQL (`Forced RLS`).
 * Explicitly separate from Curriculum Server's centrally managed textbooks;
 * school uploads never cross tenant boundaries and never pollute central textbooks.
 */
export class SchoolTextbookRepository {
  private readonly centralStorage?: CentralStorageService;

  constructor(private readonly pool: DatabasePool, centralStorage?: CentralStorageService) {
    this.centralStorage = centralStorage;
  }

  private assertScope(tenant: VerifiedTenantPrincipal, applicationInstanceId: string) {
    if (!tenant?.tenantId || !UUID_RE.test(tenant.tenantId)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'Valid tenant UUID is required.', 400);
    }
    if (!applicationInstanceId || !UUID_RE.test(applicationInstanceId)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'Valid applicationInstanceId UUID is required.', 400);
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
      throw new SchoolTextbookRepositoryError(
        'FORBIDDEN',
        `Application instance ${applicationInstanceId} does not belong to tenant ${tenant.tenantId}.`,
        403
      );
    }
  }

  private async enforceManagedStorageQuotaIfApplicable(
    client: DatabaseClient,
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    incomingFileSizeBytes: number | null
  ) {
    if (!incomingFileSizeBytes || incomingFileSizeBytes <= 0) return;

    const cfgRes = await client.query<{
      storage_arrangement: string;
      managed_storage_entitlement: Record<string, unknown>;
      storage_cost_approved_at: string | null;
    }>(
      `SELECT storage_arrangement, managed_storage_entitlement, storage_cost_approved_at
       FROM production.instance_qb_provisioning_configs
       WHERE tenant_id = $1 AND application_instance_id = $2`,
      [tenant.tenantId, applicationInstanceId]
    );

    const cfg = cfgRes.rows[0];
    if (!cfg) return;

    if (cfg.storage_arrangement === 'none') {
      throw new SchoolTextbookRepositoryError(
        'STORAGE_ENTITLEMENT_REQUIRED',
        'Uploading textbook file binaries requires either approved Additional Managed Storage or a configured School-Owned External Backup reference.',
        403
      );
    }

    if (cfg.storage_arrangement === 'additional_managed_storage') {
      const ent = cfg.managed_storage_entitlement || {};
      if (!cfg.storage_cost_approved_at || ent.costAcknowledged !== true) {
        throw new SchoolTextbookRepositoryError(
          'STORAGE_ENTITLEMENT_REQUIRED',
          'Additional managed textbook storage has not received explicit proprietor cost and entitlement approval.',
          403
        );
      }
      const maxSingle = Number(ent.maxSingleFileBytes || 100 * 1024 * 1024);
      const quotaBytes = Number(ent.quotaBytes || 5 * 1024 * 1024 * 1024);
      if (incomingFileSizeBytes > maxSingle) {
        throw new SchoolTextbookRepositoryError(
          'STORAGE_QUOTA_EXCEEDED',
          `File size (${incomingFileSizeBytes} bytes) exceeds maximum single-file allowance (${maxSingle} bytes).`,
          413
        );
      }

      const usageRes = await client.query<{ used_bytes: string }>(
        `SELECT COALESCE(SUM(file_size_bytes), 0)::text AS used_bytes
         FROM production.instance_school_textbooks
         WHERE tenant_id = $1 AND application_instance_id = $2 AND approval_status <> 'archived'`,
        [tenant.tenantId, applicationInstanceId]
      );
      const usedBytes = Number(usageRes.rows[0]?.used_bytes || 0);
      if (usedBytes + incomingFileSizeBytes > quotaBytes) {
        throw new SchoolTextbookRepositoryError(
          'STORAGE_QUOTA_EXCEEDED',
          `School managed textbook storage quota exceeded (${usedBytes + incomingFileSizeBytes} > ${quotaBytes} bytes).`,
          413,
          { usedBytes, incomingFileSizeBytes, quotaBytes }
        );
      }

      // Also enforce central_storage_entitlements quota if provisioned in central storage
      if (this.centralStorage) {
        const summary = await this.centralStorage.getEntitlementSummary(tenant, applicationInstanceId).catch(() => null);
        const centralEnt = summary?.entitlement ?? null;
        if (centralEnt) {
          if (centralEnt.status !== 'active') {
            throw new SchoolTextbookRepositoryError(
              'STORAGE_ENTITLEMENT_REQUIRED',
              `Central storage entitlement is '${centralEnt.status}' and cannot accept textbook uploads.`,
              403
            );
          }
          if (centralEnt.usedBytes + incomingFileSizeBytes > centralEnt.quotaBytes) {
            throw new SchoolTextbookRepositoryError(
              'STORAGE_QUOTA_EXCEEDED',
              `Central storage quota exceeded (${centralEnt.usedBytes + incomingFileSizeBytes} > ${centralEnt.quotaBytes} bytes).`,
              413
            );
          }
        }
      }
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
       VALUES ($1, $2, $3, 'instance_school_textbook', $4::jsonb)`,
      [tenant.tenantId, actorUserId && UUID_RE.test(actorUserId) ? actorUserId : null, action, JSON.stringify(metadata)]
    );
  }

  async listTextbooks(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    filter?: {
      subjectReferenceId?: string;
      classGradeName?: string;
      approvalStatus?: string;
      includeArchived?: boolean;
    }
  ): Promise<SchoolOwnedTextbookDto[]> {
    this.assertScope(tenant, applicationInstanceId);
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const clauses = ['tenant_id = $1', 'application_instance_id = $2'];
      const params: unknown[] = [tenant.tenantId, applicationInstanceId];

      if (filter?.subjectReferenceId) {
        params.push(filter.subjectReferenceId.trim());
        clauses.push(`LOWER(subject_reference_id) = LOWER($${params.length})`);
      }
      if (filter?.classGradeName) {
        params.push(filter.classGradeName.trim());
        clauses.push(`LOWER(class_grade_name) = LOWER($${params.length})`);
      }
      if (filter?.approvalStatus) {
        params.push(filter.approvalStatus.trim());
        clauses.push(`approval_status = $${params.length}`);
      } else if (!filter?.includeArchived) {
        clauses.push(`approval_status <> 'archived'`);
      }

      const res = await client.query(
        `SELECT * FROM production.instance_school_textbooks
         WHERE ${clauses.join(' AND ')}
         ORDER BY updated_at DESC, created_at DESC`,
        params
      );
      return res.rows.map(mapTextbook);
    });
  }

  async getTextbookById(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    textbookId: string
  ): Promise<SchoolOwnedTextbookDto | null> {
    this.assertScope(tenant, applicationInstanceId);
    if (!UUID_RE.test(textbookId)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'Invalid textbookId UUID.', 400);
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT * FROM production.instance_school_textbooks
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3`,
        [tenant.tenantId, applicationInstanceId, textbookId]
      );
      return res.rows[0] ? mapTextbook(res.rows[0]) : null;
    });
  }

  async createTextbook(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    input: CreateSchoolOwnedTextbookRequest,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<SchoolOwnedTextbookDto> {
    this.assertScope(tenant, applicationInstanceId);
    if (
      actorPrincipal &&
      !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankTextbooksManage, 'application_instance', applicationInstanceId) &&
      !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)
    ) {
      throw new SchoolTextbookRepositoryError(
        'FORBIDDEN',
        'Missing question_bank.textbooks.manage permission for this school instance.',
        403
      );
    }

    const title = String(input.title || '').trim();
    const authorOrPublisher = String(input.authorOrPublisher || '').trim();
    const subjectReferenceId = String(input.subjectReferenceId || '').trim();
    const classGradeName = String(input.classGradeName || '').trim();
    if (title.length < 2 || title.length > 240) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'Textbook title must be between 2 and 240 characters.');
    }
    if (authorOrPublisher.length < 2 || authorOrPublisher.length > 200) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'Author or publisher is required (2-200 characters).');
    }
    if (!subjectReferenceId || !classGradeName) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'subjectReferenceId and classGradeName are required.');
    }

    const materialKind = input.materialKind || 'textbook';
    if (!VALID_MATERIAL_KINDS.has(materialKind)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', `Invalid materialKind '${materialKind}'.`);
    }
    if (input.publicationYear !== undefined && input.publicationYear !== null) {
      const yr = Number(input.publicationYear);
      if (!Number.isInteger(yr) || yr < 1950 || yr > 2100) {
        throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'publicationYear must be an integer between 1950 and 2100.');
      }
    }
    if (input.mimeType && !ALLOWED_STORAGE_MIME_TYPES.has(input.mimeType.trim().toLowerCase())) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', `Unsupported textbook MIME type '${input.mimeType}'.`);
    }
    if (input.fileSha256 && !SHA256_RE.test(input.fileSha256.trim().toLowerCase())) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'fileSha256 must be a valid 64-character hex SHA-256 digest.');
    }
    if (input.storageObjectId && !UUID_RE.test(input.storageObjectId)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'storageObjectId must be a valid UUID.');
    }
    const fileSizeBytes =
      input.fileSizeBytes !== undefined && input.fileSizeBytes !== null ? Number(input.fileSizeBytes) : null;
    if (fileSizeBytes !== null && (!Number.isFinite(fileSizeBytes) || fileSizeBytes < 0)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'fileSizeBytes must be a non-negative integer.');
    }

    const chapters = sanitizeChapters(input.chapterStructure);
    const uploadedBy = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_staff';
    const id = crypto.randomUUID();

    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      await this.enforceManagedStorageQuotaIfApplicable(client, tenant, applicationInstanceId, fileSizeBytes);

      const res = await client.query(
        `INSERT INTO production.instance_school_textbooks (
           id, tenant_id, application_instance_id, title, author_or_publisher,
           subject_reference_id, class_grade_name, curriculum_version_id,
           edition, publication_year, material_kind, chapter_structure,
           storage_object_id, file_name, mime_type, file_size_bytes, file_sha256,
           uploaded_by, approval_status, current_version, metadata
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,'pending_review',1,$19::jsonb)
         RETURNING *`,
        [
          id,
          tenant.tenantId,
          applicationInstanceId,
          title,
          authorOrPublisher,
          subjectReferenceId,
          classGradeName,
          (input.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024').trim(),
          input.edition ? input.edition.trim().slice(0, 80) : null,
          input.publicationYear ?? null,
          materialKind,
          JSON.stringify(chapters),
          input.storageObjectId || null,
          input.fileName ? input.fileName.trim().slice(0, 240) : null,
          input.mimeType ? input.mimeType.trim().toLowerCase() : null,
          fileSizeBytes,
          input.fileSha256 ? input.fileSha256.trim().toLowerCase() : null,
          uploadedBy,
          JSON.stringify(input.metadata && typeof input.metadata === 'object' ? input.metadata : {})
        ]
      );

      await client.query(
        `INSERT INTO production.instance_school_textbook_versions (
           tenant_id, application_instance_id, textbook_id, version_number,
           title, edition, chapter_structure, storage_object_id, file_name,
           file_size_bytes, file_sha256, change_summary, updated_by
         ) VALUES ($1,$2,$3,1,$4,$5,$6::jsonb,$7,$8,$9,$10,'Initial upload',$11)`,
        [
          tenant.tenantId,
          applicationInstanceId,
          id,
          title,
          input.edition ? input.edition.trim().slice(0, 80) : null,
          JSON.stringify(chapters),
          input.storageObjectId || null,
          input.fileName ? input.fileName.trim().slice(0, 240) : null,
          fileSizeBytes,
          input.fileSha256 ? input.fileSha256.trim().toLowerCase() : null,
          uploadedBy
        ]
      );

      const created = mapTextbook(res.rows[0]);
      await this.writeAudit(client, tenant, actorPrincipal, 'school_textbook_created', {
        applicationInstanceId,
        textbookId: created.id,
        title: created.title,
        subjectReferenceId: created.subjectReferenceId,
        classGradeName: created.classGradeName,
        materialKind: created.materialKind,
        fileSizeBytes: created.fileSizeBytes
      });
      return created;
    });
  }

  async updateTextbook(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    textbookId: string,
    input: UpdateSchoolOwnedTextbookRequest,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<SchoolOwnedTextbookDto> {
    this.assertScope(tenant, applicationInstanceId);
    if (!UUID_RE.test(textbookId)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'Invalid textbookId UUID.');
    }
    if (
      actorPrincipal &&
      !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankTextbooksManage, 'application_instance', applicationInstanceId) &&
      !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankManage, 'application_instance', applicationInstanceId)
    ) {
      throw new SchoolTextbookRepositoryError('FORBIDDEN', 'Missing question_bank.textbooks.manage permission.', 403);
    }
    const changeSummary = String(input.changeSummary || '').trim();
    if (changeSummary.length < 3) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'changeSummary (min 3 chars) is required when updating a textbook.');
    }
    if (input.mimeType && !ALLOWED_STORAGE_MIME_TYPES.has(input.mimeType.trim().toLowerCase())) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', `Unsupported textbook MIME type '${input.mimeType}'.`);
    }
    if (input.fileSha256 && !SHA256_RE.test(input.fileSha256.trim().toLowerCase())) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'fileSha256 must be a 64-character hex SHA-256 digest.');
    }
    const updatedBy = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_staff';

    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const existingRes = await client.query(
        `SELECT * FROM production.instance_school_textbooks
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         FOR UPDATE`,
        [tenant.tenantId, applicationInstanceId, textbookId]
      );
      if ((existingRes.rowCount ?? 0) === 0) {
        throw new SchoolTextbookRepositoryError('NOT_FOUND', `School textbook ${textbookId} not found.`, 404);
      }
      const existing = mapTextbook(existingRes.rows[0]);
      const nextSize = input.fileSizeBytes !== undefined ? Number(input.fileSizeBytes) : existing.fileSizeBytes;
      const sizeDelta = Math.max(0, Number(nextSize || 0) - Number(existing.fileSizeBytes || 0));
      if (sizeDelta > 0) {
        await this.enforceManagedStorageQuotaIfApplicable(client, tenant, applicationInstanceId, sizeDelta);
      }

      const nextTitle = input.title ? input.title.trim().slice(0, 240) : existing.title;
      const nextAuthor = input.authorOrPublisher ? input.authorOrPublisher.trim().slice(0, 200) : existing.authorOrPublisher;
      const nextEdition = input.edition !== undefined ? input.edition.trim().slice(0, 80) : existing.edition;
      const nextPubYear = input.publicationYear !== undefined ? input.publicationYear : existing.publicationYear;
      const nextChapters = input.chapterStructure !== undefined ? sanitizeChapters(input.chapterStructure) : existing.chapterStructure;
      const nextStorageObjId = input.storageObjectId !== undefined ? input.storageObjectId : existing.storageObjectId;
      const nextFileName = input.fileName !== undefined ? input.fileName.trim().slice(0, 240) : existing.fileName;
      const nextMimeType = input.mimeType !== undefined ? input.mimeType.trim().toLowerCase() : existing.mimeType;
      const nextSha = input.fileSha256 !== undefined ? input.fileSha256.trim().toLowerCase() : existing.fileSha256;
      const nextVersion = existing.currentVersion + 1;

      const updatedRes = await client.query(
        `UPDATE production.instance_school_textbooks
         SET title = $4,
             author_or_publisher = $5,
             edition = $6,
             publication_year = $7,
             chapter_structure = $8::jsonb,
             storage_object_id = $9,
             file_name = $10,
             mime_type = $11,
             file_size_bytes = $12,
             file_sha256 = $13,
             current_version = $14,
             approval_status = 'pending_review',
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          textbookId,
          nextTitle,
          nextAuthor,
          nextEdition,
          nextPubYear,
          JSON.stringify(nextChapters),
          nextStorageObjId,
          nextFileName,
          nextMimeType,
          nextSize,
          nextSha,
          nextVersion
        ]
      );

      await client.query(
        `INSERT INTO production.instance_school_textbook_versions (
           tenant_id, application_instance_id, textbook_id, version_number,
           title, edition, chapter_structure, storage_object_id, file_name,
           file_size_bytes, file_sha256, change_summary, updated_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13)`,
        [
          tenant.tenantId,
          applicationInstanceId,
          textbookId,
          nextVersion,
          nextTitle,
          nextEdition,
          JSON.stringify(nextChapters),
          nextStorageObjId,
          nextFileName,
          nextSize,
          nextSha,
          changeSummary.slice(0, 400),
          updatedBy
        ]
      );

      const updated = mapTextbook(updatedRes.rows[0]);
      await this.writeAudit(client, tenant, actorPrincipal, 'school_textbook_updated', {
        applicationInstanceId,
        textbookId: updated.id,
        versionNumber: nextVersion,
        changeSummary: changeSummary.slice(0, 200)
      });
      return updated;
    });
  }

  async reviewTextbook(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    textbookId: string,
    decision: SchoolTextbookApprovalStatus,
    notes?: string,
    actorPrincipal?: AuthorizedPrincipal
  ): Promise<SchoolOwnedTextbookDto> {
    this.assertScope(tenant, applicationInstanceId);
    if (!UUID_RE.test(textbookId)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'Invalid textbookId UUID.');
    }
    if (!VALID_APPROVAL_STATUSES.includes(decision)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', `Invalid approval status '${decision}'.`);
    }
    if (
      actorPrincipal &&
      !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankTextbooksReview, 'application_instance', applicationInstanceId) &&
      !actorPrincipal.hasPermissionFor(PERMISSIONS.questionBankReview, 'application_instance', applicationInstanceId)
    ) {
      throw new SchoolTextbookRepositoryError('FORBIDDEN', 'Missing question_bank.textbooks.review permission.', 403);
    }

    const reviewer = actorPrincipal?.userId || tenant.email || tenant.userId || 'school_reviewer';
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `UPDATE production.instance_school_textbooks
         SET approval_status = $4,
             approved_by = $5,
             approved_at = CASE WHEN $4 = 'approved' THEN now() ELSE NULL END,
             approval_notes = $6,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND id = $3
         RETURNING *`,
        [
          tenant.tenantId,
          applicationInstanceId,
          textbookId,
          decision,
          reviewer,
          notes ? notes.trim().slice(0, 500) : null
        ]
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new SchoolTextbookRepositoryError('NOT_FOUND', `School textbook ${textbookId} not found.`, 404);
      }
      const updated = mapTextbook(res.rows[0]);
      await this.writeAudit(client, tenant, actorPrincipal, `school_textbook_${decision}`, {
        applicationInstanceId,
        textbookId: updated.id,
        decision,
        reviewer
      });
      return updated;
    });
  }

  async listTextbookVersions(
    tenant: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    textbookId: string
  ): Promise<SchoolOwnedTextbookVersionDto[]> {
    this.assertScope(tenant, applicationInstanceId);
    if (!UUID_RE.test(textbookId)) {
      throw new SchoolTextbookRepositoryError('VALIDATION_ERROR', 'Invalid textbookId UUID.');
    }
    return withTenantTransaction(this.pool, tenant, async client => {
      await this.assertInstanceOwnership(client, tenant, applicationInstanceId);
      const res = await client.query(
        `SELECT * FROM production.instance_school_textbook_versions
         WHERE tenant_id = $1 AND application_instance_id = $2 AND textbook_id = $3
         ORDER BY version_number DESC`,
        [tenant.tenantId, applicationInstanceId, textbookId]
      );
      return res.rows.map(mapVersion);
    });
  }
}
